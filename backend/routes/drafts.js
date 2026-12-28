const express = require("express");
const { sanitizeLanes } = require("@draft-sim/shared-types");
const router = express.Router();
// Shared types available after pnpm install:
// const { DraftSchema } = require("@draft-sim/shared-types");
// Usage: const result = DraftSchema.safeParse(req.body);
const Draft = require("../models/Draft");
const { buildCommittedCanvasSnapshot } = require("./canvasProjections");
const canvasVersion = require("../services/canvasVersion");
const draftPlacements = require("../services/draftPlacements");
const { CanvasDraft, Canvas, UserCanvas } = require("../models/Canvas.js");
const { protect, getUserFromRequest } = require("../middleware/auth");
const socketService = require("../middleware/socketService");
const {
  assertCanvasAccess,
  checkCanvasAccess,
} = require("../services/canvasMutations");
const {
  respondCanvasMutationError,
} = require("../middleware/canvasMutationErrors");
const { draftHasSharedWithUser } = require("../helpers.js");
const User = require("../models/User.js");
const { contentEditStamp } = require("../services/draftEdits");

// Get user's drafts with optional type filter
router.get("/", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);

    if (!user) {
      return res.json([]);
    }

    const { type } = req.query;

    let whereClause = { owner_id: user.id };
    if (type) {
      whereClause.type = type;
    }

    const drafts = await Draft.findAll({
      where: whereClause,
      order: [["updatedAt", "DESC"]],
    });

    res.json(drafts);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server Error" });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const draft = await Draft.findByPk(req.params.id);
    if (!draft) {
      return res.status(404).json({ error: "Draft not found" });
    }

    // Check if draft is locked in any canvas
    const canvasDraft = await CanvasDraft.findOne({
      where: { draft_id: draft.id },
      attributes: ["is_locked"],
    });
    const is_locked = canvasDraft?.is_locked ?? false;

    const draftWithLock = { ...draft.toJSON(), is_locked };

    if (draft.public) {
      return res.json(draftWithLock);
    }

    const user = await getUserFromRequest(req);

    if (!user) {
      return res.status(401).json({ error: "Not authorized, no user found" });
    }

    if (draft.owner_id === user.id) {
      return res.status(200).json(draftWithLock);
    }

    const isSharedWith = await draftHasSharedWithUser(draft, user);
    if (isSharedWith) {
      return res.status(200).json(draftWithLock);
    }

    // Check canvas-based access if canvas_id is provided
    const { canvas_id } = req.query;
    if (canvas_id) {
      // Verify draft is actually on this canvas
      const canvasDraftAssoc = await CanvasDraft.findOne({
        where: { draft_id: draft.id, canvas_id },
      });
      if (canvasDraftAssoc) {
        // Check user has at least view permission on this canvas
        const userCanvas = await UserCanvas.findOne({
          where: { canvas_id, user_id: user.id },
        });
        if (userCanvas) {
          return res.status(200).json(draftWithLock);
        }
      }
    }

    return res.status(403).json({ error: "Not authorized to view this draft" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server Error" });
  }
});

router.post("/", protect, async (req, res) => {
  try {
    const {
      name,
      public,
      canvas_id,
      positionX,
      positionY,
      picks,
      description,
      icon,
      group_id,
      lanes,
    } = req.body;

    let finalName = name || "New Draft";
    let draftType = "canvas";

    if (canvas_id) {
      const canvas = await Canvas.findByPk(canvas_id);
      if (!canvas) {
        return res.status(404).json({ error: "Canvas not found" });
      }

      await assertCanvasAccess({
        userId: req.user.id,
        canvasId: canvas_id,
        level: "edit",
      });

      draftType = "canvas";
      const { generateUniqueCanvasDraftName } = require("../helpers");
      finalName = await generateUniqueCanvasDraftName(finalName, canvas_id);
    }

    const createDraft = (transaction) =>
      Draft.create(
        {
          owner_id: req.user.id,
          name: finalName,
          public: public,
          picks: picks,
          type: draftType,
          description: description,
          icon: icon || "",
          // A guest canvas synced on sign-in carries its hand-set lanes.
          lanes: sanitizeLanes(lanes, Array.isArray(picks) ? picks : []),
        },
        { transaction },
      );

    if (!canvas_id) {
      return res.json(await createDraft(undefined));
    }

    // The Draft, its card and the canvas version bump commit together
    // (services/canvasVersion; the bump also moves the canvas's updatedAt).
    // The canvas's existence was checked above.
    const { result: draft, version } =
      await canvasVersion.commitWithCanvasVersion(
        canvas_id,
        async (transaction) => {
          const created = await createDraft(transaction);
          await CanvasDraft.create(
            {
              canvas_id,
              draft_id: created.id,
              positionX: positionX || 50,
              positionY: positionY || 50,
              group_id: group_id || null,
              added_by: req.user.id,
            },
            { transaction },
          );
          return created;
        },
      );
    // A failed read only skips the broadcast: the draft is committed and
    // versioned, so clients pick it up from the version poll.
    const snapshot = await buildCommittedCanvasSnapshot(canvas_id, version);
    if (snapshot) socketService.emitToRoom(canvas_id, "canvasUpdate", snapshot);

    res.json(draft);
  } catch (err) {
    if (
      respondCanvasMutationError(res, err, {
        NOT_AUTHORIZED:
          "Forbidden: You don't have permission to edit this canvas",
      })
    )
      return;
    console.error(err);
    res.status(500).json({ error: "Server Error" });
  }
});

