const express = require("express");
const { randomUUID } = require("node:crypto");
const { sanitizeLanes } = require("@draft-sim/shared-types");
const router = express.Router();
const championData = require("../../frontend/src/data/champions.json");
const User = require("../models/User");
const { protect } = require("../middleware/auth");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasGroup,
  CanvasConnection,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../models/Canvas");
const Pool = require("../models/Pool");
const Draft = require("../models/Draft");
const { buildCanvasSnapshot } = require("./canvasProjections");
const VersusDraft = require("../models/VersusDraft");
const VersusParticipant = require("../models/VersusParticipant");
const UserToken = require("../models/UserToken");
const sequelize = require("../config/database");
const socketService = require("../middleware/socketService");
const { assertCanvasAccess } = require("../services/canvasMutations");
const {
  destroyPoolsForCanvas,
  destroyPoolsForSavedEntries,
} = require("../services/poolCleanup");
const {
  respondCanvasMutationError,
} = require("../middleware/canvasMutationErrors");
const {
  generateUniqueCanvasDraftName,
  uniqueDraftNameInSet,
  generateUniqueCanvasGroupName,
} = require("../helpers");
const { planCanvasGroupImport } = require("../services/canvasGroupImport");
const { seriesCardOrigin } = require("../utils/seriesCardLayout");
const { touchCanvasTimestamp } = require("../services/canvasWriteGuards");
const { withoutPlaceholderTeamNames } = require("../utils/teamPlaceholders");

const VALID_CHAMPION_IDS = new Set(
  championData.champions.map((champion) => champion.id),
);
let importUserDataRequestSchemaPromise;
let canvasJsonImportRequestSchemaPromise;

async function getImportUserDataRequestSchema() {
  importUserDataRequestSchemaPromise ??= import("@draft-sim/shared-types").then(
    (module) => module.ImportUserDataRequestSchema,
  );
  return importUserDataRequestSchemaPromise;
}

async function getCanvasJsonImportRequestSchema() {
  canvasJsonImportRequestSchemaPromise ??=
    import("@draft-sim/shared-types").then(
      (module) => module.CanvasJsonImportRequestSchema,
    );
  return canvasJsonImportRequestSchemaPromise;
}

function validateDraftPicks(picks, draftLabel) {
  for (const championId of picks) {
    if (championId === "") {
      continue;
    }

    if (!VALID_CHAMPION_IDS.has(championId)) {
      return {
        success: false,
        error: `Invalid champion ID "${championId}" in ${draftLabel}`,
      };
    }
  }

  return { success: true };
}

function validateChampionIds(ids, label) {
  for (const championId of ids || []) {
    if (championId === "") {
      continue;
    }

    if (!VALID_CHAMPION_IDS.has(championId)) {
      return {
        success: false,
        error: `Invalid champion ID "${championId}" in ${label}`,
      };
    }
  }

  return { success: true };
}

async function validateImportPayload(body) {
  const ImportUserDataRequestSchema = await getImportUserDataRequestSchema();
  const parsed = ImportUserDataRequestSchema.safeParse(body);

  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues[0]?.message || "Invalid import payload",
    };
  }

  for (const canvas of parsed.data.exportData.canvases) {
    for (const draft of canvas.drafts) {
      const picksValidation = validateDraftPicks(
        draft.picks,
        `canvas draft "${draft.name}"`,
      );

      if (!picksValidation.success) {
        return picksValidation;
      }
    }
  }

  for (const series of parsed.data.exportData.versusSeries) {
    for (const draft of series.drafts) {
      const picksValidation = validateDraftPicks(
        draft.picks,
        `versus draft "${draft.name}"`,
      );

      if (!picksValidation.success) {
        return picksValidation;
      }
    }
  }

  return { success: true, data: parsed.data };
}

async function validateCanvasJsonImportPayload(body) {
  const CanvasJsonImportRequestSchema =
    await getCanvasJsonImportRequestSchema();
  const parsed = CanvasJsonImportRequestSchema.safeParse(body);

  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues[0]?.message || "Invalid import payload",
    };
  }

  for (const draft of parsed.data.data.drafts) {
    const picksValidation = validateDraftPicks(
      draft.picks,
      `draft "${draft.name}"`,
    );

    if (!picksValidation.success) {
      return picksValidation;
    }
  }

  for (const series of parsed.data.data.versusSeries) {
    const disabledValidation = validateChampionIds(
      series.disabledChampions || [],
      `disabledChampions for series "${series.name || `${series.blueTeamName || "Team 1"} vs ${series.redTeamName || "Team 2"}`}"`,
    );

    if (!disabledValidation.success) {
      return disabledValidation;
    }

    const seenGameNumbers = new Set();
    for (let i = 0; i < series.drafts.length; i += 1) {
      const draft = series.drafts[i];
      const picksValidation = validateDraftPicks(
        draft.picks,
        `versus draft "${draft.name || `Game ${i + 1}`}"`,
      );

      if (!picksValidation.success) {
        return picksValidation;
      }

      const gameNumber = draft.gameNumber ?? i + 1;
      if (gameNumber > series.seriesLength) {
        return {
          success: false,
          error: `Game ${gameNumber} exceeds seriesLength ${series.seriesLength} in "${series.name || `${series.blueTeamName || "Team 1"} vs ${series.redTeamName || "Team 2"}`}"`,
        };
      }

      if (seenGameNumbers.has(gameNumber)) {
        return {
          success: false,
          error: `Duplicate gameNumber ${gameNumber} in "${series.name || `${series.blueTeamName || "Team 1"} vs ${series.redTeamName || "Team 2"}`}"`,
        };
      }
      seenGameNumbers.add(gameNumber);
    }
  }

  return { success: true, data: parsed.data };
}

async function findCanvasDraftByName(canvasId, name, transaction) {
  return CanvasDraft.findOne({
    where: { canvas_id: canvasId },
    include: [
      {
        model: Draft,
        where: { name, type: "canvas" },
        required: true,
      },
    ],
    transaction,
  });
}

