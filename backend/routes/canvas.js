const express = require("express");
const { DraftLaneUpdateSchema, PICK_SLOTS, setLane } = require("@draft-sim/shared-types");
const router = express.Router();
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasConnection,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../models/Canvas.js");
const Draft = require("../models/Draft.js");
const {
  CANVAS_DRAFT_ATTRIBUTES,
  DRAFT_ATTRIBUTES,
  GROUP_INCLUDE,
  projectGroup,
  buildCanvasSnapshot,
} = require("./canvasProjections");
const User = require("../models/User.js");
const VersusDraft = require("../models/VersusDraft.js");
const Team = require("../models/Team.js");
const {
  canLinkTeam,
  teamIdsLinkedOnCanvas,
} = require("../services/teamAccess");
const { withoutPlaceholderTeamNames } = require("../utils/teamPlaceholders");
const Pool = require("../models/Pool.js");
const {
  destroyPoolsForCanvas,
} = require("../services/poolCleanup");
const { protect, getUserFromRequest } = require("../middleware/auth");
const socketService = require("../middleware/socketService");
const { assertCanvasAccess } = require("../services/canvasMutations");
const viewportPersistence = require("../services/viewportPersistence");
const { contentEditStamp } = require("../services/draftEdits");
const canvasChanges = require("../services/canvasChanges");
const {
  SERIES_GAME_STEP,
  nextSeriesCardOrigin,
  seriesCardOrigin,
} = require("../utils/seriesCardLayout");
const {
  MAX_GROUP_DEPTH,
  depthOf,
  descendantGroupsOf,
  subtreeHeight,
  wouldCreateCycle,
} = require("../services/canvasTree");
const {
  findGroupNotOnCanvas,
  touchCanvasTimestamp,
} = require("../services/canvasWriteGuards");
const presenceEjection = require("../services/presenceEjection");
const {
  respondCanvasMutationError,
} = require("../middleware/canvasMutationErrors");
const {
  draftHasSharedWithUser,
  generateUniqueCanvasGroupName,
} = require("../helpers.js");
const { Op } = require("sequelize");
const {
  getManualSeriesGameDefaults,
} = require("../utils/manualSeriesDefaults");

const MIN_SERIES_LENGTH = 1;
const MAX_SERIES_LENGTH = 7;
const VALID_DRAFT_MODES = new Set(["standard", "fearless", "ironman"]);

// A canvas series is a real VersusDraft row (origin "manual"), and the only FK
// between them runs CanvasGroups.versus_draft_id -> VersusDrafts with SET NULL.
// Nothing in the database ever deletes the series, so every path that removes a
// group has to destroy it by hand or leak the row forever. Deleting the series
// cascades to its game Drafts and, through them, to their CanvasDraft cards.
//
// Series with origin "live" are never touched: those are real drafting sessions
// that exist independently of whatever canvas happens to reference them.
async function destroyManualSeriesForGroups(groups, transaction) {
  const seriesIds = groups.map((g) => g.versus_draft_id).filter(Boolean);
  if (seriesIds.length === 0) return 0;

  return VersusDraft.destroy({
    where: { id: seriesIds, origin: "manual" },
    transaction,
  });
}

// Removing a canvas card destroys the CanvasDraft join row only. Nothing
// references Drafts.id back, so the Draft itself survives as a row no UI can
// reach. Destroy the ones no card points at any more.
//
// Series games are deliberately skipped: they belong to their series, not to
// the card, and go away with it via the versus_draft_id cascade.
async function destroyUnreferencedDrafts(draftIds, transaction) {
  if (draftIds.length === 0) return 0;

  // The schema allows one draft on several canvases, so losing one card is not
  // proof the draft is unused.
  const remainingCards = await CanvasDraft.findAll({
    where: { draft_id: draftIds },
    attributes: ["draft_id"],
    transaction,
  });
  const stillReferenced = new Set(remainingCards.map((cd) => cd.draft_id));
  const unreferenced = draftIds.filter((id) => !stillReferenced.has(id));
  if (unreferenced.length === 0) return 0;

  return Draft.destroy({
    where: { id: unreferenced, versus_draft_id: null },
    transaction,
  });
}

// Validates optional team1_id/team2_id from a group-update body against the
// set of team ids the requesting user may link (linkableTeamIds, from
// loadLinkableTeamIds). Absent field => no change; null => unlink; a string
// must be in linkableTeamIds, or equal the group's current id in the same slot
// (currentLinks). Returns {updates} or {error}. Pure.
//
// The current-id pass-through is the collaborator fix (Teams decision 10): the
// Group Settings dialog always sends team1_id/team2_id back, so an editor who
// cannot link the linked team (someone else's pickup team, seen through this
// canvas) could not save any setting on the group. An unchanged id is not a
// new link. Moving an id into the other slot is a new link and is refused.
function resolveTeamLinkUpdate(body, linkableTeamIds, currentLinks = {}) {
  const updates = {};
  for (const key of ["team1_id", "team2_id"]) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    const value = body[key];
    if (value === null) {
      updates[key] = null;
    } else if (
      typeof value === "string" &&
      (linkableTeamIds.has(value) || value === currentLinks[key])
    ) {
      updates[key] = value;
    } else if (typeof value === "string") {
      return { error: `${key} must reference a team you can link` };
    } else {
      return { error: `${key} must be a team id string or null` };
    }
  }
  return { updates };
}

const TEAM_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The ids in the body that name a team the user may link: in their own right
// (fix 4), or already linked on a group of this same canvas (T3 Q2 A; the caller
// has verified edit access to canvasId). One query, for exactly the new ids: an id equal
// to the group's current id in the same slot passes through resolveTeamLinkUpdate
// and is not looked up. Malformed ids are not sent to the UUID column (that
// would be a database error, not a 400); they are simply not linkable.
async function loadLinkableTeamIds(
  body,
  currentLinks,
  userId,
  canvasId,
  transaction,
) {
  if (!userId) return new Set();
  const wanted = new Set();
  for (const key of ["team1_id", "team2_id"]) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    const value = body[key];
    if (
      typeof value === "string" &&
      value !== currentLinks[key] &&
      TEAM_ID_PATTERN.test(value)
    ) {
      wanted.add(value);
    }
  }
  if (wanted.size === 0) return new Set();
  const teams = await Team.findAll({
    where: { id: [...wanted] },
    attributes: ["id", "source", "owner_id"],
    transaction,
  });
  const linkable = new Set(
    teams.filter((team) => canLinkTeam(team, userId)).map((team) => team.id),
  );
  const refused = teams
    .map((team) => team.id)
    .filter((id) => !linkable.has(id));
  const onCanvas = await teamIdsLinkedOnCanvas(canvasId, refused, {
    transaction,
  });
  return new Set([...linkable, ...onCanvas]);
}

const VALID_GAME_TYPES = new Set(["scrim", "official", "scratch"]);

/** What an untagged series group is worth. Mirrors D2's derivation rule. */
function deriveGameType(competitive) {
  return competitive ? "official" : "scrim";
}

/**
 * Keys the write shape may carry as `null` to mean "delete this key" (D3).
 *
 * `gameType` always was. `draftMode` joined it when the settings dialog stopped
 * offering draft mode for custom groups: a custom group that already stored
 * `fearless` has to be able to stop restricting, and through a shallow merge
 * only an explicit null can say so.
 */
const CLEARABLE_GROUP_METADATA_KEYS = ["gameType", "draftMode"];

/**
 * Merge client-supplied group metadata over what is stored, honouring the
 * clear protocol (design D3): a `null` means "delete this key".
 *
 * The update is a shallow merge over a JSON-serialized payload, so `undefined`
 * simply drops out of the request and cannot clear a stored value — hence the
 * explicit null. Deleting rather than storing JSON null keeps stored metadata
 * enum-or-absent, which is what the read schema expects.
 *
 * Shared by ALL merge points on purpose. Inline at one site leaves the others
 * able to store a JSON null.
 */
function mergeGroupMetadata(storedMetadata, incomingMetadata) {
  const merged = { ...(storedMetadata || {}), ...(incomingMetadata || {}) };
  for (const key of CLEARABLE_GROUP_METADATA_KEYS) {
    if (merged[key] === null) delete merged[key];
  }
  return merged;
}

function isValidSeriesLength(length) {
  return (
    Number.isInteger(length) &&
    length >= MIN_SERIES_LENGTH &&
    length <= MAX_SERIES_LENGTH
  );
}

function normalizeSeriesData(body) {
  const length = Number(body.length);
  return {
    // Carried so a conversion request can classify the group it is creating.
    // Consumed by the metadata build only — the caller also spreads this object
    // into VersusDraft.create, where Sequelize drops unknown attributes.
    ...(VALID_GAME_TYPES.has(body.gameType)
      ? { gameType: body.gameType }
      : {}),
    name:
      typeof body.name === "string" && body.name.trim()
        ? body.name.trim()
        : "Custom Series",
    blueTeamName:
      typeof body.blueTeamName === "string" && body.blueTeamName.trim()
        ? body.blueTeamName.trim()
        : "Team 1",
    redTeamName:
      typeof body.redTeamName === "string" && body.redTeamName.trim()
        ? body.redTeamName.trim()
        : "Team 2",
    length: isValidSeriesLength(length) ? length : 3,
    type: VALID_DRAFT_MODES.has(body.type) ? body.type : "standard",
    disabledChampions: Array.isArray(body.disabledChampions)
      ? body.disabledChampions
      : [],
  };
}

function getSeriesMetadata(versusDraft) {
  return {
    blueTeamName: versusDraft.blueTeamName,
    redTeamName: versusDraft.redTeamName,
    length: versusDraft.length,
    competitive: versusDraft.competitive,
    seriesType: versusDraft.type,
    origin: versusDraft.origin || "live",
    disabledChampions: versusDraft.disabledChampions || [],
    draftMode: versusDraft.type,
  };
}

async function syncManualSeriesLength({
  canvasId,
  actorId,
  group,
  versusDraft,
  targetLength,
  transaction,
}) {
  const drafts = await Draft.findAll({
    where: { versus_draft_id: versusDraft.id },
    order: [["seriesIndex", "ASC"]],
    transaction,
  });
  const currentLength = drafts.length;

  if (targetLength > currentLength) {
    const groupDrafts = await CanvasDraft.findAll({
      where: { canvas_id: canvasId, group_id: group.id },
      order: [
        ["positionX", "ASC"],
        ["positionY", "ASC"],
        ["createdAt", "ASC"],
      ],
      transaction,
    });
    const lastDraft = groupDrafts[groupDrafts.length - 1];
    const { x: startX, y: startY } = nextSeriesCardOrigin(lastDraft);

    for (let i = currentLength; i < targetLength; i += 1) {
      const draft = await Draft.create(
        {
          name: `${versusDraft.name} - Game ${i + 1}`,
          type: "versus",
          versus_draft_id: versusDraft.id,
          seriesIndex: i,
          owner_id: versusDraft.owner_id,
          public: false,
          description: "",
          picks: Array(20).fill(""),
          ...getManualSeriesGameDefaults(i),
        },
        { transaction },
      );
      await CanvasDraft.create(
        {
          canvas_id: canvasId,
          draft_id: draft.id,
          positionX: startX + (i - currentLength) * SERIES_GAME_STEP,
          positionY: startY,
          is_locked: false,
          group_id: group.id,
          source_type: "versus",
          added_by: actorId ?? null,
        },
        { transaction },
      );
    }
  } else if (targetLength < currentLength) {
    const draftsToDelete = drafts.filter((d) => d.seriesIndex >= targetLength);
    const draftIdsToDelete = draftsToDelete.map((d) => d.id);
    for (const draft of draftsToDelete) {
      const hasPicks = draft.picks && draft.picks.some((p) => p && p !== "");
      if (hasPicks) {
        throw new Error(
          `Cannot reduce series length - Game ${draft.seriesIndex + 1} has already started`,
        );
      }
    }
    await CanvasDraft.destroy({
      where: { canvas_id: canvasId, draft_id: draftIdsToDelete },
      transaction,
    });
    await Draft.destroy({
      where: {
        versus_draft_id: versusDraft.id,
        seriesIndex: { [Op.gte]: targetLength },
      },
      transaction,
    });
  }
}

// Get all canvases for the current user
router.get("/", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);

    if (!user) {
      return res.json([]);
    }

    const canvases = await Canvas.findAll({
      include: [
        {
          model: User,
          through: {
            model: UserCanvas,
            where: { user_id: user.id },
          },
          attributes: [],
          required: true,
        },
      ],
      order: [["updatedAt", "DESC"]],
    });

    res.json(
      canvases.map((canvas) => ({
        id: canvas.id,
        name: canvas.name,
        updatedAt: canvas.updatedAt,
      })),
    );
  } catch (error) {
    console.error("Error fetching canvas list:", error);
    res.status(500).json({ error: "Failed to fetch canvas list" });
  }
});

router.get("/:canvasId", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);

    if (!user) {
      return res.status(401).json({ error: "Not authorized, no user found" });
    }

    const canvas = await Canvas.findOne({
      where: { id: req.params.canvasId },
    });

    if (!canvas) {
      return res.status(404).json({ error: "Canvas not found" });
    }

    const userCanvas = await UserCanvas.findOne({
      where: {
        canvas_id: canvas.id,
        user_id: user.id,
      },
    });

    if (!userCanvas) {
      return res
        .status(403)
        .json({ error: "Not authorized to access this canvas" });
    }

    const canvasDrafts = await CanvasDraft.findAll({
      where: { canvas_id: canvas.id },
      attributes: CANVAS_DRAFT_ATTRIBUTES,
      include: [
        {
          model: Draft,
          attributes: DRAFT_ATTRIBUTES,
        },
      ],
      raw: true,
      nest: true,
    });

    const connections = await CanvasConnection.findAll({
      where: { canvas_id: canvas.id },
      raw: true,
    });

    const groups = await CanvasGroup.findAll({
      where: { canvas_id: canvas.id },
      include: GROUP_INCLUDE,
    });

    const annotations = await CanvasAnnotation.findAll({
      where: { canvas_id: canvas.id },
    });

    const poolPlacements = await CanvasPoolPlacement.findAll({
      where: { canvas_id: canvas.id },
      include: [{ model: Pool }],
    });

    // "Changed since your last visit": this member's cutoff and per-draft
    // seen times; the client works out what changed (null on failure).
    const changes = await canvasChanges.loadChangeState({
      canvasId: canvas.id,
      userId: user.id,
      userCanvas,
    });

    // Calculate isInProgress based on drafts in each group
    const groupsWithProgress = groups.map((g) => {
      const groupDrafts = canvasDrafts.filter((cd) => cd.group_id === g.id);
      const isInProgress =
        groupDrafts.length > 0 &&
        !groupDrafts.every((cd) => cd.Draft.completed);
      return {
        ...projectGroup(g),
        isInProgress,
      };
    });

    res.json({
      id: canvas.id,
      name: canvas.name,
      description: canvas.description,
      icon: canvas.icon,
      cardLayout: canvas.cardLayout,
      drafts: canvasDrafts,
      connections: connections,
      groups: groupsWithProgress,
      annotations: annotations.map((annotation) => annotation.toJSON()),
      pools: poolPlacements.map((p) => p.toJSON()),
      lastViewport: {
        x: userCanvas.lastViewportX,
        y: userCanvas.lastViewportY,
        zoom: userCanvas.lastZoomLevel,
      },
      userPermissions: userCanvas.permissions,
      changes,
    });
  } catch (error) {
    console.error("Error loading canvas:", error);
    res.status(500).json({ error: "Failed to load canvas" });
  }
});

