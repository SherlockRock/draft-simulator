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
const draftPlacements = require("../services/draftPlacements");
const {
  CANVAS_DRAFT_ATTRIBUTES,
  CANVAS_DRAFT_DRAFT_INCLUDE,
  withPlayedAt,
  GROUP_INCLUDE,
  projectGroup,
  buildCommittedCanvasSnapshot,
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
const {
  CanvasItemDeleteError,
  destroyUnreferencedDrafts,
  removeDraftFromCanvas,
  removeDraftsFromCanvas,
  removeGroupFromCanvas,
  removeAnnotationFromCanvas,
  removePoolFromCanvas,
} = require("../services/canvasItemDeletes");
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
const { findGroupNotOnCanvas } = require("../services/canvasWriteGuards");
const presenceEjection = require("../services/presenceEjection");
const {
  respondCanvasMutationError,
} = require("../middleware/canvasMutationErrors");
const {
  draftHasSharedWithUser,
  generateUniqueCanvasGroupName,
} = require("../helpers.js");
const { Op } = require("sequelize");
const canvasVersion = require("../services/canvasVersion");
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

    const canvasDrafts = await withPlayedAt(
      await CanvasDraft.findAll({
        where: { canvas_id: canvas.id },
        attributes: CANVAS_DRAFT_ATTRIBUTES,
        include: [CANVAS_DRAFT_DRAFT_INCLUDE],
        raw: true,
        nest: true,
      }),
    );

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
      // Read with the Canvas row, before the content queries, so the content
      // is at least as new as this version (services/canvasVersion).
      version: canvas.version,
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

// The canvas's broadcast version alone, so an open tab can notice a missed
// trailing event (nothing newer arrives to reveal the gap) without paying for
// the whole canvas. Same access rule as GET /:canvasId.
router.get("/:canvasId/version", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: "Not authorized, no user found" });
    }
    const userCanvas = await UserCanvas.findOne({
      where: { canvas_id: req.params.canvasId, user_id: user.id },
      attributes: ["canvas_id"],
    });
    if (!userCanvas) {
      return res
        .status(403)
        .json({ error: "Not authorized to access this canvas" });
    }
    const version = await canvasVersion.readCanvasVersion(req.params.canvasId);
    if (version === null) {
      return res.status(404).json({ error: "Canvas not found" });
    }
    // Picks and pool champions keep their own revisions (not the canvas
    // version); their sums let the poll catch a dropped last event of those
    // streams too (services/canvasVersion readRowRevisions).
    const revisions = await canvasVersion.readRowRevisions(req.params.canvasId);
    res.json({ version, ...revisions });
  } catch (error) {
    console.error("Error loading canvas version:", error);
    res.status(500).json({ error: "Failed to load canvas version" });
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

/**
 * One Card as the canvas payload projects it (same attributes, same Draft
 * include, same `playedAt`), for the narrow `canvasDraftUpdated` delta. One
 * row instead of the whole canvas.
 */
async function projectCanvasDraft(canvasId, draftId, transaction) {
  const row = await CanvasDraft.findOne({
    where: { canvas_id: canvasId, draft_id: draftId },
    attributes: CANVAS_DRAFT_ATTRIBUTES,
    include: [CANVAS_DRAFT_DRAFT_INCLUDE],
    raw: true,
    nest: true,
    transaction,
  });
  if (!row) return null;
  const [projected] = await withPlayedAt([row]);
  return projected;
}

/** `{ [key]: source[key] }` for each listed key the source has. */
function pickKeys(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source && Object.prototype.hasOwnProperty.call(source, key)) {
      out[key] = source[key];
    }
  }
  return out;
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

    // A content edit (result, sides, first pick, card team names) records
    // its author; a pure move or regroup does not, so tidying the canvas never
    // reads as "changed" to whoever comes back to it.
    const contentEdited =
      Object.keys(draftUpdates).length > 0 ||
      canvasDraftUpdates.team1Name !== undefined ||
      canvasDraftUpdates.team2Name !== undefined;

    const canvasDraft = await CanvasDraft.findOne({
      where: {
        canvas_id: canvasId,
        draft_id: draftId,
      },
    });
    if (!canvasDraft) {
      return res
        .status(404)
        .json({ success: false, message: "Canvas draft not found" });
    }

    // Answer Q3 A: esclub owns these on an imported game. Looked up only when
    // the request carries one of them, so a card move costs no query.
    const touchesEsclubField = ESCLUB_OWNED_DRAFT_FIELDS.some(
      (key) => req.body[key] !== undefined,
    );
    if (touchesEsclubField && (await isDraftImported(draftId))) {
      return res.status(400).json({ error: "Set by esclub" });
    }

    // A delta, not a snapshot: this route writes one CanvasDraft row and one
    // Draft row, and the full canvas payload it used to broadcast was ~450 KB
    // per client on a 600-draft canvas. Only the fields this request wrote —
    // read back through the canvas projection inside the write transaction,
    // so they are exactly the state at `version` — plus, for a content edit,
    // the "changed since your last visit" stamp and `playedAt` (a live game's
    // finish moves with its result). Absolute values, so re-applying one is a
    // no-op; `version` (bumped last, services/canvasVersion) orders them.
    //
    // EVERY write here is versioned and broadcast, a bare position change
    // included: it is in the canvas payload, and a write with no version
    // advance is one no client's poll can ever notice. And the Draft row can
    // sit on several canvases (imports link it), so a Draft-field write is
    // versioned and broadcast on each of them, as the lane route does; the
    // other canvases hear only the Draft's fields, not this card's placement.
    //
    // The Draft row is locked FIRST, before its placements are read
    // (services/draftPlacements): otherwise an import placing this Draft on
    // another canvas between that read and the commit would snapshot the old
    // content there at a version this edit never bumps.
    const deltas = await Canvas.sequelize.transaction(async (transaction) => {
      const otherCanvasIds = contentEdited
        ? (
            await draftPlacements.lockDraftsAndFindCanvases(
              [draftId],
              transaction,
            )
          ).filter((id) => id !== canvasId)
        : [];
      if (Object.keys(canvasDraftUpdates).length > 0) {
        await canvasDraft.update(canvasDraftUpdates, { transaction });
      }
      if (contentEdited) {
        await Draft.update(
          { ...draftUpdates, ...contentEditStamp(req.user.id) },
          { where: { id: draftId }, transaction },
        );
      }
      const versions = await canvasVersion.bumpCanvasVersions(
        [canvasId, ...otherCanvasIds],
        transaction,
      );
      const projected = await projectCanvasDraft(canvasId, draftId, transaction);
      if (!projected) return [];
      const draftKeys = Object.keys(draftUpdates).filter(
        (key) => key !== "completedAt",
      );
      if (contentEdited) draftKeys.push("last_edited_at", "last_edited_by");
      if (draftUpdates.winner !== undefined) draftKeys.push("playedAt");
      const draft = pickKeys(projected.Draft, draftKeys);
      return [...versions].map(([roomId, version]) => ({
        version,
        canvasId: roomId,
        draftId,
        placement:
          roomId === canvasId
            ? pickKeys(projected, Object.keys(canvasDraftUpdates))
            : {},
        draft,
      }));
    });

    res.status(200).json({ success: true, message: "Draft updated" });
    for (const delta of deltas) {
      socketService.emitToRoom(delta.canvasId, "canvasDraftUpdated", delta);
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

// All cards are already locked and validated. Use their placement PKs (a
// draft can appear on multiple canvases). No later step reads these instances.
async function writeCardPositions(positions, lockedCards, transaction) {
  // Keep single moves and two-card swaps on the instance path.
  if (positions.length <= 2) {
    for (const p of positions) {
      const updates = { positionX: p.positionX, positionY: p.positionY };
      if (p.group_id !== undefined) updates.group_id = p.group_id;
      await lockedCards.get(p.draft_id).update(updates, { transaction });
    }
    return;
  }

  const ids = [];
  const xs = [];
  const ys = [];
  const groups = [];
  for (const p of positions) {
    const row = lockedCards.get(p.draft_id);
    const group = p.group_id === undefined ? row.group_id : p.group_id;
    // Match instance.update: unchanged cards retain their updatedAt.
    if (
      row.positionX === p.positionX &&
      row.positionY === p.positionY &&
      row.group_id === group
    ) {
      continue;
    }
    ids.push(row.id);
    xs.push(p.positionX);
    ys.push(p.positionY);
    groups.push(group);
  }
  if (!ids.length) return;

  await CanvasDraft.sequelize.query(
    `UPDATE "CanvasDrafts" AS card
        SET "positionX" = move.x, "positionY" = move.y,
            group_id = move.gid, "updatedAt" = statement_timestamp()
       FROM unnest($1::int[], $2::float8[], $3::float8[], $4::uuid[])
         AS move(id, x, y, gid)
      WHERE card.id = move.id`,
    { bind: [ids, xs, ys, groups], transaction },
  );
}

/**
 * The transactional half of PUT /:canvasId/draft-positions.
 *
 * Returns `{ status, error }` for a rejection the caller should send, or
 * `{ updatedGroup, groupMoves, version }` on success. It owns its own
 * transaction so the caller can retry the whole thing on a deadlock; the
 * canvas version is bumped as that transaction's last statement, so the whole
 * move — Groups, Cards, notes, pools — is ONE version.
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
    // Groups, Cards, annotations, then pools. Every target is a row this
    // transaction already holds FOR UPDATE. Reordering the writes
    // is safe precisely because every lock is already taken and every row's
    // presence was validated above, which is also what makes the old
    // `updated === 0` 404 branch dead rather than merely unreachable.
    for (const [groupId, updates] of groupWrites) {
      await lockedById.get(groupId).update(updates, { transaction: t });
    }

    await writeCardPositions(positions, lockedCardByDraftId, t);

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

    // LAST, after every row lock above (services/canvasVersion). It also
    // moves the canvas's updatedAt, which touchCanvasTimestamp used to do.
    const version = await canvasVersion.bumpCanvasVersion(canvasId, t);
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

    return { updatedGroup, groupMoves, version };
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

    res.status(200).json({ success: true, version: result.version });

    // ONE event for the whole committed move, under the one version its
    // transaction bumped: Groups, Cards, notes and pools, which the client
    // applies together (utils/canvasDeltas applyPositionsCommit). It used to
    // be separate unversioned groupMoved / draftPositionsUpdated / poolMoved
    // packets, so a snapshot read before this commit but emitted after it
    // could overwrite the move and the version poll never noticed. Several
    // packets under one version would not work either: the gate drops a
    // repeated version. groupMoved and poolMoved remain the LIVE drag relays.
    socketService.emitToRoom(canvasId, "draftPositionsUpdated", {
      version: result.version,
      canvasId,
      groups: result.groupMoves,
      positions,
      annotations,
      pools: pools.map((pool) => ({
        placementId: pool.id,
        positionX: pool.positionX,
        positionY: pool.positionY,
      })),
      group: result.updatedGroup ? result.updatedGroup.toJSON() : null,
    });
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
      return res
        .status(400)
        .json({ error: "Champion must be picked in this draft" });
    }
    const next = setLane(draft.lanes, draft.picks, champion, lane);
    const stamp = contentEditStamp(req.user.id);
    await draft.update(
      { lanes: next, lanesEdited: true, ...stamp },
      { transaction },
    );
    // The same Draft row can sit on several canvases (draft/series imports
    // link it); every room that shows it hears the change, each with its own
    // canvas version (bumped last, in id order; services/canvasVersion).
    const placements = await CanvasDraft.findAll({
      where: { draft_id: draftId },
      attributes: ["canvas_id"],
      raw: true,
      transaction,
    });
    const versions = await canvasVersion.bumpCanvasVersions(
      [canvasId, ...placements.map((row) => row.canvas_id)],
      transaction,
    );
    await transaction.commit();
    // A delta, not a snapshot per room: a lane edit changes this one Draft's
    // lanes and its content-edit stamp, nothing else (was ~450 KB per client
    // per room on a 600-draft canvas).
    res.status(200).json({ lanes: next });
    for (const [roomId, version] of versions) {
      socketService.emitToRoom(roomId, "canvasDraftUpdated", {
        version,
        canvasId: roomId,
        draftId,
        placement: {},
        draft: { lanes: next, ...stamp },
      });
    }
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

    // Ahead of the writes: only an explicitly requested container needs checking — the inherited one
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

    // Both rows and the version bump commit together (services/canvasVersion).
    const originalDraft = existingCanvasDraft.Draft;
    const COPY_OFFSET = 50;
    const {
      result: { newDraft, newCanvasDraft },
      version,
    } = await canvasVersion.commitWithCanvasVersion(canvasId, async (transaction) => {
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
    }, { transaction });

    // Create the canvas draft at the requested position (grid placement) or
    // offset from the original (default).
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
    }, { transaction });
    return { newDraft, newCanvasDraft };
    });

    // Read BEFORE the response (an exception after it would be
    // ERR_HTTP_HEADERS_SENT); a failure here is logged and only skips the
    // broadcast, since the copy is committed and versioned.
    const snapshot = await buildCommittedCanvasSnapshot(canvasId, version);

    res.status(201).json({
      success: true,
      canvasDraft: {
        ...newCanvasDraft.toJSON(),
        Draft: newDraft.toJSON(),
      },
    });

    if (snapshot) socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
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

    const { version } = await canvasVersion.commitWithCanvasVersion(
      canvasId,
      (transaction) => removeDraftFromCanvas({ canvasId, draftId }, transaction),
    );
    const snapshot = await buildCommittedCanvasSnapshot(canvasId, version);

    res
      .status(200)
      .json({ success: true, message: "Draft removed from canvas" });
    if (snapshot) socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (error instanceof CanvasItemDeleteError) {
      return res.status(error.status).json(error.body);
    }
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

    const { result: canvasDraft, version } =
      await canvasVersion.commitWithCanvasVersion(canvasId, (transaction) =>
        CanvasDraft.create(
          {
            canvas_id: canvasId,
            draft_id: draftId,
            positionX: positionX ?? 50,
            positionY: positionY ?? 50,
            is_locked: isLocked,
            source_type: sourceType,
            added_by: req.user.id,
          },
          { transaction },
        ),
      );

    const snapshot = await buildCommittedCanvasSnapshot(canvasId, version);

    res.status(201).json({
      success: true,
      canvasDraft: {
        ...canvasDraft.toJSON(),
        Draft: draft.toJSON(),
      },
    });

    if (snapshot) socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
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

    // Last statement before commit: the import and its version commit together.
    const version = await canvasVersion.bumpCanvasVersion(canvasId, t);
    await t.commit();

    const snapshot = await buildCommittedCanvasSnapshot(canvasId, version);

    res.status(201).json({
      success: true,
      group: {
        ...group.toJSON(),
        CanvasDrafts: createdCanvasDrafts,
      },
    });

    if (snapshot) socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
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

      // Last write before commit: the conversion and its version commit
      // together (services/canvasVersion).
      const version = await canvasVersion.bumpCanvasVersion(canvasId, t);

      // Hydrate the linked teams (with rosters) onto the response so the client
      // store gets Team1/Team2 immediately — the Scout button keys on them and
      // must not wait for the next full canvas GET. Read inside the transaction
      // and AFTER the bump, so it is exactly the state at `version` (the editor
      // applies it through its version gate); a failure here still rolls the
      // conversion back rather than stranding a converted group behind a 500.
      const groupWithTeams = await CanvasGroup.findOne({
        where: { id: groupId },
        include: GROUP_INCLUDE,
        transaction: t,
      });
      await t.commit();

      const snapshot = await buildCommittedCanvasSnapshot(canvasId, version);

      res.status(201).json({
        success: true,
        group: {
          ...projectGroup(groupWithTeams ?? group),
          CanvasDrafts: convertedCanvasDrafts.map((cd) => ({
            ...cd.toJSON(),
            Draft: cd.Draft.toJSON(),
          })),
        },
        version,
      });

      if (snapshot) {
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
    let version;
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
      version = await canvasVersion.bumpCanvasVersion(canvasId, t);
      await t.commit();
    } else {
      ({ result: group, version } = await canvasVersion.commitWithCanvasVersion(
        canvasId,
        (transaction) => CanvasGroup.create(attributes, { transaction }),
      ));
    }

    const snapshot = await buildCommittedCanvasSnapshot(canvasId, version);

    res.status(201).json({
      success: true,
      group: group.toJSON(),
    });

    if (snapshot) socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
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
  try {
    const { canvasId, groupId } = req.params;
    const keepDrafts = req.query.keepDrafts === "true";

    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });
    const { version } = await canvasVersion.commitWithCanvasVersion(
      canvasId,
      (transaction) =>
        removeGroupFromCanvas({ canvasId, groupId, keepDrafts }, transaction),
    );

    const snapshot = await buildCommittedCanvasSnapshot(canvasId, version);

    res.status(200).json({ success: true, message: "Group deleted" });

    if (snapshot) socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (error instanceof CanvasItemDeleteError) {
      return res.status(error.status).json(error.body);
    }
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

// Delete groups in client order, then cards, notes and pools. Report failures
// per item, with one snapshot and broadcast for the whole selection.
const BULK_DELETE_MAX_ITEMS = 500;
const BULK_DELETE_KINDS = ["groups", "drafts", "annotations", "pools"];

router.post("/:canvasId/bulk-delete", protect, async (req, res) => {
  try {
    const { canvasId } = req.params;
    const body = req.body ?? {};
    const lists = {};
    for (const kind of BULK_DELETE_KINDS) {
      const list = body[kind] ?? [];
      if (
        !Array.isArray(list) ||
        !list.every((id) => typeof id === "string" && id.length > 0)
      ) {
        return res
          .status(400)
          .json({ error: `${kind} must be an array of ids` });
      }
      lists[kind] = [...new Set(list)];
    }
    if (body.keepContents !== undefined && typeof body.keepContents !== "boolean") {
      return res.status(400).json({ error: "keepContents must be a boolean" });
    }
    const total = BULK_DELETE_KINDS.reduce((n, k) => n + lists[k].length, 0);
    if (total > BULK_DELETE_MAX_ITEMS) {
      return res
        .status(400)
        .json({ error: `At most ${BULK_DELETE_MAX_ITEMS} items per request` });
    }

    // The same check every single-item delete route makes.
    await assertCanvasAccess({ userId: req.user.id, canvasId, level: "edit" });

    const keepDrafts = body.keepContents === true;
    const failed = [];
    // Each item commits in its own transaction (a failure is per item), and
    // each one bumps the canvas version as its last statement, so no removal
    // commits without a version advance. The one snapshot carries the newest.
    let version = null;
    const noteVersion = (next) => {
      if (next !== null && next !== undefined && (version === null || next > version)) {
        version = next;
      }
    };
    async function attempt(kind, id, run) {
      try {
        const committed = await canvasVersion.commitWithCanvasVersion(
          canvasId,
          run,
        );
        noteVersion(committed.version);
      } catch (error) {
        if (!(error instanceof CanvasItemDeleteError)) {
          console.error(`Bulk delete: failed to remove ${kind}:`, error);
        }
        failed.push({
          kind,
          id,
          status: error instanceof CanvasItemDeleteError ? error.status : 500,
        });
      }
    }

    for (const groupId of lists.groups) {
      await attempt("group", groupId, (transaction) =>
        removeGroupFromCanvas({ canvasId, groupId, keepDrafts }, transaction),
      );
    }
    if (lists.drafts.length > 1) {
      const batch = await removeDraftsFromCanvas(canvasId, lists.drafts);
      failed.push(...batch.failed);
      noteVersion(batch.version);
    } else if (lists.drafts.length) {
      const [draftId] = lists.drafts;
      await attempt("draft", draftId, (transaction) =>
        removeDraftFromCanvas({ canvasId, draftId }, transaction),
      );
    }
    for (const annotationId of lists.annotations) {
      await attempt("annotation", annotationId, (transaction) =>
        removeAnnotationFromCanvas({ canvasId, annotationId }, transaction),
      );
    }
    for (const placementId of lists.pools) {
      await attempt("pool", placementId, (transaction) =>
        removePoolFromCanvas({ canvasId, placementId }, transaction),
      );
    }

    const deleted = total - failed.length;
    const snapshot =
      deleted > 0 ? await buildCommittedCanvasSnapshot(canvasId, version) : null;

    res.status(200).json({ success: failed.length === 0, deleted, failed });

    if (snapshot) socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
  } catch (error) {
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error("Failed to bulk delete:", error);
    res.status(500).json({ error: "Failed to delete items" });
  }
});

// The columns `groupResized` carries; see isDimensionOnlyResize below.
const RESIZE_FAST_PATH_FIELDS = new Set(["width", "height", "positionX"]);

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
    const hasTeamLinks =
      hasKey(req.body, "team1_id") || hasKey(req.body, "team2_id");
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
    if (typeof height === "number" || height === null)
      updates.height = height;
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
        const nextType =
          seriesMetadata.seriesType || seriesMetadata.draftMode;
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
            ...getSeriesMetadata({
              ...versusDraft.toJSON(),
              ...seriesUpdates,
            }),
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
    // Every branch below broadcasts, under this version, bumped last in the
    // write transaction (services/canvasVersion; it also moves updatedAt). A
    // series length change labels its snapshot with it too, so its game Cards
    // never commit without a version advance.
    const version = await canvasVersion.bumpCanvasVersion(canvasId, t);

    // The response row is read AFTER the bump and BEFORE the commit, so it is
    // exactly the state at `version`: the editor applies it through its
    // version gate, and a row read after the commit could carry a later
    // commit's position under this older label. (Reading after the commit
    // could also find the row deleted, and answer 500 for a durable save.)
    const groupWithTeams = await CanvasGroup.findOne({
      where: { id: groupId },
      include: GROUP_INCLUDE,
      transaction: t,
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
        transaction: t,
      });
      responseGroup = {
        ...responseGroup,
        CanvasDrafts: groupCanvasDrafts.map((cd) => ({
          ...cd.toJSON(),
          Draft: cd.Draft.toJSON(),
        })),
      };
    }
    await t.commit();
    // Which socket event this update gets depends only on `updates` and
    // `lengthChanged`, both decided before the response. Only a series length
    // change needs a snapshot (it creates/destroys Cards server-side); the
    // dimension guard below is on BOTH width and height being numbers, so the
    // hot resize-drag path (`groupResized`) never pays for one.
    //
    // The dimension guard is on BOTH being numbers: the route accepts one
    // dimension or an explicit `null`, while `GroupResizedSchema` requires both
    // numeric — so `{positionX, width: null}` would emit an event every client
    // silently drops.
    //
    // An ALLOWLIST, not "no metadata": `groupResized` carries width, height
    // and positionX only, so any other written field (name, positionY, a team
    // link) would be committed and never broadcast if it rode this path.
    const isDimensionOnlyResize =
      Object.keys(updates).every((key) => RESIZE_FAST_PATH_FIELDS.has(key)) &&
      typeof updates.width === "number" &&
      typeof updates.height === "number";

    // Read the broadcast snapshot BEFORE sending the response: a DB failure
    // here must produce a clean 500, not throw ERR_HTTP_HEADERS_SENT out of
    // an already-sent response (Express 4 does not catch that, and the
    // process has no unhandledRejection handler — it would crash the
    // backend).
    const snapshot = lengthChanged
      ? await buildCommittedCanvasSnapshot(canvasId, version)
      : null;

    res.status(200).json({ success: true, group: responseGroup, version });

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
    // Three branches, in this order:
    //
    //  - A series length change takes the full snapshot: it created or
    //    destroyed game Cards, which no single-row delta can describe.
    //  - A dimension-only resize emits `groupResized`, whose handler rebases
    //    child CARDS by the left-edge delta and correctly leaves child Groups
    //    alone (they are absolute at every depth, ADR-0006).
    //  - Anything else (name, metadata — including the manual size floor a
    //    resize persists since 5a-0 — team links, partial dimensions) changed
    //    this one Group row, so `canvasGroupUpdated` carries the written
    //    columns (with Team1/Team2 on a link change) instead of the whole
    //    canvas.
    if (lengthChanged) {
      if (snapshot) socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
    } else if (isDimensionOnlyResize) {
      socketService.emitToRoom(canvasId, "groupResized", {
        version,
        canvasId,
        groupId,
        width: group.width,
        height: group.height,
        ...(updates.positionX !== undefined
          ? { positionX: group.positionX }
          : {}),
      });
    } else {
      // Only the fields this request wrote (plus the Team rows when a link
      // changed), so a concurrent move/resize of the same Group committed
      // through another route is not clobbered by a stale position.
      const changed = {
        id: responseGroup.id,
        ...pickKeys(responseGroup, Object.keys(updates)),
      };
      if (hasKey(updates, "team1_id"))
        changed.Team1 = responseGroup.Team1 ?? null;
      if (hasKey(updates, "team2_id"))
        changed.Team2 = responseGroup.Team2 ?? null;
      socketService.emitToRoom(canvasId, "canvasGroupUpdated", {
        version,
        canvasId,
        group: changed,
      });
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

    // The row write and its version bump commit together
    // (services/canvasVersion). The row is read FOR UPDATE: the save below
    // writes only the columns this request changed, so an unlocked read let a
    // concurrent description/icon edit commit in between and this request
    // then broadcast (and answered with) the stale value it had read. Locked,
    // every value it holds is the committed one plus its own write. The
    // Canvas row is the only row this takes, so locking it first cannot close
    // a deadlock cycle.
    const written = await Canvas.sequelize.transaction(async (transaction) => {
      const canvas = await Canvas.findByPk(canvasId, {
        transaction,
        lock: true,
      });
      if (!canvas) return null;
      canvas.name = name;
      if (description !== undefined) {
        canvas.description = description;
      }
      if (icon !== undefined) {
        canvas.icon = icon;
      }
      await canvas.save({ transaction });
      const version = await canvasVersion.bumpCanvasVersion(
        canvasId,
        transaction,
      );
      // The row was read before the bump; label it with the version it is.
      return { canvasJSON: { ...canvas.toJSON(), version }, version };
    });

    if (!written) {
      return res.status(404).json({ error: "Canvas not found" });
    }
    const { canvasJSON, version } = written;

    // `version` on the response too: the editor applies its own response
    // through the same version gate as the broadcast, so a response that
    // arrives after a newer edit's delta cannot regress it.
    res.status(200).json({
      success: true,
      message: "Canvas name updated",
      version,
      canvas: canvasJSON,
    });

    // Only the canvas row changed: a delta, not the whole canvas snapshot.
    socketService.emitToRoom(canvasId, "canvasMetaUpdated", {
      version,
      canvasId,
      name: canvasJSON.name,
      description: canvasJSON.description ?? null,
      icon: canvasJSON.icon ?? null,
    });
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

    // Locked for the same reason as the rename: the response's row must be
    // the committed one at `version`, not a copy read before another edit.
    const written = await Canvas.sequelize.transaction(async (transaction) => {
      const canvas = await Canvas.findByPk(canvasId, {
        transaction,
        lock: true,
      });
      if (!canvas) return null;
      canvas.cardLayout = cardLayout;
      await canvas.save({ transaction });
      const version = await canvasVersion.bumpCanvasVersion(
        canvasId,
        transaction,
      );
      return { canvasJSON: { ...canvas.toJSON(), version }, version };
    });

    if (!written) {
      return res.status(404).json({ error: "Canvas not found" });
    }
    const { canvasJSON, version } = written;

    res.status(200).json({
      success: true,
      message: "Canvas card layout updated",
      version,
      canvas: canvasJSON,
    });

    socketService.emitToRoom(canvasId, "canvasMetaUpdated", {
      version,
      canvasId,
      cardLayout: canvasJSON.cardLayout,
    });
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

// Connection and vertex writes: each commits together with its canvas version
// (services/canvasVersion) and broadcasts under it. The connection list the
// events carry is read INSIDE the transaction, after the bump, so it is
// exactly the state at that version, and a failed read rolls the write back
// into a clean 500 (no committed change goes unbroadcast).
const readConnectionsInTransaction = (canvasId) => (transaction) =>
  CanvasConnection.findAll({
    where: { canvas_id: canvasId },
    raw: true,
    transaction,
  });

/** Thrown inside a connection transaction when the locked row is gone. */
class ConnectionGoneError extends Error {}
/** Thrown inside a connection transaction when the named vertex is gone. */
class VertexGoneError extends Error {}

/**
 * Read-modify-write of one connection's JSON columns under its row lock, so
 * two concurrent edits of the same connection (two vertex drags, a vertex and
 * an endpoint) cannot lose one another's change. `edit(row)` mutates the
 * locked row and may return a value; it runs inside the transaction.
 */
async function editConnectionLocked(canvasId, connectionId, edit) {
  return canvasVersion.commitWithCanvasVersion(
    canvasId,
    async (transaction) => {
      const row = await CanvasConnection.findOne({
        where: { id: connectionId, canvas_id: canvasId },
        lock: true,
        transaction,
      });
      if (!row) throw new ConnectionGoneError();
      const value = await edit(row);
      await row.save({ transaction });
      return { row, value };
    },
    readConnectionsInTransaction(canvasId),
  );
}

/** Append `endpoint` to `row[key]` unless an equal endpoint is there. */
function appendEndpoint(row, key, endpoint) {
  const exists = (row[key] || []).some((existing) =>
    endpoint.type === "group"
      ? existing.type === "group" && existing.group_id === endpoint.group_id
      : endpoint.type === "annotation"
        ? existing.type === "annotation" &&
          existing.annotation_id === endpoint.annotation_id
        : existing.draft_id === endpoint.draft_id,
  );
  if (exists) return;
  row[key] = [...(row[key] || []), endpoint];
  row.changed(key, true);
}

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

    // Read before responding (inside the transaction, see above): a failure
    // after res.json would reach the catch's res.status(500) on a sent
    // response and throw ERR_HTTP_HEADERS_SENT out of the handler.
    const {
      result: connection,
      version,
      read: connections,
    } = await canvasVersion.commitWithCanvasVersion(
      canvasId,
      (transaction) =>
        CanvasConnection.create(
          {
            canvas_id: canvasId,
            source_draft_ids: sourceDraftIdsFormatted,
            target_draft_ids: targetDraftIdsFormatted,
            vertices: vertices || [],
            style: style || "solid",
          },
          { transaction },
        ),
      readConnectionsInTransaction(canvasId),
    );

    res.status(201).json({
      success: true,
      connection: connection.toJSON(),
    });

    socketService.emitToRoom(canvasId, "connectionCreated", {
      version,
      canvasId,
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

      let newSource = null;
      let newTarget = null;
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

        newSource = formatEndpoint(addSource);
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

        newTarget = formatEndpoint(addTarget);
      }

      // Applied to the LOCKED row, so a concurrent edit of this connection
      // is never overwritten by the copy validated above.
      let updated;
      try {
        const committed = await editConnectionLocked(
          canvasId,
          connectionId,
          (row) => {
            if (newSource) appendEndpoint(row, "source_draft_ids", newSource);
            if (newTarget) appendEndpoint(row, "target_draft_ids", newTarget);
          },
        );
        updated = {
          connection: committed.result.row,
          version: committed.version,
          connections: committed.read,
        };
      } catch (error) {
        if (error instanceof ConnectionGoneError) {
          return res.status(404).json({ error: "Connection not found" });
        }
        throw error;
      }

      res.status(200).json({
        success: true,
        connection: updated.connection.toJSON(),
      });

      socketService.emitToRoom(canvasId, "connectionUpdated", {
        version: updated.version,
        canvasId,
        connection: updated.connection.toJSON(),
        allConnections: updated.connections,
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

      let deleted;
      try {
        deleted = await canvasVersion.commitWithCanvasVersion(
          canvasId,
          async (transaction) => {
            const affectedRows = await CanvasConnection.destroy({
              where: {
                id: connectionId,
                canvas_id: canvasId,
              },
              transaction,
            });
            // Nothing deleted: roll back, so no version is spent on it.
            if (!(affectedRows > 0)) throw new ConnectionGoneError();
          },
          readConnectionsInTransaction(canvasId),
        );
      } catch (error) {
        if (!(error instanceof ConnectionGoneError)) throw error;
      }

      if (deleted) {
        res.status(200).json({
          success: true,
          message: "Connection deleted",
        });

        socketService.emitToRoom(canvasId, "connectionDeleted", {
          version: deleted.version,
          canvasId,
          connectionId,
          allConnections: deleted.read,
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

      // Generate unique ID for the new vertex
      const newVertex = {
        id: require("crypto").randomUUID(),
        x,
        y,
      };

      let committed;
      try {
        committed = await editConnectionLocked(canvasId, connectionId, (row) => {
          // Insert vertex at specified index or append to end
          const vertices = [...(row.vertices || [])];
          if (typeof insertAfterIndex === "number" && insertAfterIndex >= 0) {
            vertices.splice(insertAfterIndex + 1, 0, newVertex);
          } else {
            vertices.push(newVertex);
          }
          row.vertices = vertices;
          row.changed("vertices", true);
        });
      } catch (error) {
        if (error instanceof ConnectionGoneError) {
          return res.status(404).json({ error: "Connection not found" });
        }
        throw error;
      }
      const connection = committed.result.row;

      res.status(201).json({
        success: true,
        vertex: newVertex,
        connection: connection.toJSON(),
      });

      socketService.emitToRoom(canvasId, "vertexCreated", {
        version: committed.version,
        canvasId,
        connectionId: connection.id,
        vertex: newVertex,
        allConnections: committed.read,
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

      let committed;
      try {
        committed = await editConnectionLocked(canvasId, connectionId, (row) => {
          const vertices = row.vertices || [];
          const vertexIndex = vertices.findIndex((v) => v.id === vertexId);
          // Nothing to write: roll back, so no version is spent on it.
          if (vertexIndex === -1) throw new VertexGoneError();
          vertices[vertexIndex].x = x;
          vertices[vertexIndex].y = y;
          row.vertices = vertices;
          row.changed("vertices", true);
          return vertices[vertexIndex];
        });
      } catch (error) {
        if (error instanceof ConnectionGoneError) {
          return res.status(404).json({ error: "Connection not found" });
        }
        if (error instanceof VertexGoneError) {
          return res.status(404).json({ error: "Vertex not found" });
        }
        throw error;
      }
      const vertex = committed.result.value;

      res.status(200).json({
        success: true,
        vertex,
      });

      socketService.emitToRoom(canvasId, "vertexUpdated", {
        version: committed.version,
        canvasId,
        connectionId,
        vertexId: vertex.id,
        x: vertex.x,
        y: vertex.y,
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

      let committed;
      try {
        committed = await editConnectionLocked(canvasId, connectionId, (row) => {
          const vertices = row.vertices || [];
          const filteredVertices = vertices.filter((v) => v.id !== vertexId);
          if (filteredVertices.length === vertices.length) {
            throw new VertexGoneError();
          }
          row.vertices = filteredVertices;
          row.changed("vertices", true);
        });
      } catch (error) {
        if (error instanceof ConnectionGoneError) {
          return res.status(404).json({ error: "Connection not found" });
        }
        if (error instanceof VertexGoneError) {
          return res.status(404).json({ error: "Vertex not found" });
        }
        throw error;
      }
      const connection = committed.result.row;

      res.status(200).json({
        success: true,
        message: "Vertex deleted",
        connection: connection.toJSON(),
      });

      socketService.emitToRoom(canvasId, "vertexDeleted", {
        version: committed.version,
        canvasId,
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
