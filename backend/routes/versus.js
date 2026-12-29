const express = require("express");
const router = express.Router();
const VersusDraft = require("../models/VersusDraft");
const Draft = require("../models/Draft");
const User = require("../models/User");
const { authenticate, optionalAuth } = require("../middleware/auth");
const socketService = require("../middleware/socketService");
const sequelize = require("../config/database");
const { Op } = require("sequelize");
const { removeState } = require("../services/versusStateManager");
const { enqueue } = require("../services/versusDraftQueue");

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

    // Create versus draft
    const versusDraft = await VersusDraft.create({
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
    });

    // Create series drafts
    const draftPromises = [];
    for (let i = 0; i < versusDraft.length; i++) {
      draftPromises.push(
        Draft.create({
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
        }),
      );
    }

    await Promise.all(draftPromises);

    res.status(201).json(versusDraft);
  } catch (error) {
    console.error("Error creating versus draft:", error);
    res.status(500).json({ error: "Failed to create versus draft" });
  }
});

// GET /api/versus-drafts/:id - Get versus draft with all games
router.get("/:id", optionalAuth, async (req, res) => {
  try {
    const versusDraft = await VersusDraft.findByPk(req.params.id, {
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
router.get("/:id/drafts", optionalAuth, async (req, res) => {
  try {
    const drafts = await Draft.findAll({
      where: { versus_draft_id: req.params.id },
      order: [["seriesIndex", "ASC"]],
    });

    res.json(drafts);
  } catch (error) {
    console.error("Error fetching versus drafts:", error);
    res.status(500).json({ error: "Failed to fetch drafts" });
  }
});

// PUT /api/versus-drafts/:id - Update versus draft
router.put("/:id", authenticate, async (req, res) => {
  let transaction;

  try {
    transaction = await sequelize.transaction();
    const versusDraft = await VersusDraft.findByPk(req.params.id, {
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
    const firstDraft = drafts[0];
    const hasStarted =
      firstDraft &&
      firstDraft.picks &&
      firstDraft.picks.some((p) => p && p !== "");

    // Check if Game 2 has started (for type change validation)
    const game2 = drafts.find((d) => d.seriesIndex === 1);
    const game2HasStarted =
      game2 && game2.picks && game2.picks.some((p) => p && p !== "");

    // Validate type change - allowed until Game 2 starts
    if (type !== undefined && type !== versusDraft.type && game2HasStarted) {
      await transaction.rollback();
      return res.status(400).json({
        error: "Cannot change series type after Game 2 has started",
      });
    }

    // Handle series length changes (only if series hasn't started)
    if (!hasStarted && length !== undefined && length !== drafts.length) {
      const delta = length - drafts.length;

      if (delta > 0) {
        // Increasing length - create new drafts
        const newDraftPromises = [];
        const seriesName = name || versusDraft.name;
        const draftType = type || versusDraft.type || "standard";

        for (let i = 0; i < delta; i++) {
          const newSeriesIndex = drafts.length + i;
          newDraftPromises.push(
            Draft.create(
              {
                name: `${seriesName} - Game ${newSeriesIndex + 1}`,
                type: "versus",
                versus_draft_id: versusDraft.id,
                seriesIndex: newSeriesIndex,
                owner_id: versusDraft.owner_id,
                description: "",
                picks: Array(20).fill(""),
                completed: false,
                winner: null,
              },
              { transaction },
            ),
          );
        }
        await Promise.all(newDraftPromises);
      } else {
        // Decreasing length - check and delete drafts
        const draftsToDelete = drafts.filter((d) => d.seriesIndex >= length);

        // Check if any drafts to delete have picks
        for (const draft of draftsToDelete) {
          const hasPicks =
            draft.picks && draft.picks.some((p) => p && p !== "");
          if (hasPicks) {
            await transaction.rollback();
            return res.status(400).json({
              error: `Cannot reduce series length - Game ${draft.seriesIndex + 1} has already started`,
            });
          }
        }

        // Delete the drafts
        await Draft.destroy({
          where: {
            versus_draft_id: versusDraft.id,
            seriesIndex: { [Op.gte]: length },
          },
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
});

// DELETE /api/versus-drafts/:id - Delete versus draft
router.delete("/:id", authenticate, async (req, res) => {
  try {
    const versusDraft = await VersusDraft.findByPk(req.params.id);

    if (!versusDraft) {
      return res.status(404).json({ error: "Versus draft not found" });
    }

    if (versusDraft.owner_id !== req.user.id) {
      return res.status(403).json({ error: "Not authorized" });
    }

    const games = await Draft.findAll({
      where: { versus_draft_id: versusDraft.id },
      attributes: ["id"],
    });
    await versusDraft.destroy();
    // Games cascade with the series; free their in-memory draft state too,
    // on each draft's queue (after any task already running for it).
    await Promise.all(
      games.map((game) => enqueue(game.id, () => removeState(game.id))),
    );

    res.json({ message: "Versus draft deleted successfully" });
  } catch (error) {
    console.error("Error deleting versus draft:", error);
    res.status(500).json({ error: "Failed to delete versus draft" });
  }
});

module.exports = router;