// The per-game fields esclub owns on an imported game (S3 Answer Q3 A): sides,
// first pick and winner. The card's team1Name/team2Name stay editable: they
// are canvas display labels on the CanvasDraft, not esclub facts.
const ESCLUB_OWNED_DRAFT_FIELDS = ["winner", "blueSideTeam", "firstPick"];

// The group metadata keys esclub owns on an imported series (S3 D9): the team
// names, the length and the draft type. The group PUT refuses or ignores them;
// the draft-positions batch drops them.
const ESCLUB_OWNED_GROUP_METADATA_KEYS = [
  "blueTeamName",
  "redTeamName",
  "length",
  "seriesType",
  "draftMode",
];

/**
 * Whether a Draft belongs to an imported series: its VersusDraft carries a
 * `league_series_id` (S3 D1). After a purge the column is NULL and the game is
 * an ordinary manual-series game again.
 *
 * One query: the Draft inner-joined to its VersusDraft, filtered on the column.
 *
 * @param {string} draftId
 * @returns {Promise<boolean>}
 */
async function isDraftImported(draftId) {
  const draft = await Draft.findOne({
    where: { id: draftId },
    attributes: ["id"],
    include: [
      {
        model: VersusDraft,
        attributes: [],
        required: true,
        where: { league_series_id: { [Op.ne]: null } },
      },
    ],
  });
  return draft !== null;
}

/**
 * Why a group settings save may not touch an imported series (S3 D9), or
 * null when it may. esclub sets the teams, the length and the draft type; the
 * settings dialog sends them all back unchanged, so a value equal to the
 * stored one passes. The team names are not checked here: the dialog sends
 * the linked teams' current names, which S2 renames on every sync before a
 * refresh catches the group up, so the group PUT ignores them instead (see
 * withoutImportedTeamNames). Name, game type, disabled champions and layout
 * stay editable.
 *
 * @param {object} body - the request body
 * @param {object} group - the stored CanvasGroup
 * @param {object} versusDraft - the group's VersusDraft (league_series_id set)
 * @returns {string|null} the refusal message
 */
function importedSeriesRefusal(body, group, versusDraft) {
  for (const key of ["team1_id", "team2_id"]) {
    if (hasKey(body, key) && body[key] !== group[key]) {
      return "Teams of an imported series are set by esclub";
    }
  }

  const metadata =
    body.metadata && typeof body.metadata === "object" ? body.metadata : {};

  if (
    metadata.length !== undefined &&
    Number(metadata.length) !== versusDraft.length
  ) {
    return "The length of an imported series is set by esclub";
  }

  for (const key of ["seriesType", "draftMode"]) {
    if (metadata[key] !== undefined && metadata[key] !== versusDraft.type) {
      return "The draft type of an imported series is set by esclub";
    }
  }

  return null;
}

/**
 * The group-settings metadata with the team names left out. On an imported
 * series the names are server-owned (only a league refresh writes them), so
 * whatever names the body carries are ignored, never written and never
 * refused.
 *
 * @param {object} metadata - the request body's metadata
 * @returns {object} a copy without blueTeamName and redTeamName
 */
function withoutImportedTeamNames(metadata) {
  const rest = { ...metadata };
  delete rest.blueTeamName;
  delete rest.redTeamName;
  return rest;
}

/**
 * The batch commit's `group.metadata` with the esclub-owned keys dropped when
 * the group backs an imported series (S3 D9), unchanged otherwise. Asks only
 * when the metadata carries such a key and the group has a VersusDraft: one
 * plain COUNT, no lock, so the batch's lock order is untouched.
 *
 * @param {object} metadata - the request's group.metadata
 * @param {object} groupRow - the locked CanvasGroup
 * @param {object} transaction
 * @returns {Promise<object|null>} the metadata to merge, or null when every
 *   key it carried was dropped
 */
async function withoutImportedSeriesMetadata(metadata, groupRow, transaction) {
  const touchesEsclubKey = ESCLUB_OWNED_GROUP_METADATA_KEYS.some((key) =>
    hasKey(metadata, key),
  );
  if (!touchesEsclubKey || !groupRow.versus_draft_id) return metadata;

  const imported =
    (await countImportedSeries([groupRow.versus_draft_id], transaction)) > 0;
  if (!imported) return metadata;

  const rest = { ...metadata };
  for (const key of ESCLUB_OWNED_GROUP_METADATA_KEYS) delete rest[key];
  return Object.keys(rest).length > 0 ? rest : null;
}

/**
 * How many of the given VersusDrafts are imported series (league_series_id
 * set). One COUNT query.
 *
 * @param {string[]} versusDraftIds
 * @param {object} transaction
 * @returns {Promise<number>}
 */
async function countImportedSeries(versusDraftIds, transaction) {
  return VersusDraft.count({
    where: {
      id: versusDraftIds,
      league_series_id: { [Op.ne]: null },
    },
    transaction,
  });
}

router.put("/:canvasId/draft/:draftId", protect, async (req, res) => {
  try {
    const {
      positionX,
      positionY,
      group_id,
      winner,
      blueSideTeam,
      firstPick,
      team1Name,
      team2Name,
    } = req.body;
    const { canvasId, draftId } = req.params;

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    const canvasDraftUpdates = {};
    if (typeof positionX === "number") canvasDraftUpdates.positionX = positionX;
    if (typeof positionY === "number") canvasDraftUpdates.positionY = positionY;
    if (group_id !== undefined) canvasDraftUpdates.group_id = group_id; // null to ungroup
    // Empty string means "inherit again", so normalise it to null rather than
    // persisting a blank label that would render as "Team 1".
    if (typeof team1Name === "string") {
      canvasDraftUpdates.team1Name = team1Name.trim() || null;
    }
    if (typeof team2Name === "string") {
      canvasDraftUpdates.team2Name = team2Name.trim() || null;
    }

    const draftUpdates = {};
    if (winner === "blue" || winner === "red" || winner === null) {
      draftUpdates.winner = winner;
      draftUpdates.completed = winner !== null;
      draftUpdates.completedAt = winner === null ? null : new Date();
    }
    if (blueSideTeam === 1 || blueSideTeam === 2) {
      draftUpdates.blueSideTeam = blueSideTeam;
    }
    if (firstPick === "blue" || firstPick === "red") {
      draftUpdates.firstPick = firstPick;
    }

    if (
      Object.keys(canvasDraftUpdates).length === 0 &&
      Object.keys(draftUpdates).length === 0
    ) {
      return res.status(400).json({ error: "No valid fields to update" });
    }

    const foreignGroup = await findGroupNotOnCanvas({
      canvasId,
      groupIds: [group_id],
    });
    if (foreignGroup) {
      return res
        .status(404)
        .json({ error: `Group ${foreignGroup} not found on canvas` });
    }

    const canvasDraft = await CanvasDraft.findOne({
      where: {
        canvas_id: canvasId,
        draft_id: draftId,
      },
    });

    // A content edit (result, sides, first pick, card team names) records
    // its author; a pure move or regroup does not, so tidying the canvas never
    // reads as "changed" to whoever comes back to it.
    const contentEdited =
      Object.keys(draftUpdates).length > 0 ||
      canvasDraftUpdates.team1Name !== undefined ||
      canvasDraftUpdates.team2Name !== undefined;

    if (canvasDraft) {
      // Answer Q3 A: esclub owns these on an imported game. Looked up only when
      // the request carries one of them, so a card move costs no query.
      const touchesEsclubField = ESCLUB_OWNED_DRAFT_FIELDS.some(
        (key) => req.body[key] !== undefined,
      );
      if (touchesEsclubField && (await isDraftImported(draftId))) {
        return res.status(400).json({ error: "Set by esclub" });
      }

      if (Object.keys(canvasDraftUpdates).length > 0) {
        await canvasDraft.update(canvasDraftUpdates);
      }
      if (contentEdited) {
        await Draft.update(
          { ...draftUpdates, ...contentEditStamp(req.user.id) },
          { where: { id: draftId } },
        );
      }
      await touchCanvasTimestamp(canvasId);

      const nameChanged =
        canvasDraftUpdates.team1Name !== undefined ||
        canvasDraftUpdates.team2Name !== undefined;

      if (
        group_id !== undefined ||
        Object.keys(draftUpdates).length > 0 ||
        nameChanged
      ) {
        // Use the shared builder: the old hand-built payload fetched groups
        // without TEAM_INCLUDE, so every broadcast stripped Team1/Team2 and
        // their rosters from the client store — which made the Scout button
        // disappear until reload.
        socketService.emitToRoom(
          canvasId,
          "canvasUpdate",
          await buildCanvasSnapshot(canvasId),
        );
      }

      res.status(200).json({ success: true, message: "Draft updated" });
    } else {
      res
        .status(404)
        .json({ success: false, message: "Canvas draft not found" });
    }
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to update canvas draft:", error);
    res.status(500).json({ error: "Failed to update canvas draft" });
  }
});

// Canonical acquisition order for CanvasGroup row locks (design §8.1). Postgres
// puts LockRows above Sort, so `ORDER BY id FOR UPDATE` locks in id order and
// two overlapping subtree moves queue instead of deadlocking.
const GROUP_LOCK_ORDER = [["id", "ASC"]];

// Deadlock retry is defence in depth behind the lock ordering, and it is only
// safe because the whole commit is idempotent: positions are absolute on the
// wire and a replayed container move re-derives dx against the re-read row.
const COMMIT_RETRIES = 2;

function isRetryableTransactionError(error) {
  const code = error?.parent?.code ?? error?.original?.code;
  // 40P01 deadlock_detected, 40001 serialization_failure.
  return code === "40P01" || code === "40001";
}

const hasKey = (object, key) =>
  Object.prototype.hasOwnProperty.call(object, key);

/**
 * The single parentage predicate, shared by every route that writes
 * `parent_group_id` (design §8.1, plan A6). Two hand-written copies of these
 * four checks is the drift §7 exists to stop, and this area has reproduced it
 * once per step.
 *
 * **Validated against the tree the writes would PRODUCE, not the stored one.**
 * Two entries in one request can each look legal alone and form a cycle
 * together (A under B, B under A).
 *
 * `lockedById` is every Group on the canvas, already locked FOR UPDATE — which
 * is what makes "exists" and "is on this canvas" one check, and what makes the
 * answer still true at write time. `pending` maps a Group id to its next parent
 * (`null` = top level). An id in `pending` that is NOT in `lockedById` is a row
 * that does not exist yet (the create route): it is spliced into the
 * prospective tree as a `custom` Group, because `depthOf` cannot measure a node
 * that is not there.
 *
 * Returns `{ nextTree, rejection }`; `rejection` is `{ status, error }` or null.
 * Rolling back is the caller's job — it owns the transaction.
 */
function resolveParentage({ lockedById, pending }) {
  const nextTree = {
    groups: [...lockedById.values()].map((row) => ({
      id: row.id,
      type: row.type,
      parent_group_id: pending.has(row.id)
        ? pending.get(row.id)
        : (row.parent_group_id ?? null),
    })),
  };
  for (const [id, parentId] of pending) {
    if (!lockedById.has(id)) {
      nextTree.groups.push({
        id,
        type: "custom",
        parent_group_id: parentId,
      });
    }
  }

  const reject = (rejection) => ({ nextTree, rejection });

  for (const [id, parentId] of pending) {
    if (parentId !== null) {
      const parentRow = lockedById.get(parentId);
      // Existence and same-canvas are one check: the locked map holds this
      // canvas's Groups and nothing else.
      if (!parentRow) {
        return reject({ status: 400, error: "That group isn't on this canvas" });
      }
      if (parentRow.type === "series") {
        return reject({
          status: 400,
          error: "Can't put a group inside a series",
        });
      }
    }
    if (wouldCreateCycle(nextTree, id, parentId)) {
      return reject({ status: 400, error: "Can't put a group inside itself" });
    }
  }
  // Depth is only meaningful once the result is known to be acyclic, which is
  // why this is a second pass rather than a clause in the first.
  for (const id of pending.keys()) {
    if (depthOf(nextTree, id) + subtreeHeight(nextTree, id) > MAX_GROUP_DEPTH) {
      return reject({ status: 400, error: "Too deeply nested" });
    }
  }
  return { nextTree, rejection: null };
}

/**
 * The transactional half of PUT /:canvasId/draft-positions.
 *
 * Returns `{ status, error }` for a rejection the caller should send, or
 * `{ updatedGroup, groupMoves }` on success. It owns its own transaction so the
 * caller can retry the whole thing on a deadlock.
 */