async function findOwnedCanvasByName(userId, name, transaction) {
  const userCanvas = await UserCanvas.findOne({
    where: { user_id: userId, permissions: "admin" },
    include: [
      {
        model: Canvas,
        where: { name },
        required: true,
      },
    ],
    transaction,
  });

  return userCanvas?.Canvas ?? null;
}

async function createOwnedCanvas(userId, canvasData, transaction) {
  const canvas = await Canvas.create(
    {
      name: canvasData.name || "Imported Canvas",
      description: canvasData.description || "",
      icon: canvasData.icon || "",
    },
    { transaction },
  );

  await UserCanvas.create(
    {
      user_id: userId,
      canvas_id: canvas.id,
      permissions: "admin",
    },
    { transaction },
  );

  return canvas;
}

async function clearCanvasContents(canvasId, transaction) {
  const canvasDrafts = await CanvasDraft.findAll({
    where: { canvas_id: canvasId },
    attributes: ["draft_id"],
    transaction,
  });
  const draftIds = canvasDrafts.map((canvasDraft) => canvasDraft.draft_id);

  await CanvasConnection.destroy({
    where: { canvas_id: canvasId },
    transaction,
  });
  await CanvasDraft.destroy({
    where: { canvas_id: canvasId },
    transaction,
  });
  if (draftIds.length > 0) {
    await Draft.destroy({
      where: { id: draftIds },
      transaction,
    });
  }
  // Annotations are Group children too. Remove them before their containers so
  // the replace operation is children-first regardless of FK fallback policy.
  await CanvasAnnotation.destroy({
    where: { canvas_id: canvasId },
    transaction,
  });
  // Pool row is the unit of deletion (design §1.4) — claimed pools must be
  // destroyed before their parent, same children-first rule.
  await destroyPoolsForCanvas(canvasId, transaction);
  await CanvasGroup.destroy({
    where: { canvas_id: canvasId },
    transaction,
  });
}

// A JSON import never matches a series imported from esclub (S3): it is named
// "<team1> vs <team2>" and owned by its sender, and an "overwrite" would
// rewrite esclub's data in place and destroy its games. Such a name gets a new
// manual series instead.
const NOT_IMPORTED_FROM_LEAGUE = { league_series_id: null };

async function findOwnedVersusSeriesByName(userId, name, transaction) {
  return VersusDraft.findOne({
    where: { owner_id: userId, name, ...NOT_IMPORTED_FROM_LEAGUE },
    include: [{ model: Draft, as: "Drafts" }],
    transaction,
  });
}

function getImportedSeriesName(series) {
  return (
    series.name ||
    `${series.blueTeamName || "Team 1"} vs ${series.redTeamName || "Team 2"}`
  );
}

async function broadcastCanvasUpdate(canvasId) {
  const payload = await buildCanvasSnapshot(canvasId);
  if (!payload.canvas) return;
  socketService.emitToRoom(canvasId, "canvasUpdate", payload);
}

router.get("/", async (req, res) => {
  const token = req.cookies.paseto;
  if (!token) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const user = await User.findByPk(req.params.id);
    res.json(user);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server Error" });
  }
});

router.patch("/me", protect, async (req, res) => {
  try {
    const { displayName } = req.body;

    if (displayName !== null) {
      if (typeof displayName !== "string") {
        return res
          .status(400)
          .json({ error: "Display name must be a string or null" });
      }

      const trimmed = displayName.trim();

      if (trimmed.length < 3 || trimmed.length > 16) {
        return res
          .status(400)
          .json({ error: "Display name must be 3-16 characters" });
      }

      if (!/^[a-zA-Z0-9 _]{3,16}$/.test(trimmed)) {
        return res
          .status(400)
          .json({
            error:
              "Display name can only contain letters, numbers, spaces, and underscores",
          });
      }

      req.user.display_name = trimmed;
    } else {
      req.user.display_name = null;
    }

    await req.user.save();

    res.json({
      user: {
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        picture: req.user.picture,
        display_name: req.user.display_name,
        keyboard_controls: req.user.keyboard_controls,
      },
    });
  } catch (error) {
    console.error("Failed to update display name:", error);
    res.status(500).json({ error: "Failed to update display name" });
  }
});

