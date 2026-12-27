import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const sequelize = require("../../config/database");
const setupAssociations = require("../../models/associations");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../../models/Canvas");
const Draft = require("../../models/Draft");
const Pool = require("../../models/Pool");
const VersusDraft = require("../../models/VersusDraft");

if (!CanvasDraft.associations.Draft) setupAssociations(sequelize);

const EXPORT_MODELS = [
  UserCanvas,
  Canvas,
  CanvasDraft,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
  Draft,
  Pool,
  VersusDraft,
];

function buildApp() {
  const routePath = require.resolve("../../routes/users");
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use("/api/users", require("../../routes/users"));
  return app;
}

const createdAt = new Date("2026-08-12T00:00:00.000Z");
const champions = { top: ["Ornn"], jungle: [], mid: [], adc: [], support: [] };

// Two owned canvases (one with every kind of child, one empty) and two
// series (one with games, one without), as the flat per-table queries
// return them.
const fixtureRows = () => ({
  UserCanvas: [{ canvas_id: "c-full" }, { canvas_id: "c-empty" }],
  Canvas: [
    { id: "c-full", name: "Full", description: "d", icon: "i", createdAt },
    { id: "c-empty", name: "Empty", description: "", icon: "", createdAt },
  ],
  CanvasDraft: [
    {
      canvas_id: "c-full",
      positionX: 1.5,
      positionY: 2,
      group_id: "g-1",
      Draft: { id: "d-1", name: "Game 1", picks: ["Ahri"], lanes: { Ahri: "mid" } },
    },
    {
      canvas_id: "c-full",
      positionX: 3,
      positionY: 4,
      group_id: null,
      Draft: { id: "d-2", name: "Loose", picks: [], lanes: null },
    },
  ],
  CanvasGroup: [
    {
      canvas_id: "c-full",
      id: "g-1",
      name: "Series",
      type: "series",
      positionX: 0,
      positionY: 0,
      parent_group_id: null,
      width: null,
      height: 600,
      metadata: null,
    },
  ],
  CanvasAnnotation: [
    {
      canvas_id: "c-full",
      id: "a-1",
      positionX: 5,
      positionY: 6,
      width: 380,
      height: 120,
      text: "note",
      color: "amber",
      fontSize: "md",
      manualWidth: null,
      manualHeight: 200,
      group_id: "g-1",
    },
  ],
  CanvasPoolPlacement: [
    {
      canvas_id: "c-full",
      id: "p-1",
      positionX: 7,
      positionY: 8,
      Pool: { name: "Top pool", champions },
    },
  ],
  VersusDraft: [
    {
      id: "vs-1",
      name: "Scrim",
      length: 3,
      type: "fearless",
      blueTeamName: "Blue",
      redTeamName: "Red",
      createdAt,
    },
    {
      id: "vs-2",
      name: "Unplayed",
      length: 1,
      type: "standard",
      blueTeamName: "B",
      redTeamName: "R",
      createdAt,
    },
  ],
  Draft: [
    {
      versus_draft_id: "vs-1",
      id: "vd-2",
      name: "G2",
      picks: ["Vi"],
      lanes: null,
      seriesIndex: 1,
      winner: "red",
    },
    {
      versus_draft_id: "vs-1",
      id: "vd-1",
      name: "G1",
      picks: ["Jax"],
      lanes: { Jax: "top" },
      seriesIndex: null,
      winner: null,
    },
  ],
});

let rows;
let calls;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = {
      id: "u1",
      name: "Name",
      email: "u1@example.invalid",
      picture: null,
      display_name: null,
      createdAt,
    };
    next();
  });
  rows = fixtureRows();
  calls = [];
  for (const model of EXPORT_MODELS) {
    vi.spyOn(model, "findAll").mockImplementation(async (options) => {
      calls.push({ model, options });
      return rows[model.name] ?? [];
    });
  }
});