async function commitDraftPositions({
  canvasId,
  positions,
  annotations,
  pools,
  groups,
  group,
}) {
  let t;
  try {
    t = await Canvas.sequelize.transaction();

    // ---- THE LOCK ORDER (annotations design §3) ----
    //
    // There was no order here to extend; this introduces one. Before it,
    // GROUP_LOCK_ORDER applied only when `groups.length > 0`, Card writes took
    // implicit row locks in caller-supplied array order with no dedupe, and a
    // Card-only batch validated `group_id` through an UNLOCKED query. Two
    // batches moving Cards [A,B] and [B,A] could already deadlock, and
    // COMMIT_RETRIES only masked it.
    //
    // The rule, in full:
    //   1. one fixed TYPE order — Group, then Card, annotation, pool placement;
    //   2. ids deduped and sorted ASCENDING within each type;
    //   3. every referenced row validated before the first write;
    //   4. Groups locked canvas-wide whenever ancestry can change.
    //
    // Deadlock-freedom: every transaction walks the same total order, so the
    // wait-for graph cannot contain a cycle. A canvas-wide Group lock ordered
    // by id is a SUPERSET of a subset lock ordered by id acquired in the same
    // direction, so the two queue instead of crossing. `(canvas_id, draft_id)`
    // is unique (`unique_draft_canvas`) and `id` is a PK, so each sort is a
    // total order with no ties to resolve differently between transactions.
    const sortedUnique = (values) =>
      [...new Set(values.filter((v) => typeof v === "string"))].sort();

    // --- Type 1: Groups ---
    //
    // Canvas-wide when a Group is moving: ancestry can change, and the affected
    // set is data-dependent on the very rows not yet locked (a descendant is
    // only a descendant according to parent pointers we have not locked), so
    // resolving it from an unlocked read leaves a window where a concurrent
    // reparent moves a Group into the subtree and the fan-out silently skips
    // it. Otherwise only the Groups the batch REFERENCES, which closes the
    // TOCTOU where a referenced Group could be deleted or reparented between
    // validation and write — and keeps the hot path (a grid drag referencing no
    // container at all) taking no Group lock whatsoever.
    let lockedById = null;
    // `group.id` is IN this set. It is the batch's standalone
    // dimensions/metadata row, and the original code resolved it with an
    // UNLOCKED findOne *after* the Card writes, then called .update() on it — a
    // Group row lock taken after the Card locks, and a referenced row validated
    // after writing. Both are the rules this block exists to establish, so
    // omitting it would leave the hole open in the one path that carries a
    // Group id without moving a Group.
    const standaloneGroupId =
      group && typeof group === "object" && typeof group.id === "string"
        ? group.id
        : null;
    const referencedGroupIds = sortedUnique([
      ...positions.map((p) => p.group_id),
      ...annotations.map((a) => a.group_id),
      standaloneGroupId,
    ]);
    if (groups.length > 0) {
      const rows = await CanvasGroup.findAll({
        where: { canvas_id: canvasId },
        order: GROUP_LOCK_ORDER,
        lock: true,
        transaction: t,
      });
      lockedById = new Map(rows.map((row) => [row.id, row]));

      for (const entry of groups) {
        if (!lockedById.has(entry.id)) {
          await t.rollback();
          return {
            status: 404,
            error: `Group ${entry.id} not found on canvas`,
          };
        }
      }
    } else if (referencedGroupIds.length > 0) {
      const rows = await CanvasGroup.findAll({
        where: { canvas_id: canvasId, id: referencedGroupIds },
        order: GROUP_LOCK_ORDER,
        lock: true,
        transaction: t,
      });
      lockedById = new Map(rows.map((row) => [row.id, row]));
    }

    // Validated HERE, before any write, rather than at the point of use below.
    if (standaloneGroupId && !lockedById?.has(standaloneGroupId)) {
      await t.rollback();
      return { status: 404, error: "Group not found" };
    }

    // Items may only be dropped into a container on THIS canvas. The locked map
    // already holds the Groups this batch touches, so the guard re-reads
    // nothing — that is what `known` is for. Containment, NOT authorization:
    // the Canvas Mutation Gate above already answered whether this actor may
    // write, and neither substitutes for the other.
    const foreignGroup = await findGroupNotOnCanvas({
      canvasId,
      groupIds: referencedGroupIds,
      transaction: t,
      known: lockedById ? new Set(lockedById.keys()) : undefined,
    });
    if (foreignGroup) {
      await t.rollback();
      return {
        status: 404,
        error: `Group ${foreignGroup} not found on canvas`,
      };
    }

    // --- Type 2: Cards ---
    const draftIds = sortedUnique(positions.map((p) => p.draft_id));
    const lockedCardByDraftId = new Map();
    if (draftIds.length > 0) {
      const rows = await CanvasDraft.findAll({
        where: { canvas_id: canvasId, draft_id: draftIds },
        order: [["draft_id", "ASC"]],
        lock: true,
        transaction: t,
      });
      for (const row of rows) lockedCardByDraftId.set(row.draft_id, row);
      for (const draftId of draftIds) {
        if (!lockedCardByDraftId.has(draftId)) {
          await t.rollback();
          return {
            status: 404,
            error: `Draft ${draftId} not found on canvas`,
          };
        }
      }
    }

    // --- Type 3: annotations ---
    //
    // A leaf: it contains nothing, so it is cycle-free and needs none of the
    // parentage machinery Groups do. Its `group_id` went through the SAME
    // containment guard as a Card's above, against the SAME locked rows — the
    // unlocked-query pattern must not reappear for a new item type.
    const annotationIds = sortedUnique(annotations.map((a) => a.id));
    const lockedAnnotationById = new Map();
    if (annotationIds.length > 0) {
      const rows = await CanvasAnnotation.findAll({
        where: { canvas_id: canvasId, id: annotationIds },
        order: [["id", "ASC"]],
        lock: true,
        transaction: t,
      });
      for (const row of rows) lockedAnnotationById.set(row.id, row);
      for (const annotationId of annotationIds) {
        if (!lockedAnnotationById.has(annotationId)) {
          await t.rollback();
          return {
            status: 404,
            error: `Annotation ${annotationId} not found on canvas`,
          };
        }
      }
    }

    // --- Type 4: pool placements (always top-level) ---
    const poolIds = sortedUnique(pools.map((p) => p.id));
    const lockedPoolById = new Map();
    if (poolIds.length > 0) {
      const rows = await CanvasPoolPlacement.findAll({
        where: { canvas_id: canvasId, id: poolIds },
        order: [["id", "ASC"]],
        lock: true,
        transaction: t,
      });
      for (const row of rows) lockedPoolById.set(row.id, row);
      for (const poolId of poolIds) {
        if (!lockedPoolById.has(poolId)) {
          await t.rollback();
          return { status: 404, error: `Pool ${poolId} not found on canvas` };
        }
      }
    }

    // An imported series' names, length and draft type are esclub's (S3 D9),
    // as in the group PUT: those keys are dropped here, before any write. Read
    // after every lock above, with no lock of its own.
    let standaloneMetadata = null;
    if (standaloneGroupId && group.metadata && typeof group.metadata === "object") {
      standaloneMetadata = await withoutImportedSeriesMetadata(
        group.metadata,
        lockedById.get(standaloneGroupId),
        t,
      );
    }

    const groupWrites = new Map();
    let nextTree = null;
    if (groups.length > 0) {
      const pendingParent = new Map();
      for (const entry of groups) {
        if (hasKey(entry, "parentId")) {
          pendingParent.set(entry.id, entry.parentId ?? null);
        }
      }
      const parentage = resolveParentage({ lockedById, pending: pendingParent });
      nextTree = parentage.nextTree;
      if (parentage.rejection) {
        await t.rollback();
        return parentage.rejection;
      }

      // ---- Derive the delta, fan it out, and only then write ----
      //
      // Every position in `groups` is an absolute target; `dx` comes from the
      // locked stored row. Descendants that carry their own entry are pruned
      // together with their subtrees, so each row takes its delta from exactly
      // one source: its nearest explicitly-moved ancestor, or itself.
      const explicitIds = new Set(groups.map((entry) => entry.id));
      for (const entry of groups) {
        const row = lockedById.get(entry.id);
        const updates = {
          positionX: entry.positionX,
          positionY: entry.positionY,
        };
        if (pendingParent.has(entry.id)) {
          updates.parent_group_id = pendingParent.get(entry.id);
        }
        groupWrites.set(entry.id, updates);

        const dx = entry.positionX - row.positionX;
        const dy = entry.positionY - row.positionY;
        if (dx === 0 && dy === 0) continue;
        for (const descendant of descendantGroupsOf(
          nextTree,
          entry.id,
          explicitIds,
        )) {
          const descendantRow = lockedById.get(descendant.id);
          groupWrites.set(descendant.id, {
            positionX: descendantRow.positionX + dx,
            positionY: descendantRow.positionY + dy,
          });
        }
      }
    }

    // ---- The writes run in the SAME order as the locks ----
    //
    // Groups, then Cards, then annotations, every one of them against an
    // instance this transaction already holds FOR UPDATE. Reordering the writes
    // is safe precisely because every lock is already taken and every row's
    // presence was validated above, which is also what makes the old
    // `updated === 0` 404 branch dead rather than merely unreachable.
    for (const [groupId, updates] of groupWrites) {
      await lockedById.get(groupId).update(updates, { transaction: t });
    }

    for (const p of positions) {
      const updates = { positionX: p.positionX, positionY: p.positionY };
      if (p.group_id !== undefined) updates.group_id = p.group_id;
      await lockedCardByDraftId
        .get(p.draft_id)
        .update(updates, { transaction: t });
    }

    for (const a of annotations) {
      const updates = { positionX: a.positionX, positionY: a.positionY };
      if (a.group_id !== undefined) updates.group_id = a.group_id;
      await lockedAnnotationById.get(a.id).update(updates, { transaction: t });
    }

    for (const p of pools) {
      await lockedPoolById.get(p.id).update(
        { positionX: p.positionX, positionY: p.positionY },
        { transaction: t },
      );
    }

    let updatedGroup = null;
    if (standaloneGroupId) {
      // ALWAYS the locked instance — the `?? await CanvasGroup.findOne(...)`
      // fallback is gone. It re-read a row this transaction may have just
      // moved (a second source of truth for the same fields), took its lock
      // out of order, and validated a referenced row after writing.
      const groupRow = lockedById.get(standaloneGroupId);
      const groupUpdates = {};
      if (typeof group.width === "number") groupUpdates.width = group.width;
      if (typeof group.height === "number") groupUpdates.height = group.height;
      if (standaloneMetadata) {
        groupUpdates.metadata = mergeGroupMetadata(
          groupRow.metadata,
          standaloneMetadata,
        );
      }
      if (Object.keys(groupUpdates).length > 0) {
        await groupRow.update(groupUpdates, { transaction: t });
      }
      updatedGroup = groupRow;
    }

    await t.commit();

    // The wire shape is the live relay's (`canvasMutations.js` relayGroupMove),
    // not the single-group route's — width/height are unchanged by a move, and
    // the client handler reads position only. `parentId` rides along only when
    // parentage actually changed; it is the sole channel carrying it.
    const groupMoves = [...groupWrites].map(([groupId, updates]) => ({
      groupId,
      positionX: updates.positionX,
      positionY: updates.positionY,
      ...(hasKey(updates, "parent_group_id")
        ? { parentId: updates.parent_group_id }
        : {}),
    }));

    return { updatedGroup, groupMoves };
  } catch (error) {
    if (t && !t.finished) await t.rollback();
    throw error;
  }
}

// Batch position commit: grid snap/swap, arrange-as-grid, and container moves.
// Updates drafts, annotations, pools, any moved Groups plus their descendants,
// and optionally one group's metadata/dimensions in one transaction, then broadcasts.
router.put("/:canvasId/draft-positions", protect, async (req, res) => {
  try {
    const { canvasId } = req.params;
    const { group } = req.body;

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    // Normalize before validating: the loops below iterate `positions` and
    // `groups` unconditionally, so an omitted array must become [] here or it
    // throws a 500 instead of returning a 400.
    const rawPositions = req.body.positions;
    if (rawPositions !== undefined && !Array.isArray(rawPositions)) {
      return res.status(400).json({
        error: "positions must be an array of {draft_id, positionX, positionY}",
      });
    }
    const positions = rawPositions ?? [];

    const validPositions = positions.every(
      (p) =>
        p &&
        typeof p.draft_id === "string" &&
        typeof p.positionX === "number" &&
        typeof p.positionY === "number" &&
        (p.group_id === undefined ||
          p.group_id === null ||
          typeof p.group_id === "string"),
    );
    if (!validPositions) {
      return res.status(400).json({
        error: "positions must be an array of {draft_id, positionX, positionY}",
      });
    }

    const rawGroups = req.body.groups;
    if (rawGroups !== undefined && !Array.isArray(rawGroups)) {
      return res.status(400).json({
        error: "groups must be an array of {id, positionX, positionY}",
      });
    }
    const groups = rawGroups ?? [];

    // positionX/Y are the container's ABSOLUTE target (ADR-0006). parentId is
    // tri-state on key PRESENCE: absent leaves parentage alone, null moves to
    // top level, a string reparents.
    const validGroups = groups.every(
      (g) =>
        g &&
        typeof g.id === "string" &&
        typeof g.positionX === "number" &&
        typeof g.positionY === "number" &&
        (!hasKey(g, "parentId") ||
          g.parentId === null ||
          typeof g.parentId === "string"),
    );
    if (!validGroups) {
      return res.status(400).json({
        error: "groups must be an array of {id, positionX, positionY}",
      });
    }
    if (new Set(groups.map((g) => g.id)).size !== groups.length) {
      return res
        .status(400)
        .json({ error: "groups must not contain the same id twice" });
    }

    // Duplicate ids are what make lock order CALLER-dependent: two batches
    // sending [A,B] and [B,A] can deadlock, and COMMIT_RETRIES only masks it.
    // Groups have been rejected for this since 5a; Cards never were.
    if (new Set(positions.map((p) => p.draft_id)).size !== positions.length) {
      return res
        .status(400)
        .json({ error: "positions must not contain the same draft twice" });
    }

    const rawAnnotations = req.body.annotations;
    if (rawAnnotations !== undefined && !Array.isArray(rawAnnotations)) {
      return res.status(400).json({
        error: "annotations must be an array of {id, positionX, positionY}",
      });
    }
    const annotations = rawAnnotations ?? [];

    // `group_id` is tri-state on key PRESENCE, matching positions[]: absent
    // leaves membership alone, null ungroups, a string moves it.
    const validAnnotations = annotations.every(
      (a) =>
        a &&
        typeof a.id === "string" &&
        typeof a.positionX === "number" &&
        typeof a.positionY === "number" &&
        (a.group_id === undefined ||
          a.group_id === null ||
          typeof a.group_id === "string"),
    );
    if (!validAnnotations) {
      return res.status(400).json({
        error: "annotations must be an array of {id, positionX, positionY}",
      });
    }
    if (new Set(annotations.map((a) => a.id)).size !== annotations.length) {
      return res
        .status(400)
        .json({ error: "annotations must not contain the same id twice" });
    }

    const rawPools = req.body.pools;
    if (rawPools !== undefined && !Array.isArray(rawPools)) {
      return res.status(400).json({
        error: "pools must be an array of {id, positionX, positionY}",
      });
    }
    const pools = rawPools ?? [];
    const validPools = pools.every(
      (p) =>
        p &&
        typeof p.id === "string" &&
        p.id.length > 0 &&
        Number.isFinite(p.positionX) &&
        Number.isFinite(p.positionY),
    );
    if (!validPools) {
      return res.status(400).json({
        error: "pools must be an array of {id, positionX, positionY}",
      });
    }
    if (new Set(pools.map((p) => p.id)).size !== pools.length) {
      return res.status(400).json({ error: "pools must not contain the same id twice" });
    }

    // Emptiness is validated separately from shape: an empty group has no
    // cards to place, so "Arrange as grid" legitimately sends positions: []
    // with only the group's layout/dimensions. Requiring a non-empty
    // positions array 400d that case.
    const groupCarriesWork =
      group &&
      typeof group === "object" &&
      typeof group.id === "string" &&
      (typeof group.width === "number" ||
        typeof group.height === "number" ||
        (group.metadata && typeof group.metadata === "object"));
    // An annotations-only batch is the D13 champion-pool Group's every reflow:
    // a custom grid Group holding no Cards at all, where every move in the
    // commit is a note's.
    if (
      positions.length === 0 &&
      groups.length === 0 &&
      annotations.length === 0 &&
      pools.length === 0 &&
      !groupCarriesWork
    ) {
      return res.status(400).json({
        error:
          "Nothing to update: provide positions, annotations, pools, groups, or a group with width/height/metadata",
      });
    }

    let result;
    for (let attempt = 0; ; attempt += 1) {
      try {
        result = await commitDraftPositions({
          canvasId,
          positions,
          annotations,
          pools,
          groups,
          group,
        });
        break;
      } catch (error) {
        if (attempt >= COMMIT_RETRIES || !isRetryableTransactionError(error)) {
          throw error;
        }
      }
    }

    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }

    await touchCanvasTimestamp(canvasId);

    res.status(200).json({ success: true });

    // Group events go FIRST. A mixed commit tears for one frame either way, but
    // the two tears are not the same size: under ADR-0006 a Card's world
    // position is container + relative offset, so applying Cards first can
    // render them at the OLD container position — off by the whole drag
    // distance — while applying Groups first bounds the error to the
    // intra-container reflow the same commit is making.
    for (const move of result.groupMoves) {
      socketService.emitToRoom(canvasId, "groupMoved", move);
    }

    // Suppressed on a groups-only commit: schema-valid and a client no-op, but
    // it would broadcast `positions: []` for a change that moved no Cards. An
    // annotations-only commit is NOT that case — it is a real change, and the
    // suppression condition has to grow with the payload or the D13 Group's
    // every reflow goes unbroadcast.
    if (positions.length > 0 || annotations.length > 0 || result.updatedGroup) {
      socketService.emitToRoom(canvasId, "draftPositionsUpdated", {
        positions,
        annotations,
        group: result.updatedGroup ? result.updatedGroup.toJSON() : null,
      });
    }

    // Row-level pool events preserve collaborators' in-flight drags through
    // the same self-drag guard as the live pool relay.
    for (const pool of pools) {
      socketService.emitToRoom(canvasId, "poolMoved", {
        placementId: pool.id,
        positionX: pool.positionX,
        positionY: pool.positionY,
      });
    }
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to update draft positions:", error);
    res.status(500).json({ error: "Failed to update draft positions" });
  }
});