router.get("/me/export", protect, async (req, res) => {
  try {
    const userId = req.user.id;

    // Get user basic info
    const user = {
      name: req.user.name,
      email: req.user.email,
      picture: req.user.picture,
      display_name: req.user.display_name,
      createdAt: req.user.createdAt,
    };

    // Get canvases where user has admin permissions (owner)
    const userCanvases = await UserCanvas.findAll({
      where: { user_id: userId, permissions: "admin" },
      include: [
        {
          model: Canvas,
          include: [
            { model: CanvasDraft, include: [{ model: Draft }] },
            { model: CanvasGroup },
            { model: CanvasAnnotation },
            { model: CanvasPoolPlacement, include: [{ model: Pool }] },
          ],
        },
      ],
    });

    const canvases = userCanvases.map((uc) => ({
      id: uc.Canvas.id,
      name: uc.Canvas.name,
      description: uc.Canvas.description,
      icon: uc.Canvas.icon,
      createdAt: uc.Canvas.createdAt,
      drafts: uc.Canvas.CanvasDrafts.map((cd) => ({
        id: cd.Draft.id,
        name: cd.Draft.name,
        picks: cd.Draft.picks,
        lanes: cd.Draft.lanes ?? null,
        positionX: cd.positionX,
        positionY: cd.positionY,
        // Card membership. A Card's stored position is relative to whatever
        // this names (ADR-0006), so the two travel together or neither means
        // anything on the way back in.
        group_id: cd.group_id ?? null,
      })),
      groups: uc.Canvas.CanvasGroups.map((g) => ({
        id: g.id,
        name: g.name,
        type: g.type,
        positionX: g.positionX,
        positionY: g.positionY,
        // Nesting, size and layout. Group coordinates are absolute at every
        // depth (ADR-0006), so `parent_group_id` is the whole of the tree —
        // there is nothing to rebase.
        parent_group_id: g.parent_group_id ?? null,
        width: g.width ?? null,
        height: g.height ?? null,
        metadata: g.metadata ?? {},
      })),
      annotations: uc.Canvas.CanvasAnnotations.map((annotation) => ({
        // The exported id is provenance for D15 dedupe. Import matches it via
        // source_id and never reuses it as the destination primary key.
        id: annotation.id,
        positionX: annotation.positionX,
        positionY: annotation.positionY,
        width: annotation.width,
        height: annotation.height,
        text: annotation.text,
        color: annotation.color,
        fontSize: annotation.fontSize,
        manualWidth: annotation.manualWidth ?? null,
        manualHeight: annotation.manualHeight ?? null,
        // Membership travels with the container-relative position.
        group_id: annotation.group_id ?? null,
      })),
      pools: uc.Canvas.CanvasPoolPlacements.map((placement) => ({
        // The exported id is the PLACEMENT id — the canvas-scoped identity
        // that source_id dedupes on. The Pool row's own id never leaves the
        // server (Task 13).
        id: placement.id,
        name: placement.Pool.name,
        champions: placement.Pool.champions,
        positionX: placement.positionX,
        positionY: placement.positionY,
      })),
    }));

    // Get versus series owned by user
    const versusSeries = await VersusDraft.findAll({
      where: { owner_id: userId },
      include: [{ model: Draft, as: "Drafts" }, { model: VersusParticipant }],
    });

    const series = versusSeries.map((vs) => ({
      id: vs.id,
      name: vs.name,
      seriesLength: vs.length,
      draftType: vs.type,
      blueTeamName: vs.blueTeamName,
      redTeamName: vs.redTeamName,
      status: vs.status,
      createdAt: vs.createdAt,
      drafts: vs.Drafts.map((d) => ({
        id: d.id,
        name: d.name,
        picks: d.picks,
        lanes: d.lanes ?? null,
        gameNumber: (d.seriesIndex ?? 0) + 1,
        winner: d.winner,
      })),
    }));

    res.json({
      exportedAt: new Date().toISOString(),
      user,
      canvases,
      versusSeries: series,
    });
  } catch (error) {
    console.error("Export error:", error);
    res.status(500).json({ error: "Failed to export data" });
  }
});