describe("GET /api/users/me/export", () => {
  it("groups each table's rows under the right canvas and series", async () => {
    const res = await request(buildApp()).get("/api/users/me/export");

    expect(res.status).toBe(200);
    const { exportedAt, ...body } = res.body;
    expect(typeof exportedAt).toBe("string");
    expect(body).toEqual({
      user: {
        name: "Name",
        email: "u1@example.invalid",
        picture: null,
        display_name: null,
        createdAt: createdAt.toISOString(),
      },
      canvases: [
        {
          id: "c-full",
          name: "Full",
          description: "d",
          icon: "i",
          createdAt: createdAt.toISOString(),
          drafts: [
            {
              id: "d-1",
              name: "Game 1",
              picks: ["Ahri"],
              lanes: { Ahri: "mid" },
              positionX: 1.5,
              positionY: 2,
              group_id: "g-1",
            },
            {
              id: "d-2",
              name: "Loose",
              picks: [],
              lanes: null,
              positionX: 3,
              positionY: 4,
              group_id: null,
            },
          ],
          groups: [
            {
              id: "g-1",
              name: "Series",
              type: "series",
              positionX: 0,
              positionY: 0,
              parent_group_id: null,
              width: null,
              height: 600,
              metadata: {},
            },
          ],
          annotations: [
            {
              id: "a-1",
              positionX: 5,
              positionY: 6,
              width: 380,
              height: 120,
              text: "note",
              color: "amber",
              fontSize: "md",
              manualWidth: null,
              manualHeight: 200,
              group_id: "g-1",
            },
          ],
          pools: [
            {
              id: "p-1",
              name: "Top pool",
              champions,
              positionX: 7,
              positionY: 8,
            },
          ],
        },
        {
          id: "c-empty",
          name: "Empty",
          description: "",
          icon: "",
          createdAt: createdAt.toISOString(),
          drafts: [],
          groups: [],
          annotations: [],
          pools: [],
        },
      ],
      versusSeries: [
        {
          id: "vs-1",
          name: "Scrim",
          seriesLength: 3,
          draftType: "fearless",
          blueTeamName: "Blue",
          redTeamName: "Red",
          createdAt: createdAt.toISOString(),
          drafts: [
            {
              id: "vd-2",
              name: "G2",
              picks: ["Vi"],
              lanes: null,
              gameNumber: 2,
              winner: "red",
            },
            {
              id: "vd-1",
              name: "G1",
              picks: ["Jax"],
              lanes: { Jax: "top" },
              gameNumber: 1,
              winner: null,
            },
          ],
        },
        {
          id: "vs-2",
          name: "Unplayed",
          seriesLength: 1,
          draftType: "standard",
          blueTeamName: "B",
          redTeamName: "R",
          createdAt: createdAt.toISOString(),
          drafts: [],
        },
      ],
    });
  });

  it("only reads canvases the user owns", async () => {
    await request(buildApp()).get("/api/users/me/export");

    const membership = calls.find((c) => c.model === UserCanvas);
    expect(membership.options.where).toEqual({
      user_id: "u1",
      permissions: "admin",
    });
    const canvasQuery = calls.find((c) => c.model === Canvas);
    expect(canvasQuery.options.where).toEqual({ id: ["c-full", "c-empty"] });
  });

  it("skips the child queries for an account with nothing to export", async () => {
    rows.UserCanvas = [];
    rows.VersusDraft = [];

    const res = await request(buildApp()).get("/api/users/me/export");

    expect(res.status).toBe(200);
    expect(res.body.canvases).toEqual([]);
    expect(res.body.versusSeries).toEqual([]);
    expect(calls.map((c) => c.model.name).sort()).toEqual([
      "UserCanvas",
      "VersusDraft",
    ]);
  });

  // Regression guard: sibling has-many includes in one query make Postgres
  // return the product of the child counts (600 drafts x 100 groups x 60
  // annotations = 3.6M rows), which ran the server out of memory. Every
  // query the export makes may join only to-one associations.
  it("never joins a to-many association into a query", async () => {
    await request(buildApp()).get("/api/users/me/export");

    expect(calls.length).toBeGreaterThan(0);
    const offending = [];
    const walk = (parent, includes = []) => {
      for (const include of includes) {
        const association = Object.values(parent.associations).find(
          (a) =>
            a.target === include.model &&
            (include.as === undefined || a.as === include.as),
        );
        if (!association || association.isMultiAssociation) {
          offending.push(`${parent.name} -> ${include.model?.name}`);
        }
        if (include.model) walk(include.model, include.include);
      }
    };
    for (const { model, options } of calls) walk(model, options?.include);

    expect(offending).toEqual([]);
  });
});
