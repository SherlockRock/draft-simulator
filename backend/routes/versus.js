const express = require("express");
const router = express.Router();
const VersusDraft = require("../models/VersusDraft");
const Draft = require("../models/Draft");
const User = require("../models/User");
const { authenticate, optionalAuth } = require("../middleware/auth");
const socketService = require("../middleware/socketService");
const sequelize = require("../config/database");
const { getState, removeState } = require("../services/versusStateManager");
const { enqueueAll, enqueueSeries } = require("../services/versusDraftQueue");
const { canonicalSeriesId } = require("../utils/draftId");

// Every route below that takes a series id reads it through this first, with
// the rules draft ids follow (utils/draftId): Postgres reads other spellings
// of a uuid (no hyphens, braces) as the same series, but the series key in
// the queue compares strings. Anything but a hyphenated UUID is answered as
// not found, before any queue or database call; the rest of the handler uses
// the canonical id it puts on `req.seriesId`.
function seriesIdParam(req, res, next) {
  const id = canonicalSeriesId(req.params.id);
  if (!id) return res.status(404).json({ error: "Versus draft not found" });
  req.seriesId = id;
  next();
}

// Whether a game of the series has started: a pick locked (the timer locks
// empty picks too, so the picks array alone can look untouched), a selection
// shows, it is complete, or its pick timer is running. Before deleting a game
// on this, read it inside the game's queue task, so no lock or Ready lands
// between the check and the delete.
function hasGameStarted(draft) {
  if (!draft) return false;
  if (draft.completed || draft.lockedPickCount > 0) return true;
  if (draft.picks && draft.picks.some((p) => p && p !== "")) return true;
  const state = getState(draft.id);
  return Boolean(
    state && (state.timerStartedAt !== null || state.currentPickIndex > 0),
  );
}

// GET /api/versus-drafts - Get all versus drafts for current user
router.get("/", authenticate, async (req, res) => {
  try {
    const versusDrafts = await VersusDraft.findAll({
      // S3 D10: imported league series stay out of this list (it feeds the
      // canvas's Import Versus Series tab), so none gets a second group.
      where: { owner_id: req.user.id, league_series_id: null },
      include: [
        {
          model: Draft,
          as: "Drafts",
          attributes: [
            "id",
            "name",
            "picks",
            "seriesIndex",
            "completed",
            "winner",
            "blueSideTeam",
          ],
        },
      ],
      order: [["updatedAt", "DESC"]],
    });

    res.json(versusDrafts);
  } catch (error) {
    console.error("Error fetching versus drafts:", error);
    res.status(500).json({ error: "Failed to fetch versus drafts" });
  }
});

// POST /api/versus-drafts - Create new versus draft
router.post("/", optionalAuth, async (req, res) => {
  let transaction;
  try {
    const {
      name,
      blueTeamName,
      redTeamName,
      description,
      length,
      competitive,
      icon,
      type,
      disabledChampions,
      blueSideTeam,
      firstPick,
    } = req.body;

    const ownerId = req.user?.id || null;

    // The series and all its games are written in one transaction: until it
    // commits, nothing of the series can be read, so no request (an edit, a
    // delete, a join) acts on a series whose games are still being created.
    transaction = await sequelize.transaction();
    const versusDraft = await VersusDraft.create(
      {
        name,
        blueTeamName: blueTeamName || "Team 1",
        redTeamName: redTeamName || "Team 2",
        description,
        length: length || 3,
        competitive: competitive || false,
        icon: icon || "",
        type: type || "standard",
        disabledChampions: Array.isArray(disabledChampions)
          ? disabledChampions
          : [],
        owner_id: ownerId,
      },
      { transaction },
    );

    // Create series drafts
    for (let i = 0; i < versusDraft.length; i++) {
      await Draft.create(
        {
          name: `${name} - Game ${i + 1}`,
          type: "versus",
          versus_draft_id: versusDraft.id,
          seriesIndex: i,
          owner_id: ownerId,
          description: description || "",
          ...(i === 0 && {
            blueSideTeam: blueSideTeam ?? 1,
            firstPick: firstPick ?? "blue",
          }),
        },
        { transaction },
      );
    }

    await transaction.commit();

    res.status(201).json(versusDraft);
  } catch (error) {
    if (transaction && !transaction.finished) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error(
          "Error rolling back versus draft creation:",
          rollbackError,
        );
      }
    }
    console.error("Error creating versus draft:", error);
    res.status(500).json({ error: "Failed to create versus draft" });
  }
});