router.post("/me/import", protect, async (req, res) => {
  let transaction;

  try {
    const parsed = await validateImportPayload(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        error: "Invalid import payload",
        details: parsed.error,
      });
    }

    const {
      exportData,
      options: {
        canvasIds,
        versusSeriesIds,
        dedupeStrategy,
        canvasImportMode,
        targetCanvasId,
      },
    } = parsed.data;

    if (canvasIds.length === 0 && versusSeriesIds.length === 0) {
      return res
        .status(400)
        .json({ error: "Select at least one canvas or series to import" });
    }

    if (
      canvasImportMode === "target_canvas" &&
      canvasIds.length > 0 &&
      !targetCanvasId
    ) {
      return res
        .status(400)
        .json({
          error: "targetCanvasId is required for target canvas imports",
        });
    }

    let targetCanvas = null;

    if (targetCanvasId) {
      await assertCanvasAccess({
        userId: req.user.id,
        canvasId: targetCanvasId,
        level: "edit",
      });
    }

    transaction = await sequelize.transaction();

    if (targetCanvasId) {
      targetCanvas = await Canvas.findByPk(targetCanvasId, { transaction });
    }

    const selectedCanvases = exportData.canvases.filter((canvas) =>
      canvasIds.includes(canvas.id),
    );
    const selectedSeries = exportData.versusSeries.filter((series) =>
      versusSeriesIds.includes(series.id),
    );

    const summary = {
      canvasesCreated: 0,
      canvasesUpdated: 0,
      draftsCreated: 0,
      draftsUpdated: 0,
      draftsSkipped: 0,
      annotationsCreated: 0,
      annotationsUpdated: 0,
      annotationsSkipped: 0,
      poolsCreated: 0,
      poolsUpdated: 0,
      poolsSkipped: 0,
      seriesCreated: 0,
      seriesUpdated: 0,
      seriesSkipped: 0,
    };
    const warnings = [];

    for (const importedCanvas of selectedCanvases) {
      let destinationCanvas = targetCanvas;

      if (canvasImportMode === "new_canvases") {
        const existingCanvas = await findOwnedCanvasByName(
          req.user.id,
          importedCanvas.name,
          transaction,
        );

        if (!existingCanvas) {
          destinationCanvas = await createOwnedCanvas(
            req.user.id,
            importedCanvas,
            transaction,
          );
          summary.canvasesCreated += 1;
        } else if (dedupeStrategy === "skip") {
          summary.draftsSkipped += importedCanvas.drafts.length;
          continue;
        } else if (dedupeStrategy === "rename") {
          let candidateName = importedCanvas.name || "Imported Canvas";
          let counter = 1;

          while (
            await findOwnedCanvasByName(req.user.id, candidateName, transaction)
          ) {
            candidateName = `${importedCanvas.name} ${counter}`;
            counter += 1;
          }

          destinationCanvas = await createOwnedCanvas(
            req.user.id,
            { ...importedCanvas, name: candidateName },
            transaction,
          );
          summary.canvasesCreated += 1;
        } else {
          destinationCanvas = existingCanvas;
          await destinationCanvas.update(
            {
              description: importedCanvas.description || "",
              icon: importedCanvas.icon || "",
            },
            { transaction },
          );
          await clearCanvasContents(destinationCanvas.id, transaction);
          summary.canvasesUpdated += 1;
        }
      }

      // Containers before Cards: a Card's `group_id` needs the row to exist.
      // The tree is rebuilt in TWO PASSES rather than by creating parents
      // first — nothing here needs an ordering guarantee, and the second pass
      // is one update per nested Group against an id map that is complete by
      // then. `planCanvasGroupImport` decides what is rebuilt and why.
      const groupPlan = planCanvasGroupImport(importedCanvas);
      warnings.push(...groupPlan.warnings);

      const groupIdMap = new Map();
      // Groups the import OWNS: created here, or matched and overwritten. A
      // `skip`-matched Group is reused as a placement target but never written
      // to, so the second pass must not reparent it either.
      const writableGroupIds = new Set();

      for (const plannedGroup of groupPlan.groups) {
        // Containers dedupe by name exactly as Cards do. Without it a repeat
        // import into the same canvas litters it with empty duplicates: every
        // Card dedupes onto the row it already had, so the fresh containers
        // would have nothing to hold. Series rows are excluded from the match
        // so a custom Group can never adopt a container that backs a series.
        const existingGroup =
          dedupeStrategy === "rename"
            ? null
            : await CanvasGroup.findOne({
                where: {
                  canvas_id: destinationCanvas.id,
                  name: plannedGroup.name,
                  type: "custom",
                },
                transaction,
              });

        if (existingGroup && dedupeStrategy === "skip") {
          groupIdMap.set(plannedGroup.sourceId, existingGroup.id);
          continue;
        }

        if (existingGroup) {
          await existingGroup.update(
            {
              positionX: plannedGroup.positionX,
              positionY: plannedGroup.positionY,
              ...(plannedGroup.width != null && { width: plannedGroup.width }),
              ...(plannedGroup.height != null && { height: plannedGroup.height }),
              // Merged, not replaced: an export written before groups carried
              // metadata has `{}` here, and replacing would wipe a layout the
              // destination Group already had.
              metadata: { ...existingGroup.metadata, ...plannedGroup.metadata },
            },
            { transaction },
          );
          groupIdMap.set(plannedGroup.sourceId, existingGroup.id);
          writableGroupIds.add(existingGroup.id);
          continue;
        }

        const createdGroup = await CanvasGroup.create(
          {
            canvas_id: destinationCanvas.id,
            name: await generateUniqueCanvasGroupName(
              plannedGroup.name,
              destinationCanvas.id,
              transaction,
            ),
            type: "custom",
            positionX: plannedGroup.positionX,
            positionY: plannedGroup.positionY,
            ...(plannedGroup.width != null && { width: plannedGroup.width }),
            ...(plannedGroup.height != null && { height: plannedGroup.height }),
            metadata: plannedGroup.metadata,
          },
          { transaction },
        );
        groupIdMap.set(plannedGroup.sourceId, createdGroup.id);
        writableGroupIds.add(createdGroup.id);
      }

      for (const plannedGroup of groupPlan.groups) {
        if (plannedGroup.parentSourceId === null) continue;
        const groupId = groupIdMap.get(plannedGroup.sourceId);
        if (!writableGroupIds.has(groupId)) continue;
        await CanvasGroup.update(
          {
            parent_group_id: groupIdMap.get(plannedGroup.parentSourceId) ?? null,
          },
          { where: { id: groupId }, transaction },
        );
      }

      const cardPlacements = new Map(
        groupPlan.cards.map((card) => [card.sourceId, card]),
      );

      for (const importedDraft of importedCanvas.drafts) {
        const existingCanvasDraft = await findCanvasDraftByName(
          destinationCanvas.id,
          importedDraft.name,
          transaction,
        );

        // Position and membership travel together: a Card inside a rebuilt
        // container keeps its container-relative pair, one whose container was
        // not rebuilt arrives already rebased to world.
        const placement = cardPlacements.get(importedDraft.id) ?? {
          groupSourceId: null,
          positionX: importedDraft.positionX,
          positionY: importedDraft.positionY,
        };
        const placementGroupId = placement.groupSourceId
          ? (groupIdMap.get(placement.groupSourceId) ?? null)
          : null;

        if (!existingCanvasDraft) {
          const newDraft = await Draft.create(
            {
              owner_id: req.user.id,
              name:
                canvasImportMode === "target_canvas"
                  ? await generateUniqueCanvasDraftName(
                      importedDraft.name || "Imported Draft",
                      destinationCanvas.id,
                      null,
                      transaction,
                    )
                  : importedDraft.name || "Imported Draft",
              public: false,
              picks: importedDraft.picks,
              lanes: sanitizeLanes(importedDraft.lanes, importedDraft.picks),
              lanesEdited: false,
              type: "canvas",
            },
            { transaction },
          );

          await CanvasDraft.create(
            {
              canvas_id: destinationCanvas.id,
              draft_id: newDraft.id,
              positionX: placement.positionX,
              positionY: placement.positionY,
              group_id: placementGroupId,
              team1Name: importedDraft.team1Name ?? null,
              team2Name: importedDraft.team2Name ?? null,
              source_type: "canvas",
            },
            { transaction },
          );

          summary.draftsCreated += 1;
          continue;
        }

        if (dedupeStrategy === "skip") {
          summary.draftsSkipped += 1;
          continue;
        }

        if (dedupeStrategy === "rename") {
          const renamedDraft = await Draft.create(
            {
              owner_id: req.user.id,
              name: await generateUniqueCanvasDraftName(
                importedDraft.name || "Imported Draft",
                destinationCanvas.id,
                null,
                transaction,
              ),
              public: false,
              picks: importedDraft.picks,
              lanes: sanitizeLanes(importedDraft.lanes, importedDraft.picks),
              lanesEdited: false,
              type: "canvas",
            },
            { transaction },
          );

          await CanvasDraft.create(
            {
              canvas_id: destinationCanvas.id,
              draft_id: renamedDraft.id,
              positionX: placement.positionX,
              positionY: placement.positionY,
              group_id: placementGroupId,
              team1Name: importedDraft.team1Name ?? null,
              team2Name: importedDraft.team2Name ?? null,
              source_type: "canvas",
            },
            { transaction },
          );

          summary.draftsCreated += 1;
          continue;
        }

        await existingCanvasDraft.Draft.update(
          {
            picks: importedDraft.picks,
            lanes: sanitizeLanes(importedDraft.lanes, importedDraft.picks),
            lanesEdited: false,
            picksVersion: sequelize.literal('"picksVersion" + 1'),
            lastPickMutationId: null,
          },
          { transaction },
        );

        await existingCanvasDraft.update(
          {
            positionX: placement.positionX,
            positionY: placement.positionY,
            group_id: placementGroupId,
          },
          { transaction },
        );

        summary.draftsUpdated += 1;
      }

      // Groups already exist, so annotation membership can be remapped from
      // the export's Group ids to Groups on the destination canvas.
      for (const importedAnnotation of importedCanvas.annotations ?? []) {
        const placementGroupId = importedAnnotation.group_id
          ? (groupIdMap.get(importedAnnotation.group_id) ?? null)
          : null;

        // D15 matches the export id in source_id, scoped to this canvas. The
        // destination id remains model-generated, allowing the same export to
        // be imported into multiple canvases without a global-PK collision.
        const existing =
          dedupeStrategy === "rename"
            ? null
            : await CanvasAnnotation.findOne({
                where: {
                  canvas_id: destinationCanvas.id,
                  source_id: importedAnnotation.id,
                },
                transaction,
              });

        if (existing && dedupeStrategy === "skip") {
          summary.annotationsSkipped += 1;
          continue;
        }

        const fields = {
          positionX: importedAnnotation.positionX,
          positionY: importedAnnotation.positionY,
          width: importedAnnotation.width,
          height: importedAnnotation.height,
          text: importedAnnotation.text,
          color: importedAnnotation.color,
          fontSize: importedAnnotation.fontSize,
          manualWidth: importedAnnotation.manualWidth ?? null,
          manualHeight: importedAnnotation.manualHeight ?? null,
          group_id: placementGroupId,
        };

        if (existing) {
          await existing.update(fields, { transaction });
          summary.annotationsUpdated += 1;
          continue;
        }

        await CanvasAnnotation.create(
          {
            canvas_id: destinationCanvas.id,
            // Rename intentionally creates an independent note; otherwise the
            // export id is stored only as provenance, never as this row's id.
            ...(dedupeStrategy === "rename"
              ? {}
              : { source_id: importedAnnotation.id }),
            ...fields,
          },
          { transaction },
        );
        summary.annotationsCreated += 1;
      }

      // Free-floating v1 (design §1.3): no group_id to remap, unlike Cards
      // and annotations.
      for (const importedPool of importedCanvas.pools ?? []) {
        // D15's pool analogue: matches the export's placement id in
        // source_id, scoped to this canvas. The destination placement id
        // and the Pool row's own id remain model-generated, allowing the
        // same export to be imported into multiple canvases without a
        // global-PK collision.
        const existing =
          dedupeStrategy === "rename"
            ? null
            : await CanvasPoolPlacement.findOne({
                where: {
                  canvas_id: destinationCanvas.id,
                  source_id: importedPool.id,
                },
                include: [{ model: Pool }],
                transaction,
              });

        if (existing && dedupeStrategy === "skip") {
          summary.poolsSkipped += 1;
          continue;
        }

        if (existing) {
          await existing.Pool.update(
            {
              name: importedPool.name,
              champions: importedPool.champions,
              // Bump so a live viewer's canvasUpdate snapshot (same version
              // guard as mutatePoolChampions) isn't dropped as stale by
              // mergePoolSnapshotRow's <= check.
              version: existing.Pool.version + 1,
            },
            { transaction },
          );
          await existing.update(
            {
              positionX: importedPool.positionX,
              positionY: importedPool.positionY,
            },
            { transaction },
          );
          summary.poolsUpdated += 1;
          continue;
        }

        const createdPool = await Pool.create(
          {
            name: importedPool.name,
            champions: importedPool.champions,
          },
          { transaction },
        );

        await CanvasPoolPlacement.create(
          {
            canvas_id: destinationCanvas.id,
            pool_id: createdPool.id,
            positionX: importedPool.positionX,
            positionY: importedPool.positionY,
            // Rename intentionally creates an independent copy; otherwise
            // the export id is stored only as provenance, never as this
            // row's id.
            ...(dedupeStrategy === "rename"
              ? {}
              : { source_id: importedPool.id }),
          },
          { transaction },
        );
        summary.poolsCreated += 1;
      }

      destinationCanvas.changed("updatedAt", true);
      await destinationCanvas.save({ transaction, silent: false });
    }

    for (const importedSeries of selectedSeries) {
      const existingSeries = await VersusDraft.findOne({
        where: {
          owner_id: req.user.id,
          name:
            importedSeries.name ||
            `${importedSeries.blueTeamName} vs ${importedSeries.redTeamName}`,
          ...NOT_IMPORTED_FROM_LEAGUE,
        },
        include: [{ model: Draft, as: "Drafts" }],
        transaction,
      });

      if (existingSeries && dedupeStrategy === "skip") {
        summary.seriesSkipped += 1;
        continue;
      }

      let series = existingSeries;

      if (!series || dedupeStrategy === "rename") {
        let seriesName =
          importedSeries.name ||
          `${importedSeries.blueTeamName} vs ${importedSeries.redTeamName}`;

        if (dedupeStrategy === "rename") {
          let counter = 1;
          while (
            await VersusDraft.findOne({
              where: {
                owner_id: req.user.id,
                name: seriesName,
                ...NOT_IMPORTED_FROM_LEAGUE,
              },
              transaction,
            })
          ) {
            seriesName = `${importedSeries.name || `${importedSeries.blueTeamName} vs ${importedSeries.redTeamName}`} ${counter}`;
            counter += 1;
          }
        }

        series = await VersusDraft.create(
          {
            owner_id: req.user.id,
            name: seriesName,
            length: importedSeries.seriesLength,
            type: importedSeries.draftType || "standard",
            origin: "manual",
            blueTeamName: importedSeries.blueTeamName || "Team 1",
            redTeamName: importedSeries.redTeamName || "Team 2",
          },
          { transaction },
        );
        summary.seriesCreated += 1;
      } else {
        await series.update(
          {
            length: importedSeries.seriesLength,
            type: importedSeries.draftType || "standard",
            origin: "manual",
            blueTeamName: importedSeries.blueTeamName || "Team 1",
            redTeamName: importedSeries.redTeamName || "Team 2",
          },
          { transaction },
        );
        summary.seriesUpdated += 1;
      }

      const existingDraftsByIndex = new Map(
        (series.Drafts || []).map((draft) => [draft.seriesIndex ?? 0, draft]),
      );

      for (let i = 0; i < importedSeries.drafts.length; i += 1) {
        const importedDraft = importedSeries.drafts[i];
        const seriesIndex =
          importedDraft.gameNumber != null ? importedDraft.gameNumber - 1 : i;
        const existingDraft = existingDraftsByIndex.get(seriesIndex);

        if (!existingDraft) {
          await Draft.create(
            {
              owner_id: req.user.id,
              name: importedDraft.name || `Game ${seriesIndex + 1}`,
              public: false,
              picks: importedDraft.picks,
              lanes: sanitizeLanes(importedDraft.lanes, importedDraft.picks),
              lanesEdited: false,
              type: "versus",
              versus_draft_id: series.id,
              seriesIndex,
              winner: importedDraft.winner ?? null,
            },
            { transaction },
          );
          continue;
        }

        await existingDraft.update(
          {
            name: importedDraft.name || existingDraft.name,
            picks: importedDraft.picks,
            lanes: sanitizeLanes(importedDraft.lanes, importedDraft.picks),
            lanesEdited: false,
            winner: importedDraft.winner ?? null,
          },
          { transaction },
        );
      }

      // Delete existing drafts not present in the import to avoid
      // stale games when importing a shorter series over a longer one
      const importedIndices = new Set(
        importedSeries.drafts.map((d, i) =>
          d.gameNumber != null ? d.gameNumber - 1 : i,
        ),
      );
      for (const [idx, draft] of existingDraftsByIndex) {
        if (!importedIndices.has(idx)) {
          await draft.destroy({ transaction });
        }
      }
    }

    await transaction.commit();

    res.json({
      success: true,
      summary,
      warnings,
    });
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to import into this canvas",
      })
    )
      return;
    console.error("Import error:", error);
    res.status(500).json({ error: "Failed to import data" });
  }
});