// Lanes are editable even when the card's picks are locked.
router.put("/:canvasId/draft/:draftId/lanes", protect, async (req, res) => {
  let transaction;
  try {
    const { canvasId, draftId } = req.params;
    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });
    const parsed = DraftLaneUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid lane update" });
    }

    transaction = await Draft.sequelize.transaction();
    const card = await CanvasDraft.findOne({
      where: { canvas_id: canvasId, draft_id: draftId },
      transaction,
    });
    if (!card) {
      await transaction.rollback();
      return res.status(404).json({ error: "Draft not found on canvas" });
    }
    const draft = await Draft.findOne({
      where: { id: draftId },
      lock: true,
      transaction,
    });
    if (!draft) {
      await transaction.rollback();
      return res.status(404).json({ error: "Draft not found" });
    }
    const { champion, lane } = parsed.data;
    if (!PICK_SLOTS.some((slot) => draft.picks[slot] === champion)) {
      await transaction.rollback();
      return res.status(400).json({ error: "Champion must be picked in this draft" });
    }
    const next = setLane(draft.lanes, draft.picks, champion, lane);
    await draft.update(
      { lanes: next, lanesEdited: true, ...contentEditStamp(req.user.id) },
      { transaction },
    );
    await transaction.commit();
    await touchCanvasTimestamp(canvasId);
    // The same Draft row can sit on several canvases (draft/series imports
    // link it); every room that shows it gets its own snapshot, as pick
    // writes fan out in services/canvasMutations.js.
    const placements = await CanvasDraft.findAll({
      where: { draft_id: draftId },
      attributes: ["canvas_id"],
      raw: true,
    });
    const roomIds = new Set([canvasId, ...placements.map((row) => row.canvas_id)]);
    for (const roomId of roomIds) {
      socketService.emitToRoom(roomId, "canvasUpdate", await buildCanvasSnapshot(roomId));
    }
    return res.status(200).json({ lanes: next });
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();
    if (respondCanvasMutationError(res, error, {
      NOT_AUTHORIZED: "Forbidden: You don't have permission to edit this canvas",
    })) return;
    console.error("Failed to update draft lane:", error);
    return res.status(500).json({ error: "Failed to update draft lane" });
  }
});

// Copy a draft within a canvas
router.post("/:canvasId/draft/:draftId/copy", protect, async (req, res) => {
  try {
    const { canvasId, draftId } = req.params;

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    // Find the existing canvas draft
    const existingCanvasDraft = await CanvasDraft.findOne({
      where: { canvas_id: canvasId, draft_id: draftId },
      include: [{ model: Draft }],
    });

    if (!existingCanvasDraft) {
      return res.status(404).json({ error: "Draft not found on canvas" });
    }

    const { positionX, positionY, group_id } = req.body ?? {};

    // Ahead of Draft.create, not after it: this route has no transaction, so a
    // rejection between the two creates would strand an ownerless Draft row.
    // Only an explicitly requested container needs checking — the inherited one
    // came off a row on this canvas and cannot be foreign.
    const foreignGroup = await findGroupNotOnCanvas({
      canvasId,
      groupIds: [group_id],
    });
    if (foreignGroup) {
      return res
        .status(404)
        .json({ error: `Group ${foreignGroup} not found on canvas` });
    }

    // Create a new draft with copied data
    const originalDraft = existingCanvasDraft.Draft;
    const newDraft = await Draft.create({
      name: `${originalDraft.name} (Copy)`,
      picks: originalDraft.picks || Array(20).fill(""),
      description: originalDraft.description,
      icon: originalDraft.icon,
      winner: originalDraft.winner,
      completed: originalDraft.completed,
      completedAt: originalDraft.completedAt,
      firstPick: originalDraft.firstPick,
      blueSideTeam: originalDraft.blueSideTeam,
      lanes: originalDraft.lanes,
      lanesEdited: originalDraft.lanesEdited,
      // Fresh identity, copier ownership, private canvas game, no series or
      // pick history. The card below stays unlocked (there is no unlock UI).
      // Deliberately omit id, versus_draft_id, seriesIndex, picksVersion and
      // lastPickMutationId; public/type/owner_id are assigned here.
      public: false,
      type: "canvas",
      owner_id: req.user.id,
    });

    // Create the canvas draft at the requested position (grid placement) or
    // offset from the original (default).
    const COPY_OFFSET = 50;
    const newCanvasDraft = await CanvasDraft.create({
      canvas_id: canvasId,
      draft_id: newDraft.id,
      added_by: req.user.id,
      positionX:
        typeof positionX === "number"
          ? positionX
          : existingCanvasDraft.positionX + COPY_OFFSET,
      positionY:
        typeof positionY === "number"
          ? positionY
          : existingCanvasDraft.positionY + COPY_OFFSET,
      is_locked: false,
      group_id:
        typeof group_id === "string"
          ? group_id
          : group_id === null
            ? null
            : existingCanvasDraft.group_id,
      team1Name: existingCanvasDraft.team1Name,
      team2Name: existingCanvasDraft.team2Name,
      source_type: "canvas",
    });

    await touchCanvasTimestamp(canvasId);

    // Read the broadcast snapshot BEFORE sending the response: a DB failure
    // here must produce a clean 500, not throw ERR_HTTP_HEADERS_SENT out of
    // an already-sent response (Express 4 does not catch that, and the
    // process has no unhandledRejection handler — it would crash the
    // backend).
    const snapshot = await buildCanvasSnapshot(canvasId);

    res.status(201).json({
      success: true,
      canvasDraft: {
        ...newCanvasDraft.toJSON(),
        Draft: newDraft.toJSON(),
      },
    });

    socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to copy draft:", error);
    res.status(500).json({ error: "Failed to copy draft" });
  }
});

router.delete("/:canvasId/draft/:draftId", protect, async (req, res) => {
  try {
    const { canvasId, draftId } = req.params;

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    // Find all CanvasDraft records with this draft_id
    const canvasDraftsToCheck = await CanvasDraft.findAll({
      where: { canvas_id: canvasId, draft_id: draftId },
    });

    if (canvasDraftsToCheck.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Canvas draft not found" });
    }

    // Find which ones are in series groups vs deletable (ungrouped or custom group)
    const groupIds = canvasDraftsToCheck
      .filter((cd) => cd.group_id)
      .map((cd) => cd.group_id);

    const seriesGroups =
      groupIds.length > 0
        ? await CanvasGroup.findAll({
            where: { id: groupIds, type: "series" },
          })
        : [];

    const seriesGroupIds = new Set(seriesGroups.map((g) => g.id));

    // Find a deletable draft (not in a series group)
    const deletableDraft = canvasDraftsToCheck.find(
      (cd) => !cd.group_id || !seriesGroupIds.has(cd.group_id),
    );

    if (!deletableDraft) {
      return res.status(403).json({
        error:
          "Cannot delete draft that is part of a series group. Remove the entire series instead.",
      });
    }

    // Update connections involving this specific canvas draft
    const allConnections = await CanvasConnection.findAll({
      where: { canvas_id: canvasId },
    });

    for (const conn of allConnections) {
      // Filter out the deleted draft from source and target arrays
      const filteredSources = (conn.source_draft_ids || []).filter(
        (src) => src.draft_id !== draftId,
      );
      const filteredTargets = (conn.target_draft_ids || []).filter(
        (tgt) => tgt.draft_id !== draftId,
      );

      // If either array is empty, delete the connection
      if (filteredSources.length === 0 || filteredTargets.length === 0) {
        await conn.destroy();
      } else {
        // Otherwise, update with filtered arrays
        conn.source_draft_ids = filteredSources;
        conn.target_draft_ids = filteredTargets;
        await conn.save();
      }
    }

    // Only delete the specific deletable draft, not all with the same draft_id.
    // This destroys the CanvasDraft join row; nothing references Drafts.id back,
    // so the Draft itself used to survive as an unreachable orphan. Destroy it
    // too once no canvas card is left pointing at it.
    const draftTx = await Canvas.sequelize.transaction();
    try {
      await deletableDraft.destroy({ transaction: draftTx });
      await destroyUnreferencedDrafts([draftId], draftTx);
      await draftTx.commit();
    } catch (error) {
      if (!draftTx.finished) await draftTx.rollback();
      throw error;
    }

    await touchCanvasTimestamp(canvasId);

    const snapshot = await buildCanvasSnapshot(canvasId);

    res
      .status(200)
      .json({ success: true, message: "Draft removed from canvas" });
    socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to remove draft from canvas:", error);
    res.status(500).json({ error: "Failed to remove draft from canvas" });
  }
});

router.post("/", async (req, res) => {
  try {
    const { draftId, name, description, icon, cardLayout } = req.body;
    const user = await getUserFromRequest(req);

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    // Create empty canvas (no draft)
    if (!draftId) {
      const canvas = await Canvas.create({
        name: name || "New Canvas",
        description: description,
        icon: icon || "",
        cardLayout: cardLayout || "wide",
      });

      await UserCanvas.create({
        canvas_id: canvas.id,
        user_id: user.id,
        permissions: "admin",
      });

      return res.json({
        success: true,
        canvas: {
          id: canvas.id,
          name: canvas.name,
          description: canvas.description,
          cardLayout: canvas.cardLayout,
          drafts: [],
        },
      });
    }

    // Create canvas from draft (existing behavior)
    const draft = await Draft.findByPk(draftId);
    const isSharedWith = await draftHasSharedWithUser(draft, user);
    if (!draft.public && draft.owner_id !== user.id && !isSharedWith) {
      return res
        .status(403)
        .json({ error: "Not authorized to use this draft" });
    }

    const canvas = await Canvas.create({
      name: name || draft.name + " Canvas",
      description: description,
      icon: icon || "",
      cardLayout: cardLayout || "wide",
    });
    const canvasDraft = await CanvasDraft.create({
      canvas_id: canvas.id,
      draft_id: draft.id,
      added_by: user.id,
    });
    const userCanvas = await UserCanvas.create({
      canvas_id: canvas.id,
      user_id: user.id,
      permissions: "admin",
    });

    res.json({
      success: true,
      canvas: {
        id: canvas.id,
        name: canvas.name,
        description: canvas.description,
        cardLayout: canvas.cardLayout,
        drafts: [draft.toJSON()],
      },
    });
  } catch (error) {
    console.error("Failed to save canvas:", error);
    res.status(500).json({ error: "Failed to save canvas" });
  }
});

// Import existing draft to canvas
router.post("/:canvasId/import/draft", protect, async (req, res) => {
  try {
    const { canvasId } = req.params;
    const { draftId, positionX, positionY } = req.body;

    if (!draftId) {
      return res.status(400).json({ error: "draftId is required" });
    }

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    const draft = await Draft.findByPk(draftId);
    if (!draft) {
      return res.status(404).json({ error: "Draft not found" });
    }

    // Check user has access to the draft
    if (draft.owner_id !== req.user.id && !draft.public) {
      const isSharedWith = await draftHasSharedWithUser(draft, req.user);
      if (!isSharedWith) {
        return res
          .status(403)
          .json({ error: "Not authorized to use this draft" });
      }
    }

    // Determine if draft is from versus series (locked) or canvas (editable)
    const isLocked = draft.type === "versus" || !!draft.versus_draft_id;
    const sourceType = draft.versus_draft_id ? "versus" : "canvas";

    const canvasDraft = await CanvasDraft.create({
      canvas_id: canvasId,
      draft_id: draftId,
      positionX: positionX ?? 50,
      positionY: positionY ?? 50,
      is_locked: isLocked,
      source_type: sourceType,
      added_by: req.user.id,
    });

    await touchCanvasTimestamp(canvasId);

    const snapshot = await buildCanvasSnapshot(canvasId);

    res.status(201).json({
      success: true,
      canvasDraft: {
        ...canvasDraft.toJSON(),
        Draft: draft.toJSON(),
      },
    });

    socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to import draft:", error);
    res.status(500).json({ error: "Failed to import draft" });
  }
});