// GET /api/versus-drafts/:id - Get versus draft with all games
router.get("/:id", optionalAuth, seriesIdParam, async (req, res) => {
  try {
    const versusDraft = await VersusDraft.findByPk(req.seriesId, {
      include: [
        {
          model: Draft,
          as: "Drafts",
        },
        {
          model: User,
          as: "owner",
          // No email: this route is public (optionalAuth), so anyone with
          // the link would see it, and the client never reads it.
          attributes: ["id", "name"],
        },
      ],
      order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
    });

    if (!versusDraft) {
      return res.status(404).json({ error: "Versus draft not found" });
    }

    res.json(versusDraft);
  } catch (error) {
    console.error("Error fetching versus draft:", error);
    res.status(500).json({ error: "Failed to fetch versus draft" });
  }
});

// GET /api/versus-drafts/:id/drafts - Get all drafts for a versus series
router.get("/:id/drafts", optionalAuth, seriesIdParam, async (req, res) => {
  try {
    const drafts = await Draft.findAll({
      where: { versus_draft_id: req.seriesId },
      order: [["seriesIndex", "ASC"]],
    });

    res.json(drafts);
  } catch (error) {
    console.error("Error fetching versus drafts:", error);
    res.status(500).json({ error: "Failed to fetch drafts" });
  }
});

// PUT /api/versus-drafts/:id - Update versus draft
router.put("/:id", authenticate, seriesIdParam, (req, res) =>
  // On the series' key: growth, shrink and delete of one series run one at a
  // time, so the games listed below are the series' games until the update
  // commits. Inside, hold every game's queue: tasks already running for them
  // (a lock, a Ready) finish first, so the started checks read settled rows,
  // and nothing new starts in them until the update is done.
  enqueueSeries(req.seriesId, async () => {
    let held;
    try {
      held = (
        await Draft.findAll({
          where: { versus_draft_id: req.seriesId },
          attributes: ["id"],
        })
      ).map((game) => game.id);
    } catch (error) {
      console.error("Error updating versus draft:", error);
      return res.status(500).json({ error: "Failed to update versus draft" });
    }
    await enqueueAll(held, () => updateSeries(req, res, held));
  }),
);