router.post("/me/import/canvas/:canvasId", protect, async (req, res) => {
  let transaction;

  try {
    const { canvasId } = req.params;
    const parsed = await validateCanvasJsonImportPayload(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error });
    }

    await assertCanvasAccess({
      userId: req.user.id,
      canvasId,
      level: "edit",
    });

    transaction = await sequelize.transaction();

    const targetCanvas = await Canvas.findByPk(canvasId, { transaction });
    if (!targetCanvas) {
      await transaction.rollback();
      return res.status(404).json({ error: "Canvas not found" });
    }

    const {
      data: { drafts, versusSeries },
      options: { dedupeStrategy, basePositionX = 50, basePositionY = 50 },
    } = parsed.data;

    const summary = {
      draftsCreated: 0,
      draftsUpdated: 0,
      draftsSkipped: 0,
      seriesCreated: 0,
      seriesUpdated: 0,
      seriesSkipped: 0,
    };
    const warnings = [];

    // Overwrites must see earlier writes in this file (including pick
    // revisions). Skip and rename only need the names, in input order.
    const batch = drafts.length > 1 && dedupeStrategy !== "overwrite";
    const names = new Set();
    if (batch) {
      const rows = await CanvasDraft.findAll({
        where: { canvas_id: canvasId },
        attributes: [],
        include: [{ model: Draft, attributes: ["name"], where: { type: "canvas" } }],
        raw: true,
        nest: true,
        transaction,
      });
      for (const row of rows) names.add(row.Draft.name);
    }
    const newDrafts = [];
    const cards = [];
    for (const [i, importedDraft] of drafts.entries()) {
      let name = importedDraft.name;
      const existingCanvasDraft = batch
        ? null
        : await findCanvasDraftByName(canvasId, name, transaction);
      if (existingCanvasDraft && dedupeStrategy === "overwrite") {
        await existingCanvasDraft.Draft.update(
          {
            picks: importedDraft.picks,
            lanes: sanitizeLanes(importedDraft.lanes, importedDraft.picks),
            lanesEdited: false,
            picksVersion: sequelize.literal('"picksVersion" + 1'),
            lastPickMutationId: null,
            firstPick:
              importedDraft.firstPick || existingCanvasDraft.Draft.firstPick,
            blueSideTeam:
              importedDraft.blueSideTeam ||
              existingCanvasDraft.Draft.blueSideTeam,
          },
          { transaction },
        );

        summary.draftsUpdated += 1;
        continue;
      }
      if (existingCanvasDraft || names.has(name)) {
        if (dedupeStrategy === "skip") {
          summary.draftsSkipped += 1;
          continue;
        }
        name = batch
          ? uniqueDraftNameInSet(name, names)
          : await generateUniqueCanvasDraftName(name, canvasId, null, transaction);
      }
      if (batch) names.add(name);

      // Pair rows explicitly, independent of INSERT RETURNING order.
      const draft = {
        id: randomUUID(),
        owner_id: req.user.id,
        name,
        public: false,
        picks: importedDraft.picks,
        lanes: sanitizeLanes(importedDraft.lanes, importedDraft.picks),
        lanesEdited: false,
        type: "canvas",
        firstPick: importedDraft.firstPick || "blue",
        blueSideTeam: importedDraft.blueSideTeam || 1,
      };
      const card = {
        canvas_id: canvasId,
        draft_id: draft.id,
        positionX: importedDraft.positionX ?? basePositionX + i * 40,
        positionY: importedDraft.positionY ?? basePositionY + i * 40,
        team1Name: importedDraft.team1Name ?? null,
        team2Name: importedDraft.team2Name ?? null,
        source_type: "canvas",
      };
      if (batch) {
        newDrafts.push(draft);
        cards.push(card);
      } else {
        await Draft.create(draft, { transaction });
        await CanvasDraft.create(card, { transaction });
      }
      summary.draftsCreated += 1;
    }
    if (newDrafts.length) {
      const options = { transaction, validate: true, returning: false };
      await Draft.bulkCreate(newDrafts, options);
      await CanvasDraft.bulkCreate(cards, options);
    }

    for (let i = 0; i < versusSeries.length; i += 1) {
      const importedSeries = versusSeries[i];
      const baseSeriesName = getImportedSeriesName(importedSeries);
      const disabledChampions = importedSeries.disabledChampions || [];
      const existingSeries = await findOwnedVersusSeriesByName(
        req.user.id,
        baseSeriesName,
        transaction,
      );

      if (existingSeries && dedupeStrategy === "skip") {
        summary.seriesSkipped += 1;
        continue;
      }

      let series = existingSeries;

      if (!series || dedupeStrategy === "rename") {
        let seriesName = baseSeriesName;

        if (existingSeries || dedupeStrategy === "rename") {
          let counter = 1;
          while (
            await findOwnedVersusSeriesByName(
              req.user.id,
              seriesName,
              transaction,
            )
          ) {
            seriesName = `${baseSeriesName} ${counter}`;
            counter += 1;
          }
        }

        series = await VersusDraft.create(
          {
            owner_id: req.user.id,
            name: seriesName,
            length: importedSeries.seriesLength,
            type: importedSeries.draftType || "standard",
            origin: "manual",
            blueTeamName: importedSeries.blueTeamName || "Team 1",
            redTeamName: importedSeries.redTeamName || "Team 2",
            competitive: importedSeries.competitive || false,
            disabledChampions,
          },
          { transaction },
        );
        summary.seriesCreated += 1;
      } else {
        await series.update(
          {
            length: importedSeries.seriesLength,
            type: importedSeries.draftType || "standard",
            origin: "manual",
            blueTeamName: importedSeries.blueTeamName || "Team 1",
            redTeamName: importedSeries.redTeamName || "Team 2",
            competitive: importedSeries.competitive || false,
            disabledChampions,
          },
          { transaction },
        );
        summary.seriesUpdated += 1;
      }

      const existingDraftsByIndex = new Map(
        (series.Drafts || []).map((draft) => [draft.seriesIndex ?? 0, draft]),
      );

      for (
        let draftIndex = 0;
        draftIndex < importedSeries.drafts.length;
        draftIndex += 1
      ) {
        const importedDraft = importedSeries.drafts[draftIndex];
        const seriesIndex =
          importedDraft.gameNumber != null
            ? importedDraft.gameNumber - 1
            : draftIndex;
        const existingDraft = existingDraftsByIndex.get(seriesIndex);
        const completed = importedDraft.winner != null;
        const completedAt = completed ? new Date() : null;

        if (!existingDraft) {
          await Draft.create(
            {
              owner_id: req.user.id,
              name: importedDraft.name || `Game ${seriesIndex + 1}`,
              public: false,
              picks: importedDraft.picks,
              lanes: sanitizeLanes(importedDraft.lanes, importedDraft.picks),
              lanesEdited: false,
              type: "versus",
              versus_draft_id: series.id,
              seriesIndex,
              winner: importedDraft.winner ?? null,
              completed,
              completedAt,
              firstPick: importedDraft.firstPick || "blue",
              blueSideTeam: importedDraft.blueSideTeam || 1,
            },
            { transaction },
          );
          continue;
        }

        await existingDraft.update(
          {
            name: importedDraft.name || existingDraft.name,
            picks: importedDraft.picks,
            lanes: sanitizeLanes(importedDraft.lanes, importedDraft.picks),
            lanesEdited: false,
            winner: importedDraft.winner ?? null,
            completed,
            completedAt,
            firstPick: importedDraft.firstPick || existingDraft.firstPick,
            blueSideTeam:
              importedDraft.blueSideTeam || existingDraft.blueSideTeam,
          },
          { transaction },
        );
      }

      const importedIndices = new Set(
        importedSeries.drafts.map((draft, draftIndex) =>
          draft.gameNumber != null ? draft.gameNumber - 1 : draftIndex,
        ),
      );
      for (const [idx, draft] of existingDraftsByIndex) {
        if (!importedIndices.has(idx)) {
          await draft.destroy({ transaction });
        }
      }

      const syncedDrafts = await Draft.findAll({
        where: { versus_draft_id: series.id },
        order: [["seriesIndex", "ASC"]],
        transaction,
      });

      let existingGroup = await CanvasGroup.findOne({
        where: { canvas_id: canvasId, versus_draft_id: series.id },
        transaction,
      });

      const groupPositionX = importedSeries.positionX ?? basePositionX;
      const groupPositionY =
        importedSeries.positionY ?? basePositionY + i * 120;
      const metadata = {
        blueTeamName: series.blueTeamName,
        redTeamName: series.redTeamName,
        length: series.length,
        competitive: series.competitive,
        seriesType: series.type,
        disabledChampions: series.disabledChampions || [],
      };
      // This object is shared by both branches below, so gameType is applied
      // per branch: the create branch has no existing group to read from.
      const derivedGameType = series.competitive ? "official" : "scrim";

      if (existingGroup) {
        await existingGroup.update(
          {
            name: series.name,
            positionX:
              dedupeStrategy === "overwrite"
                ? groupPositionX
                : existingGroup.positionX,
            positionY:
              dedupeStrategy === "overwrite"
                ? groupPositionY
                : existingGroup.positionY,
            // Merge over the stored metadata (R1 path 3). Re-import used to
            // replace it wholesale, reverting a corrected gameType — and
            // wiping layout/gridCols/rowLabels/origin — under BOTH dedupe
            // strategies, since this write precedes the overwrite branch.
            // Stripped after the merge: a placeholder name must not survive
            // from either side (T0).
            metadata: withoutPlaceholderTeamNames({
              ...existingGroup.metadata,
              ...metadata,
              gameType: existingGroup.metadata?.gameType || derivedGameType,
            }),
          },
          { transaction },
        );

        if (dedupeStrategy === "overwrite") {
          // Only remove CanvasDraft join records, not the Draft records themselves.
          // Versus drafts are owned by the VersusDraft series, not the canvas.
          await CanvasDraft.destroy({
            where: { canvas_id: canvasId, group_id: existingGroup.id },
            transaction,
          });
        } else {
          warnings.push(
            `Series "${series.name}" is already on this canvas. Updated the owned series data without adding another group.`,
          );
          continue;
        }
      } else {
        existingGroup = await CanvasGroup.create(
          {
            canvas_id: canvasId,
            name: await generateUniqueCanvasGroupName(
              series.name,
              canvasId,
              transaction,
            ),
            type: "series",
            positionX: groupPositionX,
            positionY: groupPositionY,
            versus_draft_id: series.id,
            metadata: withoutPlaceholderTeamNames({
              ...metadata,
              gameType: derivedGameType,
            }),
          },
          { transaction },
        );
      }

      for (
        let draftIndex = 0;
        draftIndex < syncedDrafts.length;
        draftIndex += 1
      ) {
        const draft = syncedDrafts[draftIndex];
        // Container-relative (ADR-0006), like every canvas.js seeding site.
        const origin = seriesCardOrigin(draftIndex);
        await CanvasDraft.create(
          {
            canvas_id: canvasId,
            draft_id: draft.id,
            positionX: origin.x,
            positionY: origin.y,
            is_locked: true,
            group_id: existingGroup.id,
            source_type: "versus",
          },
          { transaction },
        );
      }
    }

    await touchCanvasTimestamp(targetCanvas.id, transaction);
    await transaction.commit();
    await broadcastCanvasUpdate(targetCanvas.id);

    res.json({
      success: true,
      summary,
      warnings,
    });
  } catch (error) {
    if (transaction && !transaction.finished) {
      // A lost database connection can also reject ROLLBACK. Express 4
      // still needs a response for the original failed import.
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error("Canvas JSON import rollback failed:", rollbackError.message);
      }
    }
    if (
      respondCanvasMutationError(res, error, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to import into this canvas",
      })
    )
      return;
    console.error("Canvas JSON import error:", error);
    res.status(500).json({ error: "Failed to import JSON into canvas" });
  }
});