// Import versus series as a group
router.post("/:canvasId/import/series", protect, async (req, res) => {
  let t;
  try {
    const { canvasId } = req.params;
    const { versusDraftId, positionX, positionY } = req.body;

    if (!versusDraftId) {
      return res.status(400).json({ error: "versusDraftId is required" });
    }

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });
    t = await Canvas.sequelize.transaction();

    const versusDraft = await VersusDraft.findByPk(versusDraftId, {
      include: [{ model: Draft, as: "Drafts" }],
    });

    if (!versusDraft) {
      await t.rollback();
      return res.status(404).json({ error: "Versus series not found" });
    }

    // S3 D10: an imported series is put on a canvas by the league send, which
    // builds its own VersusDraft. A second group on this one would share its
    // games, and deleting either group would destroy the other's cards.
    if (versusDraft.league_series_id) {
      await t.rollback();
      return res.status(400).json({
        error:
          "This series was imported from esclub; send it from the league instead",
      });
    }

    // Create the group container
    const group = await CanvasGroup.create(
      {
        canvas_id: canvasId,
        name: versusDraft.name,
        type: "series",
        positionX: positionX ?? 50,
        positionY: positionY ?? 50,
        versus_draft_id: versusDraftId,
        // No "Team 1"/"Team 2" placeholder is stored (T0): the VersusDraft
        // columns keep their defaults, the group metadata leaves the key absent.
        metadata: withoutPlaceholderTeamNames({
          blueTeamName: versusDraft.blueTeamName,
          redTeamName: versusDraft.redTeamName,
          length: versusDraft.length,
          competitive: versusDraft.competitive,
          seriesType: versusDraft.type,
          origin: versusDraft.origin || "live",
          disabledChampions: versusDraft.disabledChampions || [],
          draftMode: versusDraft.type,
          // Seeded here rather than in getSeriesMetadata: that helper's output
          // is spread LAST over merged metadata on the manual-series settings
          // save, so a derived value there would reset a user's correction in
          // the very request that saved it (R1 path 1).
          gameType: deriveGameType(versusDraft.competitive),
        }),
      },
      { transaction: t },
    );

    // Create CanvasDraft for each game in the series
    const drafts = versusDraft.Drafts || [];
    const sortedDrafts = [...drafts].sort(
      (a, b) => a.seriesIndex - b.seriesIndex,
    );

    const createdCanvasDrafts = [];
    for (let i = 0; i < sortedDrafts.length; i++) {
      const draft = sortedDrafts[i];
      const origin = seriesCardOrigin(i);
      const canvasDraft = await CanvasDraft.create(
        {
          canvas_id: canvasId,
          draft_id: draft.id,
          // Container-relative, like every other Card: the group already
          // carries the world position these used to add a second time.
          positionX: origin.x,
          positionY: origin.y,
          is_locked: true,
          group_id: group.id,
          source_type: "versus",
          added_by: req.user.id,
        },
        { transaction: t },
      );
      createdCanvasDrafts.push({
        ...canvasDraft.toJSON(),
        Draft: draft.toJSON(),
      });
    }

    await t.commit();
    await touchCanvasTimestamp(canvasId);

    const snapshot = await buildCanvasSnapshot(canvasId);

    res.status(201).json({
      success: true,
      group: {
        ...group.toJSON(),
        CanvasDrafts: createdCanvasDrafts,
      },
    });

    socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (t && !t.finished) await t.rollback();
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to import series:", error);
    res.status(500).json({ error: "Failed to import series" });
  }
});

router.post(
  "/:canvasId/group/:groupId/convert-to-series",
  protect,
  async (req, res) => {
    let t;
    try {
      const { canvasId, groupId } = req.params;
      const data = normalizeSeriesData(req.body);

      await assertCanvasAccess({
        userId: req.user.id,
        canvasId,
        level: "edit",
      });
      t = await Canvas.sequelize.transaction();

      const group = await CanvasGroup.findOne({
        where: { id: groupId, canvas_id: canvasId },
        transaction: t,
      });

      if (!group) {
        await t.rollback();
        return res.status(404).json({ error: "Group not found" });
      }

      if (group.type !== "custom") {
        await t.rollback();
        return res
          .status(400)
          .json({ error: "Only custom groups can be converted" });
      }

      // The series-leaf invariant (decision 6) was enforced on every PARENTAGE
      // write and on no TYPE write, so this route could turn a container full
      // of Groups into a series — a persisted taxonomy violation one dialog
      // save away, found independently by both round-1 reviewers (plan A13).
      // `SeriesGroupContainer` renders only Cards, `nodeSize` sizes a series
      // from its game count, and §8.1 then rejects every new parentage into it
      // while the illegal state persists.
      const childGroupCount = await CanvasGroup.count({
        where: { parent_group_id: groupId, canvas_id: canvasId },
        transaction: t,
      });
      if (childGroupCount > 0) {
        await t.rollback();
        return res
          .status(400)
          .json({ error: "Can't convert a group that contains groups" });
      }

      const childAnnotationCount = await CanvasAnnotation.count({
        where: { group_id: groupId, canvas_id: canvasId },
        transaction: t,
      });
      if (childAnnotationCount > 0) {
        await t.rollback();
        return res
          .status(400)
          .json({ error: "Can't convert a group that contains notes" });
      }

      const groupCanvasDrafts = await CanvasDraft.findAll({
        where: { canvas_id: canvasId, group_id: groupId },
        include: [{ model: Draft }],
        order: [
          ["positionX", "ASC"],
          ["positionY", "ASC"],
          ["createdAt", "ASC"],
        ],
        transaction: t,
      });

      // A game dragged out of an imported series (D12) can sit in a custom
      // group. Converting would re-point it to the new manual series (or, past
      // the new length, detach it), reset its sides and unlock its card, so
      // refuse the whole conversion before anything is written. Only asked
      // when some game belongs to a series at all.
      const seriesIds = [
        ...new Set(
          groupCanvasDrafts
            .map((canvasDraft) => canvasDraft.Draft?.versus_draft_id)
            .filter(Boolean),
        ),
      ];
      if (
        seriesIds.length > 0 &&
        (await countImportedSeries(seriesIds, t)) > 0
      ) {
        await t.rollback();
        return res.status(400).json({
          error:
            "This group holds a game imported from esclub; move it out before converting",
        });
      }

      // Team links picked in the Group Settings dialog arrive with the very
      // request that creates the series, so they must persist here — the group
      // is not yet a series and cannot be linked by the PUT-group path.
      const teamLinkUpdates = {};
      if (
        Object.prototype.hasOwnProperty.call(req.body, "team1_id") ||
        Object.prototype.hasOwnProperty.call(req.body, "team2_id")
      ) {
        const currentLinks = {
          team1_id: group.team1_id,
          team2_id: group.team2_id,
        };
        const linkableIds = await loadLinkableTeamIds(
          req.body,
          currentLinks,
          req.user.id,
          group.canvas_id,
          t,
        );
        const linkResult = resolveTeamLinkUpdate(
          req.body,
          linkableIds,
          currentLinks,
        );
        if (linkResult.error) {
          await t.rollback();
          return res.status(400).json({ error: linkResult.error });
        }
        Object.assign(teamLinkUpdates, linkResult.updates);
      }

      const versusDraft = await VersusDraft.create(
        {
          ...data,
          origin: "manual",
          owner_id: req.user.id,
        },
        { transaction: t },
      );

      const convertedCanvasDrafts = [];
      const existingToConvert = groupCanvasDrafts.slice(0, data.length);
      const extrasToLeave = groupCanvasDrafts.slice(data.length);
      for (let i = 0; i < existingToConvert.length; i += 1) {
        const canvasDraft = existingToConvert[i];
        await canvasDraft.Draft.update(
          {
            type: "versus",
            versus_draft_id: versusDraft.id,
            seriesIndex: i,
            owner_id: canvasDraft.Draft.owner_id || req.user.id,
            ...getManualSeriesGameDefaults(i),
          },
          { transaction: t },
        );
        await canvasDraft.update(
          { source_type: "versus", is_locked: false },
          { transaction: t },
        );
        convertedCanvasDrafts.push(canvasDraft);
      }
      for (const canvasDraft of extrasToLeave) {
        await canvasDraft.Draft.update(
          { versus_draft_id: null, seriesIndex: null },
          { transaction: t },
        );
        await canvasDraft.update(
          { source_type: "canvas", is_locked: false },
          { transaction: t },
        );
      }

      const lastCanvasDraft = existingToConvert[existingToConvert.length - 1];
      const { x: startX, y: startY } = nextSeriesCardOrigin(lastCanvasDraft);

      for (let i = existingToConvert.length; i < data.length; i += 1) {
        const draft = await Draft.create(
          {
            name: `${data.name} - Game ${i + 1}`,
            type: "versus",
            versus_draft_id: versusDraft.id,
            seriesIndex: i,
            owner_id: req.user.id,
            public: false,
            description: "",
            picks: Array(20).fill(""),
            ...getManualSeriesGameDefaults(i),
          },
          { transaction: t },
        );
        const canvasDraft = await CanvasDraft.create(
          {
            canvas_id: canvasId,
            draft_id: draft.id,
            positionX: startX + (i - existingToConvert.length) * SERIES_GAME_STEP,
            positionY: startY,
            is_locked: false,
            group_id: groupId,
            source_type: "versus",
            added_by: req.user.id,
          },
          { transaction: t },
        );
        canvasDraft.Draft = draft;
        convertedCanvasDrafts.push(canvasDraft);
      }

      // Merge over the stored metadata rather than replacing it (R1 path 2).
      // The old wholesale replacement discarded the group's gameType — turning
      // a custom group the user had tagged "official" into a scrim on
      // conversion — along with layout, gridCols, rowLabels and origin.
      // Precedence: explicit body value, then whatever the group already
      // carried, then derived from the new versus draft.
      const convertedGameType =
        data.gameType ||
        group.metadata?.gameType ||
        deriveGameType(versusDraft.competitive);
      await group.update(
        {
          name: data.name,
          type: "series",
          versus_draft_id: versusDraft.id,
          // Stripped last: getSeriesMetadata copies the VersusDraft's names,
          // which default to "Team 1"/"Team 2" (T0).
          metadata: withoutPlaceholderTeamNames({
            ...group.metadata,
            ...getSeriesMetadata(versusDraft),
            gameType: convertedGameType,
          }),
          ...teamLinkUpdates,
        },
        { transaction: t },
      );

      // Hydrate the linked teams (with rosters) onto the response so the client
      // store gets Team1/Team2 immediately — the Scout button keys on them and
      // must not wait for the next full canvas GET. Read inside the transaction:
      // it sees our own write, and a failure here still rolls the conversion
      // back rather than stranding a converted group behind a 500.
      const groupWithTeams = await CanvasGroup.findOne({
        where: { id: groupId },
        include: GROUP_INCLUDE,
        transaction: t,
      });

      await t.commit();
      await touchCanvasTimestamp(canvasId);

      const snapshot = await buildCanvasSnapshot(canvasId);

      res.status(201).json({
        success: true,
        group: {
          ...projectGroup(groupWithTeams ?? group),
          CanvasDrafts: convertedCanvasDrafts.map((cd) => ({
            ...cd.toJSON(),
            Draft: cd.Draft.toJSON(),
          })),
        },
      });

      socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
    } catch (error) {
      if (t && !t.finished) await t.rollback();
      if (
        respondCanvasMutationError(res, error, {
          NOT_AUTHORIZED:
            "Forbidden: You don't have permission to edit this canvas",
        })
      )
        return;
      console.error("Failed to convert group to series:", error);
      res
        .status(500)
        .json({ error: error.message || "Failed to convert group" });
    }
  },
);

// Create a custom group. `parentId` nests it (design §9.1c, plan A6) — creation
// is a parentage write like any other and goes through `resolveParentage`.
router.post("/:canvasId/group", protect, async (req, res) => {
  let t;
  try {
    const { canvasId } = req.params;
    const { name, positionX, positionY, parentId, metadata, width, height } =
      req.body;

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    const groupName =
      name && typeof name === "string" && name.trim().length > 0
        ? name.trim()
        : await generateUniqueCanvasGroupName("New Group", canvasId);

    // ADR-0006: a Group stores ABSOLUTE world coordinates at every depth, so a
    // nested create writes the position it was given, unrewritten. The Draft
    // branch of the same context menu subtracts the container origin because a
    // Card's coordinates are container-relative; a Group's are not.
    const attributes = {
      canvas_id: canvasId,
      name: groupName,
      type: "custom",
      positionX: positionX ?? 50,
      positionY: positionY ?? 50,
      // A grid container is created at the size its configured rows and
      // columns need, so it opens as the grid it was configured to be rather
      // than at a flat default it only grows out of on the first drop. The
      // 400x200 fallback is what every Group used before and what a series or
      // a free-layout Group still gets.
      width: Number.isFinite(width) && width > 0 ? width : 400,
      height: Number.isFinite(height) && height > 0 ? height : 200,
      // `metadata` on CREATE (design §10, 5c). Without it every new Group was
      // born `free`, so the creation dialog's layout choice needed a follow-up
      // update — a second round trip that leaves the Group `free` if it fails.
      // Through `mergeGroupMetadata` like every other write point, so the D3
      // clear protocol holds here too rather than storing a JSON null.
      ...(metadata && typeof metadata === "object"
        ? { metadata: mergeGroupMetadata({}, metadata) }
        : {}),
    };

    let group;
    if (typeof parentId === "string") {
      // Only the nested create takes the canvas-wide lock; an unparented create
      // keeps its lock-free plan. Validating depth and series-leaf and THEN
      // inserting without the lock is a TOCTOU window against a concurrent
      // reparent, conversion or delete — the same hole the batch route pays for
      // (plan A6, round 1). Same lock, same order, so the two queue rather than
      // deadlock.
      t = await Canvas.sequelize.transaction();
      const rows = await CanvasGroup.findAll({
        where: { canvas_id: canvasId },
        order: GROUP_LOCK_ORDER,
        lock: true,
        transaction: t,
      });
      const lockedById = new Map(rows.map((row) => [row.id, row]));
      // A fresh row cannot be in a cycle, but it can be too deep or under a
      // series, and `resolveParentage` splices it into the tree so `depthOf`
      // can measure a node that does not exist yet.
      const pendingId = "__new__";
      const { rejection } = resolveParentage({
        lockedById,
        pending: new Map([[pendingId, parentId]]),
      });
      if (rejection) {
        await t.rollback();
        return res.status(rejection.status).json({ error: rejection.error });
      }
      group = await CanvasGroup.create(
        { ...attributes, parent_group_id: parentId },
        { transaction: t },
      );
      await t.commit();
    } else {
      group = await CanvasGroup.create(attributes);
    }

    await touchCanvasTimestamp(canvasId);

    const snapshot = await buildCanvasSnapshot(canvasId);

    res.status(201).json({
      success: true,
      group: group.toJSON(),
    });

    socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (t && !t.finished) await t.rollback();
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to create group:", error);
    res.status(500).json({ error: "Failed to create group" });
  }
});

