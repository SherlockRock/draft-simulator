import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const { UserCanvas } = require("../../models/Canvas");
const { installJsonBodyParsing } = require("../../middleware/jsonBody");
const championData = require("../../../frontend/src/data/champions.json");

/**
 * Small-fixes item 12: express.json()'s default 100 KB limit 413'd real
 * imports (a canvas JSON import of ~420 drafts, a 362 KB account export).
 * The app is built the way index.js builds it (installJsonBodyParsing, then
 * the real routers), so these tests also prove the larger route-scoped limit
 * actually runs instead of the small global parser answering first.
 */

function freshRouter(relPath) {
  const resolved = require.resolve(relPath);
  delete require.cache[resolved];
  return require(relPath);
}

function buildApp() {
  const app = express();
  installJsonBodyParsing(app);
  app.use("/api/users", freshRouter("../../routes/users"));
  app.use("/api/canvas", freshRouter("../../routes/canvas"));
  return app;
}

const CHAMPS = championData.champions.map((c) => c.id);
const LANES = ["top", "jungle", "mid", "bot", "support"];
const picksFor = (n) =>
  Array.from({ length: 20 }, (_, i) => CHAMPS[((n * 20 + i) * 37) % CHAMPS.length]);
const lanesFor = (picks) =>
  Object.fromEntries(picks.slice(10).map((c, i) => [c, LANES[i % 5]]));

/** A schema-valid account export holding `n` canvas drafts. */
function accountExportBody(n) {
  const drafts = Array.from({ length: n }, (_, i) => {
    const picks = picksFor(i);
    return {
      id: randomUUID(),
      name: `Scrim vs Team ${i} G${(i % 5) + 1}`,
      picks,
      lanes: lanesFor(picks),
      positionX: 1234.5 + i,
      positionY: -567.25 + i,
      group_id: null,
    };
  });
  return {
    exportData: {
      exportedAt: "2026-12-28T00:00:00.000Z",
      user: { name: "Tester" },
      canvases: [{ id: "c-big", name: "Big", drafts, groups: [], annotations: [], pools: [] }],
      versusSeries: [],
    },
    // Nothing selected: the route answers 400 "Select at least one ..." right
    // after the body has been parsed and fully schema-validated, without
    // touching the database.
    options: {
      canvasIds: [],
      versusSeriesIds: [],
      dedupeStrategy: "skip",
      canvasImportMode: "new_canvases",
    },
  };
}

/** A schema-valid canvas JSON import holding `n` drafts. */
function canvasJsonBody(n) {
  return {
    data: {
      drafts: Array.from({ length: n }, (_, i) => ({
        name: `Scrim vs Team ${i} G${(i % 5) + 1}`,
        picks: picksFor(i),
        positionX: 100 + i,
        positionY: 200 + i,
        team1Name: "Team Alpha",
        team2Name: "Team Beta",
      })),
      versusSeries: [],
    },
    options: { dedupeStrategy: "skip" },
  };
}

const bytes = (body) => Buffer.byteLength(JSON.stringify(body));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  // No canvas access: routes that get past body parsing and validation stop
  // at the access check with 403, before any other database work.
  vi.spyOn(UserCanvas, "findOne").mockResolvedValue(null);
});

describe("JSON body limits", () => {
  it("accepts a 362 KB account export on POST /api/users/me/import", async () => {
    // ~770 drafts with lanes is the 362 KB export the browser sweep saw 413.
    const body = accountExportBody(770);
    expect(bytes(body)).toBeGreaterThan(362 * 1024);

    const res = await request(buildApp()).post("/api/users/me/import").send(body);

    expect(res.status).not.toBe(413);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Select at least one canvas or series to import");
  });

  it("accepts a large canvas JSON import (~3,000 drafts) on /api/users/me/import/canvas/:id", async () => {
    const body = canvasJsonBody(3000);
    expect(bytes(body)).toBeGreaterThan(800 * 1024);

    const res = await request(buildApp())
      .post("/api/users/me/import/canvas/c-1")
      .send(body);

    // 403 comes from the canvas access check, which runs only after the body
    // parsed and passed CanvasJsonImportRequestSchema.
    expect(res.status).not.toBe(413);
    expect(res.status).toBe(403);
    expect(UserCanvas.findOne).toHaveBeenCalled();
  });

  it("accepts a bulk draft-positions save for ~2,000 drafts", async () => {
    const positions = Array.from({ length: 2000 }, (_, i) => ({
      draft_id: randomUUID(),
      positionX: 1234.5 + i,
      positionY: -567.25,
      group_id: randomUUID(),
    }));
    expect(bytes({ positions })).toBeGreaterThan(200 * 1024);

    const res = await request(buildApp())
      .put("/api/canvas/c-1/draft-positions")
      .send({ positions });

    expect(res.status).not.toBe(413);
    expect(res.status).toBe(403);
  });

  // Review of #40: Express routes an extra slash right after a router's
  // mount path to the same handler, so the larger limit must follow it.
  it.each([
    ["post", "/api/users//me/import", () => accountExportBody(770)],
    ["post", "/api/users//me/import/canvas/c-1", () => canvasJsonBody(3000)],
  ])("keeps the import limit on %s %s", async (method, path, makeBody) => {
    const res = await request(buildApp())[method](path).send(makeBody());
    expect(res.status).not.toBe(413);
  });

  it("keeps the positions limit on PUT /api/canvas//:id/draft-positions", async () => {
    const positions = Array.from({ length: 2000 }, (_, i) => ({
      draft_id: randomUUID(),
      positionX: 1234.5 + i,
      positionY: -567.25,
      group_id: randomUUID(),
    }));
    const res = await request(buildApp())
      .put("/api/canvas//c-1/draft-positions")
      .send({ positions });
    expect(res.status).not.toBe(413);
  });

  it("still rejects a >100 KB body on a non-import route with a JSON 413", async () => {
    const res = await request(buildApp())
      .patch("/api/users/me")
      .send({ displayName: "Tester", padding: "x".repeat(150 * 1024) });

    expect(res.status).toBe(413);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: "Request body too large (max 100 KB)" });
  });

  it("does not give the import limit to a non-import route under the same prefix", async () => {
    // The canvas JSON import path takes a canvas id; another method on it, or
    // a sibling path, keeps the small default.
    const res = await request(buildApp())
      .post("/api/canvas/c-1/import/draft")
      .send({ draftId: "d-1", padding: "x".repeat(150 * 1024) });

    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: "Request body too large (max 100 KB)" });
  });

  it("answers an over-limit import with a clear JSON error", async () => {
    const res = await request(buildApp())
      .post("/api/users/me/import")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ exportData: { pad: "x".repeat(11 * 1024 * 1024) } }));

    expect(res.status).toBe(413);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: "Import too large (max 10 MB)" });
  });
});
