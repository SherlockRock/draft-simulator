const express = require("express");
const router = express.Router();
const { TeamPoolSchema } = require("@draft-sim/shared-types");
const { protect } = require("../middleware/auth");
const sequelize = require("../config/database");
const NavigatorSession = require("../models/NavigatorSession");
const NavigatorDraft = require("../models/NavigatorDraft");
const NavigatorEvent = require("../models/NavigatorEvent");
const NavigatorSnapshot = require("../models/NavigatorSnapshot");

async function findSessionForUser(sessionId, userId, options = {}) {
  const session = await NavigatorSession.findByPk(sessionId, options);

  if (!session) {
    return { status: 404, payload: { error: "Navigator session not found" } };
  }

  if (session.user_id !== userId) {
    return { status: 403, payload: { error: "Not authorized" } };
  }

  return { session };
}

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Mirrors the NavigatorSession model's constraints so bad input is a 400
// rather than a not-null or validation error surfacing as a 500.
// NavigatorSession.name is VARCHAR(255).
const MAX_NAME_LENGTH = 255;

const CREATE_ENUMS = {
  draft_mode: ["standard", "fearless", "ironman"],
  series_length: [1, 3, 5, 7],
  side_swap_mode: ["auto", "manual"],
};

function validateCreateSession(body) {
  if (!isPlainObject(body)) return "Request body must be a JSON object";
  if (body.our_side === undefined || body.our_side === null) {
    return "our_side is required";
  }
  if (body.our_side !== "blue" && body.our_side !== "red") {
    return 'our_side must be "blue" or "red"';
  }
  if (body.name != null && typeof body.name !== "string") {
    return "name must be a string";
  }
  // Count code points, as Postgres VARCHAR does, not UTF-16 units.
  if (typeof body.name === "string" && [...body.name].length > MAX_NAME_LENGTH) {
    return `name must be at most ${MAX_NAME_LENGTH} characters`;
  }
  for (const [field, allowed] of Object.entries(CREATE_ENUMS)) {
    if (body[field] !== undefined && !allowed.includes(body[field])) {
      return `${field} must be one of ${allowed.join(", ")}`;
    }
  }
  // Same shapes the client validates on join (TeamPoolSchema), so a session
  // that saves here can also load.
  for (const field of ["blue_pool", "red_pool"]) {
    if (body[field] !== undefined && !TeamPoolSchema.safeParse(body[field]).success) {
      return `${field} must be a team pool ({ display, search })`;
    }
  }
  if (
    body.opponent_pool != null &&
    !(Array.isArray(body.opponent_pool) &&
      body.opponent_pool.every((c) => typeof c === "string"))
  ) {
    return "opponent_pool must be an array of champion names or null";
  }
  return null;
}

router.get("/", protect, async (req, res) => {
  try {
    const sessions = await NavigatorSession.findAll({
      where: { user_id: req.user.id },
      include: [
        {
          model: NavigatorDraft,
          attributes: ["id", "game_number", "status", "our_side_override"],
        },
      ],
      order: [["createdAt", "DESC"]],
    });

    res.json(sessions);
  } catch (error) {
    console.error("Error fetching navigator sessions:", error);
    res.status(500).json({ error: "Failed to fetch navigator sessions" });
  }
});

router.post("/", protect, async (req, res) => {
  try {
    const {
      name,
      our_side,
      blue_pool,
      red_pool,
      opponent_pool,
      draft_mode,
      series_length,
      side_swap_mode,
    } = req.body;

    const invalid = validateCreateSession(req.body);
    if (invalid) {
      return res.status(400).json({ error: invalid });
    }

    // A session is only meaningful with its game-1 draft, so create both in one
    // transaction. Without it, a failure after the session insert committed left
    // an orphaned draft-less session behind while the caller got a 500 — the
    // client showed "failed to create" and stayed put, yet the session appeared
    // on the dashboard.
    const createdSession = await sequelize.transaction(async (tx) => {
      const session = await NavigatorSession.create(
        {
          name,
          user_id: req.user.id,
          our_side,
          blue_pool,
          red_pool,
          opponent_pool,
          draft_mode,
          series_length,
          side_swap_mode,
        },
        { transaction: tx },
      );

      await NavigatorDraft.create(
        {
          session_id: session.id,
          game_number: 1,
        },
        { transaction: tx },
      );

      return NavigatorSession.findByPk(session.id, {
        include: [
          {
            model: NavigatorDraft,
            attributes: ["id", "game_number", "status", "our_side_override"],
          },
        ],
        order: [[NavigatorDraft, "game_number", "ASC"]],
        transaction: tx,
      });
    });

    res.status(201).json(createdSession);
  } catch (error) {
    console.error("Error creating navigator session:", error);
    res.status(500).json({ error: "Failed to create navigator session" });
  }
});

router.get("/:id", protect, async (req, res) => {
  try {
    const result = await findSessionForUser(req.params.id, req.user.id, {
      include: [
        {
          model: NavigatorDraft,
          include: [NavigatorEvent, NavigatorSnapshot],
        },
      ],
      order: [
        [NavigatorDraft, "game_number", "ASC"],
        [NavigatorDraft, NavigatorEvent, "createdAt", "ASC"],
        [NavigatorDraft, NavigatorSnapshot, "createdAt", "ASC"],
      ],
    });

    if (!result.session) {
      return res.status(result.status).json(result.payload);
    }

    res.json(result.session);
  } catch (error) {
    console.error("Error fetching navigator session:", error);
    res.status(500).json({ error: "Failed to fetch navigator session" });
  }
});

const CONFIG_FIELDS = new Set([
  "blue_pool",
  "red_pool",
  "draft_mode",
  "our_side",
]);

router.patch("/:id", protect, async (req, res) => {
  try {
    const result = await findSessionForUser(req.params.id, req.user.id);

    if (!result.session) {
      return res.status(result.status).json(result.payload);
    }

    const allowedFields = [
      "name",
      "our_side",
      "blue_pool",
      "red_pool",
      "opponent_pool",
      "draft_mode",
      "series_length",
      "side_swap_mode",
      "status",
    ];
    const seriesLockedFields = ["series_length", "side_swap_mode"];
    const isLocked = result.session.status !== "setup";

    let configChanged = false;
    for (const field of allowedFields) {
      if (!Object.prototype.hasOwnProperty.call(req.body, field)) continue;
      if (isLocked && seriesLockedFields.includes(field)) {
        return res
          .status(400)
          .json({ error: `Cannot modify ${field} after draft has started` });
      }
      const prev = result.session[field];
      const next = req.body[field];
      if (CONFIG_FIELDS.has(field) && JSON.stringify(prev) !== JSON.stringify(next)) {
        configChanged = true;
      }
      result.session[field] = next;
    }

    if (configChanged) {
      result.session.config_version = (result.session.config_version || 1) + 1;
    }

    await result.session.save();

    res.json(result.session);
  } catch (error) {
    console.error("Error updating navigator session:", error);
    res.status(500).json({ error: "Failed to update navigator session" });
  }
});

router.delete("/:id", protect, async (req, res) => {
  try {
    const result = await findSessionForUser(req.params.id, req.user.id);

    if (!result.session) {
      return res.status(result.status).json(result.payload);
    }

    await result.session.destroy();

    res.json({ success: true });
  } catch (error) {
    console.error("Error deleting navigator session:", error);
    res.status(500).json({ error: "Failed to delete navigator session" });
  }
});

module.exports = router;