// Delete a group from canvas
router.delete("/:canvasId/group/:groupId", protect, async (req, res) => {
  let t;
  try {
    const { canvasId, groupId } = req.params;
    const keepDrafts = req.query.keepDrafts === "true";

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });
    t = await Canvas.sequelize.transaction();

    // This delete can change Group ancestry, so lock the canvas's Groups as one
    // sorted set. The target is resolved from this locked snapshot rather than
    // by the former unlocked findOne.
    const lockedGroups = await CanvasGroup.findAll({
      where: { canvas_id: canvasId },
      order: GROUP_LOCK_ORDER,
      lock: true,
      transaction: t,
    });
    const group = lockedGroups.find((row) => row.id === groupId);

    if (!group) {
      await t.rollback();
      return res.status(404).json({ error: "Group not found" });
    }

    // The Groups this delete removes. Remove-group-only takes the Group alone
    // and promotes its children below. Remove-with-contents takes the whole
    // subtree (design §8.2, decision 10): every nested Group, Series included,
    // with all of their Cards, notes and connection endpoints.
    const removedGroups = keepDrafts
      ? [group]
      : [group, ...descendantGroupsOf({ groups: lockedGroups }, groupId)];
    const removedGroupIds = removedGroups.map((g) => g.id);
    const removedGroupIdSet = new Set(removedGroupIds);

    // Get draft IDs in the removed Groups
    const groupDrafts = await CanvasDraft.findAll({
      where: { group_id: removedGroupIds, canvas_id: canvasId },
      order: [["draft_id", "ASC"]],
      lock: true,
      transaction: t,
    });
    const draftIdsToRemove = new Set(groupDrafts.map((d) => d.draft_id));

    // Annotations are leaf contents. Lock them after Cards, in ascending id
    // order, before the first write.
    const groupAnnotations = await CanvasAnnotation.findAll({
      where: { group_id: removedGroupIds, canvas_id: canvasId },
      order: [["id", "ASC"]],
      lock: true,
      transaction: t,
    });
    const annotationIdsToRemove = new Set(groupAnnotations.map((a) => a.id));

    // The removed Groups are going away either way, so their backing series
    // would describe nothing. Load them now while the links still exist. Only
    // manual series are ours to delete — a live one is a real drafting session.
    const backingSeriesIds = removedGroups
      .map((g) => g.versus_draft_id)
      .filter(Boolean);
    const manualSeries =
      backingSeriesIds.length > 0
        ? await VersusDraft.findAll({
            where: { id: backingSeriesIds, origin: "manual" },
            order: [["id", "ASC"]],
            transaction: t,
          })
        : [];
    // A manual series can also sit on another canvas (import/series). Its
    // destroy cascades through the game Drafts to every canvas's Cards, so on
    // remove-with-contents a series another Group still shows is kept: this
    // canvas's Cards go, the other canvas keeps its series intact.
    const sharedSeriesIds =
      !keepDrafts && manualSeries.length > 0
        ? new Set(
            (
              await CanvasGroup.findAll({
                where: {
                  versus_draft_id: manualSeries.map((s) => s.id),
                  id: { [Op.notIn]: removedGroupIds },
                },
                attributes: ["versus_draft_id"],
                transaction: t,
              })
            ).map((g) => g.versus_draft_id),
          )
        : new Set();
    const backingSeriesList = manualSeries.filter(
      (s) => !sharedSeriesIds.has(s.id),
    );
    // keepDrafts removes only `group`, so the list is its series or empty.
    const backingSeries = keepDrafts ? (backingSeriesList[0] ?? null) : null;

    // Read every connection before writes begin. The same snapshot is used to
    // trim both Card endpoints and the deleted Group endpoint.
    const allConnections = await CanvasConnection.findAll({
      where: { canvas_id: canvasId },
      transaction: t,
    });

    // keepDrafts also needs the series membership validated before writes.
    const seriesDrafts =
      keepDrafts && backingSeries
        ? await Draft.findAll({
            where: { versus_draft_id: backingSeries.id },
            attributes: ["id"],
            transaction: t,
          })
        : [];

    if (keepDrafts) {
      // Convert positions to absolute and ungroup
      for (const draft of groupDrafts) {
        await draft.update(
          {
            positionX: group.positionX + draft.positionX,
            positionY: group.positionY + draft.positionY,
            group_id: null,
          },
          { transaction: t },
        );
      }

      for (const annotation of groupAnnotations) {
        await annotation.update(
          {
            positionX: group.positionX + annotation.positionX,
            positionY: group.positionY + annotation.positionY,
            group_id: null,
          },
          { transaction: t },
        );
      }

      // These cards stay on the canvas, so their Drafts must stop pointing at
      // the series before we destroy it — versus_draft_id cascades, and would
      // delete the very drafts keepDrafts exists to preserve. Mirrors how the
      // series-creation path releases drafts it does not convert.
      if (backingSeries) {
        const seriesDraftIds = seriesDrafts.map((d) => d.id);

        if (seriesDraftIds.length > 0) {
          await Draft.update(
            { versus_draft_id: null, seriesIndex: null },
            { where: { id: seriesDraftIds }, transaction: t },
          );
          await CanvasDraft.update(
            { source_type: "canvas" },
            { where: { draft_id: seriesDraftIds }, transaction: t },
          );
        }
      }
    } else {
      // Delete all CanvasDrafts in the removed Groups
      await CanvasDraft.destroy({
        where: { group_id: removedGroupIds, canvas_id: canvasId },
        transaction: t,
      });

      // Cards a series does not own (drafts left loose inside the group) have
      // no other owner, so destroying the join rows alone would strand them.
      await destroyUnreferencedDrafts([...draftIdsToRemove], t);

      // Annotation children must be gone before the Group FK target.
      await CanvasAnnotation.destroy({
        where: { group_id: removedGroupIds, canvas_id: canvasId },
        transaction: t,
      });
    }

    // Clean up endpoints from one pre-write snapshot. On remove-with-contents,
    // Card endpoints and the Group endpoint are trimmed together.
    for (const conn of allConnections) {
      const filteredSources = (conn.source_draft_ids || []).filter(
        (src) =>
          !(!keepDrafts && draftIdsToRemove.has(src.draft_id)) &&
          !(
            !keepDrafts &&
            src.type === "annotation" &&
            annotationIdsToRemove.has(src.annotation_id)
          ) &&
          !(src.type === "group" && removedGroupIdSet.has(src.group_id)),
      );
      const filteredTargets = (conn.target_draft_ids || []).filter(
        (tgt) =>
          !(!keepDrafts && draftIdsToRemove.has(tgt.draft_id)) &&
          !(
            !keepDrafts &&
            tgt.type === "annotation" &&
            annotationIdsToRemove.has(tgt.annotation_id)
          ) &&
          !(tgt.type === "group" && removedGroupIdSet.has(tgt.group_id)),
      );

      if (filteredSources.length === 0 || filteredTargets.length === 0) {
        await conn.destroy({ transaction: t });
      } else if (
        filteredSources.length !== conn.source_draft_ids.length ||
        filteredTargets.length !== conn.target_draft_ids.length
      ) {
        conn.source_draft_ids = filteredSources;
        conn.target_draft_ids = filteredTargets;
        conn.changed("source_draft_ids", true);
        conn.changed("target_draft_ids", true);
        await conn.save({ transaction: t });
      }
    }

    if (keepDrafts) {
      // Promote direct child Groups before the destroy (design §8.2.0, plan
      // A2). `parent_group_id` is declared with no `onDelete`, so Postgres
      // applies NO ACTION: without this, deleting a container that holds a
      // Group is a 500 and the container becomes undeletable. Groups store
      // absolute world coordinates at every depth (ADR-0006), so a promotion
      // writes no position.
      await CanvasGroup.update(
        { parent_group_id: group.parent_group_id ?? null },
        {
          where: { parent_group_id: groupId, canvas_id: canvasId },
          transaction: t,
        },
      );

      await group.destroy({ transaction: t });
    } else {
      // The whole subtree in ONE statement: NO ACTION checks the parent FK at
      // statement end, when every child row is gone too. A top-down loop of
      // single destroys would trip it on the first parent (design §8.2.0).
      await CanvasGroup.destroy({
        where: { id: removedGroupIds, canvas_id: canvasId },
        transaction: t,
      });
    }

    // Then the manual series only the removed Groups referenced. On the
    // delete-drafts path this also cascades away the game Drafts the join-row
    // deletion left behind.
    for (const series of backingSeriesList) {
      await series.destroy({ transaction: t });
    }

    await t.commit();
    await touchCanvasTimestamp(canvasId);

    const snapshot = await buildCanvasSnapshot(canvasId);

    res.status(200).json({ success: true, message: "Group deleted" });

    socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (t && !t.finished) await t.rollback();
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to delete group:", error);
    res.status(500).json({ error: "Failed to delete group" });
  }
});

// Update group (name, position, size)
router.put("/:canvasId/group/:groupId", protect, async (req, res) => {
  let t;
  try {
    const { canvasId, groupId } = req.params;
    const { name, positionX, positionY, width, height } = req.body;
    // Reassigned below on an imported series, which drops the team names.
    let { metadata } = req.body;

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });
    t = await Canvas.sequelize.transaction();

    // Lock the group row first (FOR UPDATE), before the VersusDraft and the
    // game Cards: group → VersusDraft is the order the league refresh and the
    // group delete take, so none of them can deadlock with this save (the old
    // unlocked read wrote the VersusDraft and locked the group last). It also
    // means the metadata merged below is the committed one, not a stale copy
    // a concurrent refresh is rewriting. Only this one group is locked, so it
    // can't invert the id-ordered group sets of delete and draft-positions.
    const group = await CanvasGroup.findOne({
      where: { id: groupId, canvas_id: canvasId },
      lock: true,
      transaction: t,
    });

    if (!group) {
      await t.rollback();
      return res.status(404).json({ error: "Group not found" });
    }

    // S3 D9: on an imported series esclub sets the teams, names, length and
    // draft type. Read the VersusDraft whenever the request could touch one
    // of those, and refuse before anything is written. The manual-series
    // branch below reuses this row instead of reading it again.
    const hasMetadata = metadata && typeof metadata === "object";
    const hasTeamLinks = hasKey(req.body, "team1_id") || hasKey(req.body, "team2_id");
    let versusDraft = null;
    let versusDraftLoaded = false;
    if (group.versus_draft_id && (hasMetadata || hasTeamLinks)) {
      versusDraft = await VersusDraft.findByPk(group.versus_draft_id, {
        transaction: t,
      });
      versusDraftLoaded = true;
      if (versusDraft?.league_series_id) {
        const refusal = importedSeriesRefusal(req.body, group, versusDraft);
        if (refusal) {
          await t.rollback();
          return res.status(400).json({ error: refusal });
        }
        // The team names are server-owned here: ignore the body's (the
        // dialog sends the linked teams' current names) so neither the group
        // metadata nor the VersusDraft below takes them.
        if (hasMetadata) metadata = withoutImportedTeamNames(metadata);
      }
    }

    // Build update object with only provided fields
    const updates = {};
    if (
      name !== undefined &&
      typeof name === "string" &&
      name.trim().length > 0
    ) {
      updates.name = name.trim();
    }
    if (typeof positionX === "number") updates.positionX = positionX;
    if (typeof positionY === "number") updates.positionY = positionY;
    if (typeof width === "number" || width === null) updates.width = width;
    if (typeof height === "number" || height === null) updates.height = height;
    if (metadata && typeof metadata === "object") {
      updates.metadata = mergeGroupMetadata(group.metadata, metadata);
    }

    // Team linking (own-right validated, teamAccess.canLinkTeam). team1_id/team2_id may be string|null.
    if (
      Object.prototype.hasOwnProperty.call(req.body, "team1_id") ||
      Object.prototype.hasOwnProperty.call(req.body, "team2_id")
    ) {
      const currentLinks = {
        team1_id: group.team1_id,
        team2_id: group.team2_id,
      };
      const linkableIds = await loadLinkableTeamIds(
        req.body,
        currentLinks,
        req.user.id,
        group.canvas_id,
        t,
      );
      const linkResult = resolveTeamLinkUpdate(
        req.body,
        linkableIds,
        currentLinks,
      );
      if (linkResult.error) {
        await t.rollback();
        return res.status(400).json({ error: linkResult.error });
      }
      Object.assign(updates, linkResult.updates);
    }

    if (Object.keys(updates).length === 0) {
      await t.rollback();
      return res.status(400).json({ error: "No valid fields to update" });
    }

    // Declared out here because the response builder below reads it: a length
    // change creates or destroys game Cards server-side, and the saving client
    // needs them back to reflow the parent grid against the new footprint.
    let lengthChanged = false;
    if (group.versus_draft_id && (hasMetadata || updates.name)) {
      if (!versusDraftLoaded) {
        versusDraft = await VersusDraft.findByPk(group.versus_draft_id, {
          transaction: t,
        });
      }

      if (versusDraft && versusDraft.origin === "manual") {
        const seriesMetadata =
          metadata && typeof metadata === "object" ? metadata : {};
        const seriesUpdates = {};
        if (updates.name) seriesUpdates.name = updates.name;
        if (seriesMetadata.blueTeamName !== undefined) {
          seriesUpdates.blueTeamName = seriesMetadata.blueTeamName;
        }
        if (seriesMetadata.redTeamName !== undefined) {
          seriesUpdates.redTeamName = seriesMetadata.redTeamName;
        }
        const nextType = seriesMetadata.seriesType || seriesMetadata.draftMode;
        if (nextType !== undefined && VALID_DRAFT_MODES.has(nextType)) {
          seriesUpdates.type = nextType;
        }
        if (Array.isArray(seriesMetadata.disabledChampions)) {
          seriesUpdates.disabledChampions = seriesMetadata.disabledChampions;
        }

        const nextLength = Number(seriesMetadata.length);
        if (
          isValidSeriesLength(nextLength) &&
          nextLength !== versusDraft.length
        ) {
          await syncManualSeriesLength({
            canvasId,
            actorId: req.user.id,
            group,
            versusDraft,
            targetLength: nextLength,
            transaction: t,
          });
          seriesUpdates.length = nextLength;
          lengthChanged = true;
        }

        if (Object.keys(seriesUpdates).length > 0) {
          await versusDraft.update(seriesUpdates, { transaction: t });
          // R1 path 1. This branch runs on EVERY manual-series settings save,
          // including a rename alone — where `metadata` was never sent, so
          // `updates.metadata` is undefined and the old spread was a full
          // replacement that wiped gameType, layout, gridCols, rowLabels and
          // origin.
          //
          // The base is `updates.metadata` when the request carried metadata
          // (it is ALREADY merged over group.metadata, clear protocol applied)
          // and the stored metadata otherwise. Re-spreading group.metadata on
          // top of updates.metadata would resurrect a gameType the same request
          // just cleared.
          const baseMetadata = updates.metadata ?? group.metadata ?? {};
          updates.metadata = {
            ...baseMetadata,
            ...getSeriesMetadata({ ...versusDraft.toJSON(), ...seriesUpdates }),
          };
        }
      }
    }

    // The one place the final metadata is known: it may come from
    // mergeGroupMetadata alone or from the getSeriesMetadata spread above.
    // Strip here so no branch can store a "Team 1"/"Team 2" placeholder (T0).
    if (updates.metadata) {
      updates.metadata = withoutPlaceholderTeamNames(updates.metadata);
    }

    await group.update(updates, { transaction: t });
    await t.commit();
    await touchCanvasTimestamp(canvasId);

    const groupWithTeams = await CanvasGroup.findOne({
      where: { id: groupId },
      include: GROUP_INCLUDE,
    });

    // A length change creates or destroys game Cards server-side. The saving
    // client needs them to run the parent grid's reflow as the SINGLE writer —
    // the canvasUpdate broadcast below reaches every editor and names no group,
    // so reflowing from it would have N clients each commit (design §6.1).
    // Same shape as convertGroupToSeries, which the client already consumes.
    let responseGroup = projectGroup(groupWithTeams);
    if (lengthChanged) {
      const groupCanvasDrafts = await CanvasDraft.findAll({
        where: { canvas_id: canvasId, group_id: groupId },
        include: [{ model: Draft }],
        order: [
          ["positionX", "ASC"],
          ["positionY", "ASC"],
          ["createdAt", "ASC"],
        ],
      });
      responseGroup = {
        ...responseGroup,
        CanvasDrafts: groupCanvasDrafts.map((cd) => ({
          ...cd.toJSON(),
          Draft: cd.Draft.toJSON(),
        })),
      };
    }
    // Which socket event this update gets depends only on `updates`, decided
    // before the transaction ever ran — so the branch is knowable here, ahead
    // of the response. Only the `canvasUpdate` branch needs a snapshot; the
    // dimension guard below is on BOTH width and height being numbers, so the
    // hot resize-drag path (`groupResized`) never pays for one.
    //
    // The dimension guard is on BOTH being numbers: the route accepts one
    // dimension or an explicit `null`, while `GroupResizedSchema` requires both
    // numeric — so `{positionX, width: null}` would emit an event every client
    // silently drops.
    const isDimensionOnlyResize =
      updates.metadata === undefined &&
      typeof updates.width === "number" &&
      typeof updates.height === "number";

    // Read the broadcast snapshot BEFORE sending the response: a DB failure
    // here must produce a clean 500, not throw ERR_HTTP_HEADERS_SENT out of
    // an already-sent response (Express 4 does not catch that, and the
    // process has no unhandledRejection handler — it would crash the
    // backend).
    const snapshot = isDimensionOnlyResize
      ? null
      : await buildCanvasSnapshot(canvasId);

    res.status(200).json({ success: true, group: responseGroup });

    // Emit appropriate socket event.
    //
    // This route is the RESIZE route; it never emits `groupMoved`. The only
    // caller that ever sent a bare position was the container drag, and since
    // 5a-2 that commits through `PUT /draft-positions`, where the server can
    // fan the delta out over the subtree. The `groupMoved` this used to emit
    // was a left-edge resize telling every other client "the frame moved" — and
    // a receiver that fanned that out would drag the child Groups left by
    // `expandLeft` with nothing to correct it, because a left-edge resize moves
    // the frame's edge and NOT world space (design 3.1c, plan A3).
    //
    // Two branches, in this order:
    //
    //  - A metadata change takes the full payload, because `groupResized`
    //    carries dimensions only. Since 5a-0 a resize also persists the manual
    //    size floor, and a client left on a stale floor resolves this container
    //    to the wrong size on its next drop.
    //  - Otherwise a resize emits `groupResized`, whose handler rebases child
    //    CARDS by the left-edge delta and correctly leaves child Groups alone
    //    (they are absolute at every depth, ADR-0006).
    if (isDimensionOnlyResize) {
      socketService.emitToRoom(canvasId, "groupResized", {
        groupId,
        width: group.width,
        height: group.height,
        ...(updates.positionX !== undefined
          ? { positionX: group.positionX }
          : {}),
      });
    } else {
      // Name / metadata / partial-dimension changes: full canvas update.
      socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
    }
  } catch (error) {
    if (t && !t.finished) await t.rollback();
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to update group:", error);
    res.status(500).json({ error: "Failed to update group" });
  }
});