router.delete("/:id", protect, async (req, res) => {
  try {
    const draft = await Draft.findByPk(req.params.id);
    if (!draft) {
      return res.status(404).json({ error: "Draft not found" });
    }
    if (draft.owner_id !== req.user.id) {
      return res
        .status(403)
        .json({ error: "Not authorized to delete this draft" });
    }
    // The Draft's placements cascade away with it (CanvasDrafts.draft_id ON
    // DELETE CASCADE), which changes every canvas it was on. Those canvases
    // are read BEFORE the destroy, under the Draft row lock so none can be
    // added meanwhile (services/draftPlacements), and each is bumped in the
    // same transaction, then sent a snapshot: a change with no version
    // advance is one no client's poll can ever notice.
    const versions = await Draft.sequelize.transaction(async (transaction) => {
      const canvasIds = await draftPlacements.lockDraftsAndFindCanvases(
        [draft.id],
        transaction,
      );
      await draft.destroy({ transaction });
      return canvasVersion.bumpCanvasVersions(canvasIds, transaction);
    });
    res.json(req.params.id);
    for (const [canvasId, version] of versions) {
      const snapshot = await buildCommittedCanvasSnapshot(canvasId, version);
      if (snapshot)
        socketService.emitToRoom(canvasId, "canvasUpdate", snapshot);
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server Error" });
  }
});

router.put("/:id", protect, async (req, res) => {
  try {
    const { name, description, public: publicStatus, icon } = req.body;
    // The canvas this edit is happening on, when there is one. Hoisted because
    // both the authorization check and the name-uniqueness check need it.
    const { canvas_id } = req.query;
    const draft = await Draft.findByPk(req.params.id);

    if (!draft) {
      return res.status(404).json({ error: "Draft not found" });
    }

    // Check authorization: owner OR canvas editor
    let authorized = draft.owner_id === req.user.id;

    if (!authorized) {
      // Check canvas-based edit access if canvas_id is provided
      if (canvas_id) {
        // Verify draft is actually on this canvas
        const canvasDraftAssoc = await CanvasDraft.findOne({
          where: { draft_id: draft.id, canvas_id },
        });
        if (canvasDraftAssoc) {
          authorized = Boolean(
            await checkCanvasAccess({
              userId: req.user.id,
              canvasId: canvas_id,
            }),
          );
        }
      }
    }

    if (!authorized) {
      return res
        .status(403)
        .json({ error: "Not authorized to edit this draft" });
    }

    const originalName = draft.name;
    const willChangeDescription =
      description !== undefined && description !== draft.description;
    const willChangeIcon = icon !== undefined && icon !== draft.icon;

    // Handle name change for canvas drafts with uniqueness validation
    if (name && name !== draft.name && draft.type === "canvas") {
      // This is a canvas draft being renamed - need to validate uniqueness
      const canvasAssociations = await CanvasDraft.findAll({
        where: { draft_id: draft.id },
        attributes: ["canvas_id"],
      });

      if (canvasAssociations.length > 0) {
        // De-duplicate against the canvas the edit is actually happening on. A
        // draft can sit on several canvases (copy-to-canvas, JSON import), and
        // this used to always take canvasAssociations[0] — so renaming on
        // canvas B was validated against canvas A, which both invented "(2)"
        // suffixes for names that were free on B and let real duplicates
        // through on B. Falls back to the first association when the request
        // carries no canvas_id, or names a canvas this draft is not on.
        const targetCanvasId =
          canvasAssociations.find((assoc) => assoc.canvas_id === canvas_id)
            ?.canvas_id ?? canvasAssociations[0].canvas_id;
        const { generateUniqueCanvasDraftName } = require("../helpers");
        draft.name = await generateUniqueCanvasDraftName(
          name,
          targetCanvasId,
          draft.id,
        );
      } else {
        draft.name = name;
      }
    } else if (name && name !== draft.name) {
      draft.name = name;
    }

    if (publicStatus !== undefined) {
      draft.public = publicStatus;
    }

    if (description !== undefined) {
      draft.description = description;
    }

    if (icon !== undefined) {
      draft.icon = icon;
    }

    // Name, description and icon are content; the public flag is not.
    const contentEdited =
      draft.name !== originalName || willChangeDescription || willChangeIcon;
    if (contentEdited) {
      Object.assign(draft, contentEditStamp(req.user.id));
    }
    // Of the fields this route writes, the canvas payload carries only `name`
    // and the content-edit stamp ("changed since your last visit"); `public`,
    // `description` and `icon` are not in DRAFT_ATTRIBUTES. So the canvas room
    // hears `draftNameUpdated` (name + stamp) for a content edit and nothing
    // for a public-flag toggle. This used to rebuild and broadcast the whole
    // canvas snapshot for any non-rename edit — ~450 KB per client on a
    // 600-draft canvas. The canvas versions are bumped in the same transaction
    // as the write (services/canvasVersion), and all of it happens BEFORE the
    // response: a DB failure must produce a clean 500, not throw
    // ERR_HTTP_HEADERS_SENT out of an already-sent response.
    //
    // The rooms come from the Draft's VERIFIED placements, read in the write
    // transaction, never from `canvas_id`: an owner passes no placement check,
    // so `canvas_id` could name a canvas the Draft is not on (whose version
    // this would bump for nothing), and a Draft on several canvases changes
    // on every one of them (the lane route does the same).
    const broadcasts = await Draft.sequelize.transaction(
      async (transaction) => {
        // Lock the Draft and read its placements BEFORE the write, so no
        // canvas can gain this Draft between the read and the commit
        // (services/draftPlacements).
        const canvasIds = contentEdited
          ? await draftPlacements.lockDraftsAndFindCanvases(
              [draft.id],
              transaction,
            )
          : [];
        await draft.save({ transaction });
        if (!contentEdited) return [];
        // This transaction holds the Draft's row lock: the name read back is
        // the committed one plus this write, never a stale copy a concurrent
        // rename already replaced.
        const written = await Draft.findByPk(draft.id, {
          attributes: ["name", "last_edited_at", "last_edited_by"],
          transaction,
          raw: true,
        });
        const versions = await canvasVersion.bumpCanvasVersions(
          canvasIds,
          transaction,
        );
        return [...versions].map(([canvasId, version]) => ({
          version,
          canvasId,
          draftId: draft.id,
          name: written?.name ?? draft.name,
          last_edited_at: written?.last_edited_at ?? draft.last_edited_at,
          last_edited_by: written?.last_edited_by ?? draft.last_edited_by,
        }));
      },
    );

    res.json(draft);
    socketService.emitToRoom(draft.id, "draftUpdate", draft.toJSON());
    for (const payload of broadcasts) {
      socketService.emitToRoom(payload.canvasId, "draftNameUpdated", payload);
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server Error" });
  }
});

router.get("/:draftId/canvases", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: "Not authorized, no user found" });
    }

    const draft = await Draft.findByPk(req.params.draftId);
    if (!draft) {
      return res.status(404).json({ error: "Draft not found" });
    }

    const canvasDrafts = await CanvasDraft.findAll({
      where: { draft_id: draft.id },
      include: [
        {
          model: Canvas,
          attributes: ["name", "id", "createdAt"],
          include: [
            {
              model: User,
              where: { id: user.id },
              attributes: [],
              through: {
                attributes: ["permissions"],
              },
              required: true,
            },
          ],
        },
      ],
      raw: true,
      nest: true,
    });

    const canvases = canvasDrafts.map((cd) => ({
      id: cd.Canvas.id,
      name: cd.Canvas.name,
      createdAt: cd.Canvas.createdAt,
      permissions: cd.Canvas.Users.UserCanvas.permissions,
    }));

    res.json({ canvases });
  } catch (error) {
    console.error("Failed to fetch user canvases:", error);
    res.status(500).json({ error: "Failed to fetch canvases" });
  }
});

module.exports = router;