router.delete("/me", protect, async (req, res) => {
  try {
    const userId = req.user.id;
    const { confirmEmail } = req.body;

    // Validate email confirmation
    if (!confirmEmail || confirmEmail !== req.user.email) {
      return res
        .status(400)
        .json({ error: "Email confirmation does not match" });
    }

    // 1. Get canvases where user is admin (owner)
    const ownedCanvases = await UserCanvas.findAll({
      where: { user_id: userId, permissions: "admin" },
    });
    const ownedCanvasIds = ownedCanvases.map((uc) => uc.canvas_id);

    // 2. For each owned canvas, find drafts that are ONLY on that canvas
    for (const canvasId of ownedCanvasIds) {
      const canvasDrafts = await CanvasDraft.findAll({
        where: { canvas_id: canvasId },
      });

      for (const cd of canvasDrafts) {
        // Check if this draft exists on any OTHER canvas not owned by user
        const otherCanvasLinks = await CanvasDraft.findAll({
          where: { draft_id: cd.draft_id },
        });

        const isSharedElsewhere = otherCanvasLinks.some(
          (link) => !ownedCanvasIds.includes(link.canvas_id),
        );

        if (!isSharedElsewhere) {
          // Safe to delete the draft
          await Draft.destroy({ where: { id: cd.draft_id } });
        }
      }

      // Delete all UserCanvas entries for this canvas (including shared users)
      await UserCanvas.destroy({ where: { canvas_id: canvasId } });

      // Delete all connections on this canvas
      await CanvasConnection.destroy({ where: { canvas_id: canvasId } });

      // Explicitly remove annotation children before the canvas itself.
      await CanvasAnnotation.destroy({ where: { canvas_id: canvasId } });

      // Pool row is the unit of deletion (design §1.4) — claimed pools must
      // be destroyed before the canvas cascade or they orphan.
      await destroyPoolsForCanvas(canvasId);

      // Delete the canvas (cascades to CanvasDraft, CanvasGroup, etc.)
      await Canvas.destroy({ where: { id: canvasId } });
    }

    // 3. Anonymize versus series (set owner_id to null)
    await VersusDraft.update(
      { owner_id: null },
      { where: { owner_id: userId } },
    );

    // 4. Delete user tokens
    await UserToken.destroy({ where: { user_id: userId } });

    // 5. Delete UserCanvas entries (for shared canvases user doesn't own)
    await UserCanvas.destroy({ where: { user_id: userId } });

    // 6. Delete user
    // Atomic with the user row: the User.hasMany(SavedPool) cascade would
    // remove entries and orphan their Pool rows if this didn't run, and
    // running it non-atomically earlier could destroy pools while a later
    // failure leaves the account alive.
    await sequelize.transaction(async (t) => {
      await destroyPoolsForSavedEntries(userId, t);
      await req.user.destroy({ transaction: t });
    });

    // 7. Clear cookies
    res.clearCookie("refreshToken", {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      path: "/api/auth",
    });
    res.clearCookie("accessToken", {
      httpOnly: true,
      secure: true,
      sameSite: "none",
    });

    res.json({ success: true, message: "Account deleted" });
  } catch (error) {
    console.error("Delete account error:", error);
    res.status(500).json({ error: "Failed to delete account" });
  }
});

router.patch("/me/preferences", protect, async (req, res) => {
  try {
    const { keyboard_controls } = req.body;

    if (typeof keyboard_controls !== "boolean") {
      return res
        .status(400)
        .json({ error: "keyboard_controls must be a boolean" });
    }

    await req.user.update({ keyboard_controls });

    res.json({
      id: req.user.id,
      name: req.user.name,
      email: req.user.email,
      picture: req.user.picture,
      display_name: req.user.display_name,
      keyboard_controls: req.user.keyboard_controls,
    });
  } catch (error) {
    console.error("Update preferences error:", error);
    res.status(500).json({ error: "Failed to update preferences" });
  }
});

module.exports = router;