router.delete("/:canvasId", protect, async (req, res) => {
  let t;
  try {
    const { canvasId } = req.params;

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "admin" });
    t = await Canvas.sequelize.transaction();

    // Groups disappear by DB CASCADE the moment the canvas does, so this is the
    // last point at which the canvas -> group -> series link is readable. Once
    // Canvas.destroy runs, the manual series backing these groups is
    // unreachable and would leak permanently.
    const canvasGroups = await CanvasGroup.findAll({
      where: { canvas_id: canvasId },
      attributes: ["versus_draft_id"],
      transaction: t,
    });
    await destroyManualSeriesForGroups(canvasGroups, t);

    await CanvasConnection.destroy({
      where: { canvas_id: canvasId },
      transaction: t,
    });
    await CanvasDraft.destroy({
      where: { canvas_id: canvasId },
      transaction: t,
    });
    await CanvasAnnotation.destroy({
      where: { canvas_id: canvasId },
      transaction: t,
    });
    await destroyPoolsForCanvas(canvasId, t);
    await UserCanvas.destroy({
      where: { canvas_id: canvasId },
      transaction: t,
    });

    const affectedRows = await Canvas.destroy({
      where: { id: canvasId },
      transaction: t,
    });

    if (affectedRows > 0) {
      await t.commit();
      res.status(200).json({ success: true, message: "Canvas deleted" });
    } else {
      await t.rollback();
      res.status(404).json({ success: false, message: "Canvas not found" });
    }
  } catch (error) {
    if (t && !t.finished) await t.rollback();
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You must be an admin to delete this canvas",
      })
    )
      return;
    console.error("Failed to delete canvas:", error);
    res.status(500).json({ error: "Failed to delete canvas" });
  }
});

// "Changed since your last visit": clear some drafts one by one (they were
// on the member's screen), or all of them ("Mark all seen").
router.post("/:canvasId/changes/seen", protect, async (req, res) => {
  try {
    const { canvasId } = req.params;
    // [{ id, at }]: the draft, and the edit time that was on screen.
    const { drafts } = req.body ?? {};
    if (
      !Array.isArray(drafts) ||
      drafts.length === 0 ||
      drafts.length > 500 ||
      !drafts.every(
        (d) =>
          d &&
          typeof d.id === "string" &&
          d.id.length <= 64 &&
          typeof d.at === "string" &&
          Number.isFinite(Date.parse(d.at)),
      )
    ) {
      return res.status(400).json({ error: "drafts must be 1-500 { id, at }" });
    }
    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "view" });
    const ok = await canvasChanges.markDraftsSeen({
      canvasId,
      userId: req.user.id,
      drafts: drafts.map(({ id, at }) => ({ id, at })),
    });
    if (!ok) return res.status(403).json({ error: "Not authorized to access this canvas" });
    res.json({ success: true });
  } catch (error) {
    if (respondCanvasMutationError(res, error, {
      NOT_AUTHORIZED: "Not authorized to access this canvas",
    })) return;
    console.error("Failed to mark canvas changes seen:", error);
    res.status(500).json({ error: "Failed to mark changes seen" });
  }
});

router.post("/:canvasId/changes/seen-all", protect, async (req, res) => {
  try {
    const { canvasId } = req.params;
    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "view" });
    const since = await canvasChanges.markAllSeen({ canvasId, userId: req.user.id });
    if (!since) return res.status(403).json({ error: "Not authorized to access this canvas" });
    res.json({ success: true, since });
  } catch (error) {
    if (respondCanvasMutationError(res, error, {
      NOT_AUTHORIZED: "Not authorized to access this canvas",
    })) return;
    console.error("Failed to mark all canvas changes seen:", error);
    res.status(500).json({ error: "Failed to mark changes seen" });
  }
});

router.patch("/:canvasId/viewport", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);

    if (!user) {
      return res.status(401).json({ error: "Not authorized, no user found" });
    }

    const { canvasId } = req.params;
    const { x, y, zoom } = req.body;

    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof zoom !== "number"
    ) {
      return res.status(400).json({ error: "Invalid viewport data" });
    }

    // One async-commit UPDATE with a lock timeout — see
    // services/viewportPersistence.js for why this write must never queue.
    const outcome = await viewportPersistence.persistViewport({
      userId: user.id,
      canvasId,
      viewport: { x, y, zoom },
    });

    if (outcome === "no-access") {
      return res
        .status(403)
        .json({ error: "Forbidden: You don't have access to this canvas" });
    }

    res.status(200).json({
      success: true,
      message: "Viewport updated",
      viewport: { x, y, zoom },
      // false = the row was busy and we dropped this write; the next pan
      // re-sends it. The client must NOT retry.
      persisted: outcome === "saved",
    });
  } catch (error) {
    console.error("Failed to update viewport:", error);
    res.status(500).json({ error: "Failed to update viewport" });
  }
});

router.patch("/:canvasId/name", protect, async (req, res) => {
  try {
    const { canvasId } = req.params;
    const { name, description, icon } = req.body;

    if (!name || typeof name !== "string") {
      return res.status(400).json({ error: "Invalid canvas name" });
    }

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    const canvas = await Canvas.findByPk(canvasId);

    if (!canvas) {
      return res.status(404).json({ error: "Canvas not found" });
    }

    canvas.name = name;
    if (description !== undefined) {
      canvas.description = description;
    }
    if (icon !== undefined) {
      canvas.icon = icon;
    }
    await canvas.save();

    const snapshot = await buildCanvasSnapshot(canvasId);
    const canvasJSON = canvas.toJSON();

    res.status(200).json({
      success: true,
      message: "Canvas name updated",
      canvas: canvasJSON,
    });

    socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to update canvas name:", error);
    res.status(500).json({ error: "Failed to update canvas name" });
  }
});

router.patch("/:canvasId/card-layout", protect, async (req, res) => {
  try {
    const { canvasId } = req.params;
    const { cardLayout } = req.body;

    if (
      ![
        "vertical",
        "horizontal",
        "wide",
        "wide-draft-order",
        "compact",
        "draft-order",
      ].includes(cardLayout)
    ) {
      return res.status(400).json({ error: "Invalid card layout" });
    }

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    const canvas = await Canvas.findByPk(canvasId);

    if (!canvas) {
      return res.status(404).json({ error: "Canvas not found" });
    }

    canvas.cardLayout = cardLayout;
    await canvas.save();

    const snapshot = await buildCanvasSnapshot(canvasId);

    res.status(200).json({
      success: true,
      message: "Canvas card layout updated",
      canvas: canvas.toJSON(),
    });

    socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to update canvas card layout:", error);
    res.status(500).json({ error: "Failed to update canvas card layout" });
  }
});

router.get("/:canvasId/users", protect, async (req, res) => {
  try {
    const { canvasId } = req.params;

    const requesterUserCanvas = await UserCanvas.findOne({
      where: { canvas_id: canvasId, user_id: req.user.id },
    });

    if (!requesterUserCanvas) {
      return res
        .status(403)
        .json({ error: "Forbidden: You don't have access to this canvas" });
    }

    // No email: any member (including view-only) can fetch this list for
    // the Share popover, and nothing in the UI renders email anymore.
    const canvas = await Canvas.findByPk(canvasId, {
      include: [
        {
          model: User,
          attributes: ["id", "name", "picture", "display_name"],
          through: {
            attributes: [
              "permissions",
              "lastAccessedAt",
              "createdAt",
              "lastViewportX",
              "lastViewportY",
              "lastZoomLevel",
            ],
          },
        },
      ],
    });

    if (!canvas) {
      return res.status(404).json({ error: "Canvas not found" });
    }

    // Find the owner (user with earliest createdAt in UserCanvas)
    let ownerId = null;
    let earliestDate = null;
    for (const user of canvas.Users) {
      const createdAt = new Date(user.UserCanvas.createdAt);
      if (!earliestDate || createdAt < earliestDate) {
        earliestDate = createdAt;
        ownerId = user.id;
      }
    }

    const users = canvas.Users.map((user) => ({
      id: user.id,
      name: user.name,
      picture: user.picture,
      display_name: user.display_name,
      permissions: user.UserCanvas.permissions,
      lastAccessedAt: user.UserCanvas.lastAccessedAt,
      // The minimap uses last-known viewports to place offline coaches.
      lastViewport:
        user.UserCanvas.lastViewportX === null ||
        user.UserCanvas.lastViewportY === null ||
        user.UserCanvas.lastZoomLevel === null
          ? null
          : {
              x: user.UserCanvas.lastViewportX,
              y: user.UserCanvas.lastViewportY,
              zoom: user.UserCanvas.lastZoomLevel,
            },
      isOwner: user.id === ownerId,
    }));

    res.json({ users });
  } catch (error) {
    console.error("Failed to fetch canvas users:", error);
    res.status(500).json({ error: "Failed to fetch canvas users" });
  }
});

router.put("/:canvasId/users/:userId", protect, async (req, res) => {
  try {
    const { canvasId, userId } = req.params;
    const { permissions } = req.body;

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "admin" });

    if (!["view", "edit", "admin"].includes(permissions)) {
      return res.status(400).json({ error: "Invalid permissions value" });
    }

    const [affectedRows] = await UserCanvas.update(
      { permissions },
      {
        where: {
          canvas_id: canvasId,
          user_id: userId,
        },
      },
    );

    if (affectedRows > 0) {
      res
        .status(200)
        .json({ success: true, message: "User permissions updated" });
    } else {
      res
        .status(404)
        .json({ success: false, message: "User not found on this canvas" });
    }
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED: "Forbidden: You must be an admin to manage users",
      })
    )
      return;
    res.status(500).json({ error: "Failed to update user permissions" });
  }
});

router.delete("/:canvasId/users/:userId", protect, async (req, res) => {
  try {
    const { canvasId, userId } = req.params;

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "admin" });

    const affectedRows = await UserCanvas.destroy({
      where: {
        canvas_id: canvasId,
        user_id: userId,
      },
    });

    if (affectedRows > 0) {
      // Room membership is the ACL for presence relays, so revoking access
      // must also force the user's live sockets out of the canvas room.
      presenceEjection.ejectUserFromCanvas(canvasId, userId);
      res
        .status(200)
        .json({ success: true, message: "User removed from canvas" });
    } else {
      res
        .status(404)
        .json({ success: false, message: "User not found on this canvas" });
    }
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED: "Forbidden: You must be an admin to remove users",
      })
    )
      return;
    console.error("Failed to remove user:", error);
    res.status(500).json({ error: "Failed to remove user" });
  }
});