// The series update itself. Runs on the series' key, holding the queues of
// `held` (the series' games). Never throws: it answers every outcome itself.
async function updateSeries(req, res, held) {
  let transaction;

  try {
    transaction = await sequelize.transaction();
    const versusDraft = await VersusDraft.findByPk(req.seriesId, {
      transaction,
    });

    if (!versusDraft) {
      await transaction.rollback();
      return res.status(404).json({ error: "Versus draft not found" });
    }

    if (versusDraft.owner_id !== req.user.id) {
      await transaction.rollback();
      return res.status(403).json({ error: "Not authorized" });
    }

    const {
      name,
      description,
      competitive,
      icon,
      type,
      blueTeamName,
      redTeamName,
      length,
      disabledChampions,
    } = req.body;

    // Check if series has started (any picks made in first draft)
    const drafts = await versusDraft.getDrafts({
      order: [["seriesIndex", "ASC"]],
      transaction,
    });
    const hasStarted = hasGameStarted(drafts[0]);

    // Check if Game 2 has started (for type change validation)
    const game2HasStarted = hasGameStarted(
      drafts.find((d) => d.seriesIndex === 1),
    );

    // Validate type change - allowed until Game 2 starts
    if (type !== undefined && type !== versusDraft.type && game2HasStarted) {
      await transaction.rollback();
      return res.status(400).json({
        error: "Cannot change series type after Game 2 has started",
      });
    }

    // Against the stored length, not the games that are left: deleting one
    // game of a series (DELETE /api/drafts/:id) leaves the length as it was,
    // and the dialog resends that length with every edit.
    const lengthChanges = length !== undefined && length !== versusDraft.length;

    // A length change is refused once Game 1 has started (the dialog sends
    // the stored length with every edit, so an unchanged length passes).
    if (lengthChanges && hasStarted) {
      await transaction.rollback();
      return res.status(400).json({
        error: "Cannot change series length after Game 1 has started",
      });
    }

    // Games deleted by a shorter series: their state is freed after commit.
    let deletedIds = [];

    // Handle series length changes (only if series hasn't started). The
    // series' games become the ones numbered below the new length: create
    // the numbers no game has, delete the games at or past it.
    if (lengthChanges) {
      const seriesName = name || versusDraft.name;
      const taken = new Set(drafts.map((d) => d.seriesIndex));
      for (let index = 0; index < length; index++) {
        if (taken.has(index)) continue;
        await Draft.create(
          {
            name: `${seriesName} - Game ${index + 1}`,
            type: "versus",
            versus_draft_id: versusDraft.id,
            seriesIndex: index,
            owner_id: versusDraft.owner_id,
            description: "",
            picks: Array(20).fill(""),
            completed: false,
            winner: null,
          },
          { transaction },
        );
      }

      const draftsToDelete = drafts.filter((d) => d.seriesIndex >= length);
      if (draftsToDelete.length > 0) {
        // Every game is held: membership changes run on the series key.
        // A game that is not would have come from a path outside it: start
        // over rather than delete it unheld.
        if (draftsToDelete.some((draft) => !held.includes(draft.id))) {
          await transaction.rollback();
          return res.status(409).json({
            error: "The series changed while saving; please try again",
          });
        }

        // Read inside each game's queue: a lock or Ready queued before this
        // update has already landed. (`hasStarted` above was read there too.)
        for (const draft of draftsToDelete) {
          if (hasGameStarted(draft)) {
            await transaction.rollback();
            return res.status(400).json({
              error: `Cannot reduce series length - Game ${draft.seriesIndex + 1} has already started`,
            });
          }
        }

        // Delete exactly the games checked above.
        deletedIds = draftsToDelete.map((draft) => draft.id);
        await Draft.destroy({
          where: { id: deletedIds },
          transaction,
        });
      }
    }

    await versusDraft.update(
      {
        ...(name && { name }),
        ...(description !== undefined && { description }),
        ...(competitive !== undefined && { competitive }),
        ...(icon !== undefined && { icon }),
        ...(blueTeamName && { blueTeamName }),
        ...(redTeamName && { redTeamName }),
        // Type changes allowed until Game 2 starts, length/disabledChampions changes only before series starts
        ...(!game2HasStarted && type !== undefined && { type }),
        ...(!hasStarted && length !== undefined && { length }),
        ...(!hasStarted &&
          Array.isArray(disabledChampions) && { disabledChampions }),
      },
      { transaction },
    );

    await transaction.commit();

    // The deleted games' queues are still held: free their in-memory state
    // (and so their timers) before any later task can see it.
    for (const id of deletedIds) removeState(id);

    // Reload with drafts included for the response and socket broadcast
    const updatedVersusDraft = await VersusDraft.findByPk(versusDraft.id, {
      include: [{ model: Draft, as: "Drafts" }],
      order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
    });

    // Broadcast update to all connected participants
    socketService.emitToRoom(`versus:${versusDraft.id}`, "versusSeriesUpdate", {
      versusDraft: updatedVersusDraft.toJSON(),
    });

    res.json(updatedVersusDraft);
  } catch (error) {
    // Only an open transaction can roll back: after commit (or an early
    // return's rollback) a second rollback throws and escapes the handler.
    // A failing rollback is logged, not rethrown: a rejection here is
    // unhandled and exits the process.
    if (transaction && !transaction.finished) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error("Error rolling back versus draft update:", rollbackError);
      }
    }
    console.error("Error updating versus draft:", error);
    // A throw after the response went out must not answer twice.
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to update versus draft" });
    }
  }
}

// DELETE /api/versus-drafts/:id - Delete versus draft
router.delete("/:id", authenticate, seriesIdParam, async (req, res) => {
  try {
    // On the series' key, so no game is added or removed meanwhile. Games
    // cascade with the series: destroy it holding every game's queue, so
    // tasks already running for them finish first and tasks queued after
    // find no row. Their in-memory state (and timers) goes with them.
    const outcome = await enqueueSeries(req.seriesId, async () => {
      const versusDraft = await VersusDraft.findByPk(req.seriesId);
      if (!versusDraft) return 404;
      if (versusDraft.owner_id !== req.user.id) return 403;
      const games = (
        await Draft.findAll({
          where: { versus_draft_id: versusDraft.id },
          attributes: ["id"],
        })
      ).map((game) => game.id);
      await enqueueAll(games, async () => {
        await versusDraft.destroy();
        for (const id of games) removeState(id);
      });
      return 200;
    });
    if (outcome === 404) {
      return res.status(404).json({ error: "Versus draft not found" });
    }
    if (outcome === 403) {
      return res.status(403).json({ error: "Not authorized" });
    }

    res.json({ message: "Versus draft deleted successfully" });
  } catch (error) {
    console.error("Error deleting versus draft:", error);
    res.status(500).json({ error: "Failed to delete versus draft" });
  }
});

module.exports = router;
