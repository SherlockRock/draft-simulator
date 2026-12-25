const express = require("express");
const router = express.Router();
const { Op, literal } = require("sequelize");
const Draft = require("../models/Draft");
const { Canvas, UserCanvas } = require("../models/Canvas");
const VersusDraft = require("../models/VersusDraft");
const VersusParticipant = require("../models/VersusParticipant");
const NavigatorSession = require("../models/NavigatorSession");
const User = require("../models/User");
const { getUserFromRequest } = require("../middleware/auth");
const { mapNavigatorActivityRow } = require("../utils/navigatorActivity");

const getSortOrder = (sort, tableName = null) => {
  const nameCol = tableName ? `LOWER("${tableName}"."name")` : "LOWER(name)";
  switch (sort) {
    case "oldest":
      return [["updatedAt", "ASC"]];
    case "name_asc":
      return [
        [literal(nameCol), "ASC"],
        ["updatedAt", "DESC"],
      ];
    case "name_desc":
      return [
        [literal(nameCol), "DESC"],
        ["updatedAt", "DESC"],
      ];
    case "recent":
    default:
      return [["updatedAt", "DESC"]];
  }
};

router.get("/recent", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);

    if (!user) {
      return res.status(401).json({ error: "Not authorized, no user found" });
    }

    // Pagination parameters
    const page = parseInt(req.query.page) || 0;
    const pageSize = 12;
    const offset = page * pageSize;

    // Filter by resource type if provided
    const resourceType = req.query.resource_type; // 'canvas', 'versus', 'navigator', or undefined for all

    // Search and sort parameters
    const search = req.query.search || "";
    const sort = req.query.sort || "recent"; // recent, oldest, name_asc, name_desc

    // Fetch more items than needed to ensure proper pagination after sorting
    const fetchLimit = 50;

    // Get user's canvases if needed
    const canvases =
      resourceType && resourceType !== "canvas"
        ? []
        : await Canvas.findAll({
            where: {
              ...(search && { name: { [Op.iLike]: `%${search}%` } }),
            },
            include: [
              {
                model: User,
                where: { id: user.id },
                through: {
                  attributes: ["permissions"],
                },
                attributes: [],
                required: true,
              },
            ],
            order: getSortOrder(sort, "Canvas"),
            limit: fetchLimit,
            // One flat join instead of Sequelize's default "limit the parents
            // in a subquery". The default puts a correlated UserCanvases probe
            // inside a subquery over Canvases, so Postgres walked every canvas
            // in the database to find this user's 50. Flat is safe here
            // because the include is pinned to one user and UserCanvases' PK
            // is (user_id, canvas_id): each canvas joins at most one row, so
            // LIMIT counts canvases, not join rows.
            subQuery: false,
            attributes: [
              "id",
              "name",
              "description",
              "icon",
              "updatedAt",
              "createdAt",
            ],
          });

    // Get user's versus drafts if needed (owned OR participated in)
    let versusDrafts = [];
    if (!resourceType || resourceType === "versus") {
      // Get IDs of versus drafts where user is a participant
      const participatedVersusIds = await VersusParticipant.findAll({
        where: { user_id: user.id },
        attributes: ["versus_draft_id"],
        raw: true,
      }).then((rows) => rows.map((r) => r.versus_draft_id));

      // Get versus drafts where user is owner OR participant
      versusDrafts = await VersusDraft.findAll({
        where: {
          // Series authored inside a canvas are VersusDraft rows with origin
          // "manual". They belong to their canvas — they cannot host a live
          // session (see versusHandlers) and are reachable from the canvas —
          // so they stay out of activity views entirely. Excluded here in SQL
          // rather than after the fetch, because the route slices a fixed page
          // out of the merged result and post-filtering would shorten pages.
          origin: { [Op.ne]: "manual" },
          [Op.or]: [
            { owner_id: user.id },
            ...(participatedVersusIds.length > 0
              ? [{ id: { [Op.in]: participatedVersusIds } }]
              : []),
          ],
          ...(search && { name: { [Op.iLike]: `%${search}%` } }),
        },
        order: getSortOrder(sort),
        limit: fetchLimit,
        attributes: [
          "id",
          "name",
          "blueTeamName",
          "redTeamName",
          "description",
          "length",
          "competitive",
          "type",
          "origin",
          "disabledChampions",
          "updatedAt",
          "createdAt",
          "icon",
          "owner_id",
        ],
        include: [
          {
            model: Draft,
            as: "Drafts",
            attributes: ["picks"],
            order: [["seriesIndex", "ASC"]],
            limit: 1,
          },
        ],
      });
    }

    // Get user's navigator sessions if needed (owned by the requesting user)
    let navigatorSessions = [];
    if (!resourceType || resourceType === "navigator") {
      navigatorSessions = await NavigatorSession.findAll({
        where: {
          user_id: user.id,
          ...(search && { name: { [Op.iLike]: `%${search}%` } }),
        },
        attributes: ["id", "name", "user_id", "createdAt", "updatedAt"],
        order: getSortOrder(sort),
        limit: fetchLimit,
      });
    }

    // Transform canvases to activity format
    const canvasActivities = canvases.map((canvas) => ({
      resource_type: "canvas",
      resource_id: canvas.id,
      resource_name: canvas.name,
      description: canvas.description,
      icon: canvas.icon,
      timestamp: canvas.updatedAt,
      created_at: canvas.createdAt,
      is_owner: true, // We don't track canvas ownership separately
    }));

    // Transform versus drafts to activity format
    const versusActivities = versusDrafts.map((versus) => {
      const firstDraft = versus.Drafts?.[0];
      const hasStarted = firstDraft?.picks?.some((p) => p && p !== "") ?? false;
      return {
        resource_type: "versus",
        resource_id: versus.id,
        resource_name: versus.name,
        description: versus.description,
        blueTeamName: versus.blueTeamName,
        redTeamName: versus.redTeamName,
        length: versus.length,
        competitive: versus.competitive,
        type: versus.type,
        origin: versus.origin || "live",
        disabledChampions: versus.disabledChampions || [],
        hasStarted,
        timestamp: versus.updatedAt,
        created_at: versus.createdAt,
        icon: versus.icon,
        is_owner: versus.owner_id === user.id,
      };
    });

    // Transform navigator sessions to activity format
    const navigatorActivities = navigatorSessions.map((session) =>
      mapNavigatorActivityRow(session, user.id),
    );

    // Combine and sort
    const allActivities = [
      ...canvasActivities,
      ...versusActivities,
      ...navigatorActivities,
    ];

    // Sort combined results (case-insensitive for name sorting)
    if (sort === "name_asc") {
      allActivities.sort((a, b) => {
        const nameCompare = a.resource_name.localeCompare(
          b.resource_name,
          undefined,
          { sensitivity: "base" },
        );
        if (nameCompare !== 0) return nameCompare;
        return new Date(b.timestamp) - new Date(a.timestamp);
      });
    } else if (sort === "name_desc") {
      allActivities.sort((a, b) => {
        const nameCompare = b.resource_name.localeCompare(
          a.resource_name,
          undefined,
          { sensitivity: "base" },
        );
        if (nameCompare !== 0) return nameCompare;
        return new Date(b.timestamp) - new Date(a.timestamp);
      });
    } else if (sort === "oldest") {
      allActivities.sort(
        (a, b) => new Date(a.timestamp) - new Date(b.timestamp),
      );
    } else {
      // recent (default)
      allActivities.sort(
        (a, b) => new Date(b.timestamp) - new Date(a.timestamp),
      );
    }
    // Paginate the results
    const paginatedActivities = allActivities.slice(offset, offset + pageSize);
    const hasMore = offset + pageSize < allActivities.length;

    res.json({
      activities: paginatedActivities,
      hasMore,
      nextPage: hasMore ? page + 1 : null,
    });
  } catch (error) {
    console.error("Error fetching recent activity:", error);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