router.post("/:canvasId/connections", protect, async (req, res) => {
  try {
    const { canvasId } = req.params;
    const { sourceDraftIds, targetDraftIds, style, vertices } = req.body;

    // Validation
    if (!Array.isArray(sourceDraftIds) || sourceDraftIds.length === 0) {
      return res.status(400).json({
        error: "At least one source is required",
      });
    }

    if (!Array.isArray(targetDraftIds) || targetDraftIds.length === 0) {
      return res.status(400).json({
        error: "At least one target is required",
      });
    }

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    // Validate all endpoint IDs exist on this canvas
    const canvasDrafts = await CanvasDraft.findAll({
      where: { canvas_id: canvasId },
      attributes: ["draft_id"],
    });
    const validDraftIds = new Set(canvasDrafts.map((cd) => cd.draft_id));

    const canvasGroups = await CanvasGroup.findAll({
      where: { canvas_id: canvasId },
      attributes: ["id"],
    });
    const validGroupIds = new Set(canvasGroups.map((g) => g.id));

    const canvasAnnotations = await CanvasAnnotation.findAll({
      where: { canvas_id: canvasId },
      attributes: ["id"],
    });
    const validAnnotationIds = new Set(canvasAnnotations.map((a) => a.id));

    for (const src of sourceDraftIds) {
      if (src.groupId) {
        if (!validGroupIds.has(src.groupId)) {
          return res.status(400).json({
            error: `Source group ${src.groupId} not found on canvas`,
          });
        }
      } else if (src.annotationId) {
        if (!validAnnotationIds.has(src.annotationId)) {
          return res.status(400).json({
            error: `Source annotation ${src.annotationId} not found on canvas`,
          });
        }
      } else if (!validDraftIds.has(src.draftId)) {
        return res.status(400).json({
          error: `Source draft ${src.draftId} not found on canvas`,
        });
      }
    }

    for (const tgt of targetDraftIds) {
      if (tgt.groupId) {
        if (!validGroupIds.has(tgt.groupId)) {
          return res.status(400).json({
            error: `Target group ${tgt.groupId} not found on canvas`,
          });
        }
      } else if (tgt.annotationId) {
        if (!validAnnotationIds.has(tgt.annotationId)) {
          return res.status(400).json({
            error: `Target annotation ${tgt.annotationId} not found on canvas`,
          });
        }
      } else if (!validDraftIds.has(tgt.draftId)) {
        return res.status(400).json({
          error: `Target draft ${tgt.draftId} not found on canvas`,
        });
      }
    }

    // Transform to backend format
    const formatEndpoint = (ep) => {
      if (ep.groupId) {
        return {
          type: "group",
          group_id: ep.groupId,
          anchor_type: ep.anchorType || "top",
        };
      }
      if (ep.annotationId) {
        return {
          type: "annotation",
          annotation_id: ep.annotationId,
          anchor_type: ep.anchorType || "top",
        };
      }
      return {
        type: "draft",
        draft_id: ep.draftId,
        anchor_type: ep.anchorType || "top",
      };
    };

    const sourceDraftIdsFormatted = sourceDraftIds.map(formatEndpoint);
    const targetDraftIdsFormatted = targetDraftIds.map(formatEndpoint);

    const connection = await CanvasConnection.create({
      canvas_id: canvasId,
      source_draft_ids: sourceDraftIdsFormatted,
      target_draft_ids: targetDraftIdsFormatted,
      vertices: vertices || [],
      style: style || "solid",
    });

    await touchCanvasTimestamp(canvasId);

    res.status(201).json({
      success: true,
      connection: connection.toJSON(),
    });

    const connections = await CanvasConnection.findAll({
      where: { canvas_id: canvasId },
      raw: true,
    });

    socketService.emitToRoom(canvasId, "connectionCreated", {
      connection: connection.toJSON(),
      allConnections: connections,
    });
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to create connection:", error);
    res.status(500).json({ error: "Failed to create connection" });
  }
});

router.patch(
  "/:canvasId/connections/:connectionId",
  protect,
  async (req, res) => {
    try {
      const { canvasId, connectionId } = req.params;
      const { addSource, addTarget } = req.body;

      await assertCanvasAccess({
        userId: req.user.id,
        canvasId,
        level: "edit",
      });

      const connection = await CanvasConnection.findOne({
        where: { id: connectionId, canvas_id: canvasId },
      });

      if (!connection) {
        return res.status(404).json({
          error: "Connection not found",
        });
      }

      // Validate endpoints exist on canvas
      const canvasDrafts = await CanvasDraft.findAll({
        where: { canvas_id: canvasId },
        attributes: ["draft_id"],
      });
      const validDraftIds = new Set(canvasDrafts.map((cd) => cd.draft_id));

      const canvasGroups = await CanvasGroup.findAll({
        where: { canvas_id: canvasId },
        attributes: ["id"],
      });
      const validGroupIds = new Set(canvasGroups.map((g) => g.id));

      const canvasAnnotations = await CanvasAnnotation.findAll({
        where: { canvas_id: canvasId },
        attributes: ["id"],
      });
      const validAnnotationIds = new Set(canvasAnnotations.map((a) => a.id));

      const formatEndpoint = (ep) => {
        if (ep.groupId) {
          return {
            type: "group",
            group_id: ep.groupId,
            anchor_type: ep.anchorType || "top",
          };
        }
        if (ep.annotationId) {
          return {
            type: "annotation",
            annotation_id: ep.annotationId,
            anchor_type: ep.anchorType || "top",
          };
        }
        return {
          type: "draft",
          draft_id: ep.draftId,
          anchor_type: ep.anchorType || "top",
        };
      };

      if (addSource) {
        if (addSource.groupId) {
          if (!validGroupIds.has(addSource.groupId)) {
            return res.status(400).json({
              error: `Group ${addSource.groupId} not found on canvas`,
            });
          }
        } else if (addSource.annotationId) {
          if (!validAnnotationIds.has(addSource.annotationId)) {
            return res.status(400).json({
              error: `Annotation ${addSource.annotationId} not found on canvas`,
            });
          }
        } else if (!validDraftIds.has(addSource.draftId)) {
          return res.status(400).json({
            error: `Draft ${addSource.draftId} not found on canvas`,
          });
        }

        const newSource = formatEndpoint(addSource);

        // Check if already exists
        const exists = connection.source_draft_ids.some((src) =>
          newSource.type === "group"
            ? src.type === "group" && src.group_id === newSource.group_id
            : newSource.type === "annotation"
              ? src.type === "annotation" &&
                src.annotation_id === newSource.annotation_id
              : src.draft_id === newSource.draft_id,
        );

        if (!exists) {
          connection.source_draft_ids = [
            ...connection.source_draft_ids,
            newSource,
          ];
          connection.changed("source_draft_ids", true);
        }
      }

      if (addTarget) {
        if (addTarget.groupId) {
          if (!validGroupIds.has(addTarget.groupId)) {
            return res.status(400).json({
              error: `Group ${addTarget.groupId} not found on canvas`,
            });
          }
        } else if (addTarget.annotationId) {
          if (!validAnnotationIds.has(addTarget.annotationId)) {
            return res.status(400).json({
              error: `Annotation ${addTarget.annotationId} not found on canvas`,
            });
          }
        } else if (!validDraftIds.has(addTarget.draftId)) {
          return res.status(400).json({
            error: `Draft ${addTarget.draftId} not found on canvas`,
          });
        }

        const newTarget = formatEndpoint(addTarget);

        // Check if already exists
        const exists = connection.target_draft_ids.some((tgt) =>
          newTarget.type === "group"
            ? tgt.type === "group" && tgt.group_id === newTarget.group_id
            : newTarget.type === "annotation"
              ? tgt.type === "annotation" &&
                tgt.annotation_id === newTarget.annotation_id
              : tgt.draft_id === newTarget.draft_id,
        );

        if (!exists) {
          connection.target_draft_ids = [
            ...connection.target_draft_ids,
            newTarget,
          ];
          connection.changed("target_draft_ids", true);
        }
      }

      await connection.save();
      await touchCanvasTimestamp(canvasId);

      res.status(200).json({
        success: true,
        connection: connection.toJSON(),
      });

      const connections = await CanvasConnection.findAll({
        where: { canvas_id: canvasId },
        raw: true,
      });

      socketService.emitToRoom(canvasId, "connectionUpdated", {
        connection: connection.toJSON(),
        allConnections: connections,
      });
    } catch (error) {
      if (
        respondCanvasMutationError(res, error, {
          NOT_AUTHORIZED:
            "Forbidden: You don't have permission to edit this canvas",
        })
      )
        return;
      console.error("Failed to update connection:", error);
      res.status(500).json({ error: "Failed to update connection" });
    }
  },
);

router.delete(
  "/:canvasId/connections/:connectionId",
  protect,
  async (req, res) => {
    try {
      const { canvasId, connectionId } = req.params;

      await assertCanvasAccess({
        userId: req.user.id,
        canvasId,
        level: "edit",
      });

      const affectedRows = await CanvasConnection.destroy({
        where: {
          id: connectionId,
          canvas_id: canvasId,
        },
      });

      if (affectedRows > 0) {
        await touchCanvasTimestamp(canvasId);

        res.status(200).json({
          success: true,
          message: "Connection deleted",
        });

        const connections = await CanvasConnection.findAll({
          where: { canvas_id: canvasId },
          raw: true,
        });

        socketService.emitToRoom(canvasId, "connectionDeleted", {
          connectionId,
          allConnections: connections,
        });
      } else {
        res.status(404).json({
          success: false,
          message: "Connection not found",
        });
      }
    } catch (error) {
      if (
        respondCanvasMutationError(res, error, {
          NOT_AUTHORIZED:
            "Forbidden: You don't have permission to edit this canvas",
        })
      )
        return;
      console.error("Failed to delete connection:", error);
      res.status(500).json({ error: "Failed to delete connection" });
    }
  },
);

// Vertex Management Endpoints

// Create a new vertex on a connection
router.post(
  "/:canvasId/connections/:connectionId/vertices",
  protect,
  async (req, res) => {
    try {
      const { canvasId, connectionId } = req.params;
      const { x, y, insertAfterIndex } = req.body;

      if (typeof x !== "number" || typeof y !== "number") {
        return res.status(400).json({
          error: "Invalid vertex coordinates",
        });
      }

      await assertCanvasAccess({
        userId: req.user.id,
        canvasId,
        level: "edit",
      });

      const connection = await CanvasConnection.findOne({
        where: { id: connectionId, canvas_id: canvasId },
      });

      if (!connection) {
        return res.status(404).json({
          error: "Connection not found",
        });
      }

      // Generate unique ID for the new vertex
      const newVertex = {
        id: require("crypto").randomUUID(),
        x,
        y,
      };

      // Insert vertex at specified index or append to end
      const vertices = [...(connection.vertices || [])];
      if (typeof insertAfterIndex === "number" && insertAfterIndex >= 0) {
        vertices.splice(insertAfterIndex + 1, 0, newVertex);
      } else {
        vertices.push(newVertex);
      }

      connection.vertices = vertices;
      connection.changed("vertices", true);
      await connection.save();
      await touchCanvasTimestamp(canvasId);

      res.status(201).json({
        success: true,
        vertex: newVertex,
        connection: connection.toJSON(),
      });

      const connections = await CanvasConnection.findAll({
        where: { canvas_id: canvasId },
        raw: true,
      });

      socketService.emitToRoom(canvasId, "vertexCreated", {
        connectionId: connection.id,
        vertex: newVertex,
        allConnections: connections,
      });
    } catch (error) {
      if (
        respondCanvasMutationError(res, error, {
          NOT_AUTHORIZED:
            "Forbidden: You don't have permission to edit this canvas",
        })
      )
        return;
      console.error("Failed to create vertex:", error);
      res.status(500).json({ error: "Failed to create vertex" });
    }
  },
);

// Update a vertex position (for dragging)
router.put(
  "/:canvasId/connections/:connectionId/vertices/:vertexId",
  protect,
  async (req, res) => {
    try {
      const { canvasId, connectionId, vertexId } = req.params;
      const { x, y } = req.body;

      if (typeof x !== "number" || typeof y !== "number") {
        return res.status(400).json({
          error: "Invalid vertex coordinates",
        });
      }

      await assertCanvasAccess({
        userId: req.user.id,
        canvasId,
        level: "edit",
      });

      const connection = await CanvasConnection.findOne({
        where: { id: connectionId, canvas_id: canvasId },
      });

      if (!connection) {
        return res.status(404).json({
          error: "Connection not found",
        });
      }

      const vertices = connection.vertices || [];
      const vertexIndex = vertices.findIndex((v) => v.id === vertexId);

      if (vertexIndex === -1) {
        return res.status(404).json({
          error: "Vertex not found",
        });
      }

      vertices[vertexIndex].x = x;
      vertices[vertexIndex].y = y;

      connection.vertices = vertices;
      connection.changed("vertices", true);
      await connection.save();
      await touchCanvasTimestamp(canvasId);

      res.status(200).json({
        success: true,
        vertex: vertices[vertexIndex],
      });

      socketService.emitToRoom(canvasId, "vertexUpdated", {
        connectionId: connection.id,
        vertexId: vertices[vertexIndex].id,
        x: vertices[vertexIndex].x,
        y: vertices[vertexIndex].y,
      });
    } catch (error) {
      if (
        respondCanvasMutationError(res, error, {
          NOT_AUTHORIZED:
            "Forbidden: You don't have permission to edit this canvas",
        })
      )
        return;
      console.error("Failed to update vertex:", error);
      res.status(500).json({ error: "Failed to update vertex" });
    }
  },
);

// Delete a vertex and auto-reconnect
router.delete(
  "/:canvasId/connections/:connectionId/vertices/:vertexId",
  protect,
  async (req, res) => {
    try {
      const { canvasId, connectionId, vertexId } = req.params;

      await assertCanvasAccess({
        userId: req.user.id,
        canvasId,
        level: "edit",
      });

      const connection = await CanvasConnection.findOne({
        where: { id: connectionId, canvas_id: canvasId },
      });

      if (!connection) {
        return res.status(404).json({
          error: "Connection not found",
        });
      }

      const vertices = connection.vertices || [];
      const filteredVertices = vertices.filter((v) => v.id !== vertexId);

      if (filteredVertices.length === vertices.length) {
        return res.status(404).json({
          error: "Vertex not found",
        });
      }

      connection.vertices = filteredVertices;
      connection.changed("vertices", true);
      await connection.save();
      await touchCanvasTimestamp(canvasId);

      res.status(200).json({
        success: true,
        message: "Vertex deleted",
        connection: connection.toJSON(),
      });

      socketService.emitToRoom(canvasId, "vertexDeleted", {
        connectionId: connection.id,
        vertexId,
      });
    } catch (error) {
      if (
        respondCanvasMutationError(res, error, {
          NOT_AUTHORIZED:
            "Forbidden: You don't have permission to edit this canvas",
        })
      )
        return;
      console.error("Failed to delete vertex:", error);
      res.status(500).json({ error: "Failed to delete vertex" });
    }
  },
);

// Annotation routes live in their own file (canvas.js is 3300 lines) but mount
// under the same prefix, so the URLs are `/api/canvas/:canvasId/annotations`.
router.use(require("./canvasAnnotations"));
// Pool routes live in their own file for the same reason, mounted under the
// same prefix so the URLs are `/api/canvas/:canvasId/pools`.
router.use(require("./canvasPools"));

module.exports = router;
module.exports.resolveTeamLinkUpdate = resolveTeamLinkUpdate;
module.exports.loadLinkableTeamIds = loadLinkableTeamIds;
module.exports.isDraftImported = isDraftImported;
module.exports.countImportedSeries = countImportedSeries;
