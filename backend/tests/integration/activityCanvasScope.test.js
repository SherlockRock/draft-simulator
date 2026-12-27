import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const sequelize = require("../../config/database");
const setupAssociations = require("../../models/associations");
const auth = require("../../middleware/auth");
const User = require("../../models/User");
const { Canvas, UserCanvas } = require("../../models/Canvas");

if (!Canvas.associations.Users) setupAssociations(sequelize);

/**
 * The activity canvas query runs as one flat join with LIMIT 50. That is
 * only correct if LIMIT counts canvases, not join rows: this fixture gives
 * the user more than 50 canvases, each shared with several other members,
 * plus canvases where the user is only a viewer, and checks that a full
 * canvas listing is exactly the 50 most recent, distinct and in order.
 *
 * Needs a real Postgres: RUN_DB_TESTS=1 pnpm vitest run tests/integration
 */
const run = process.env.RUN_DB_TESTS === "1" ? describe : describe.skip;

const OWNED = 60;
const VIEWING = 10;
const MEMBERS = 5;

run("activity canvas listing with many shared canvases", () => {
  const userId = randomUUID();
  const memberIds = Array.from({ length: MEMBERS }, () => randomUUID());
  const ownedIds = Array.from({ length: OWNED }, () => randomUUID());
  const viewingIds = Array.from({ length: VIEWING }, () => randomUUID());
  const strangerCanvasId = randomUUID();
  const allCanvasIds = [...ownedIds, ...viewingIds, strangerCanvasId];
  // Most recent first, one minute apart, so the expected order is exact.
  const base = Date.UTC(2026, 11, 1);
  const updatedAt = new Map(
    [...ownedIds, ...viewingIds].map((id, i) => [id, new Date(base - i * 60000)]),
  );

  beforeAll(async () => {
    await User.bulkCreate(
      [userId, ...memberIds].map((id) => ({
        id,
        name: "activity-test",
        email: `activity-${id}@example.invalid`,
      })),
    );
    // Interleave owned and viewed canvases in time; "Scrim" on every third.
    await Canvas.bulkCreate(
      [...ownedIds, ...viewingIds].map((id, i) => ({
        id,
        name: i % 3 === 0 ? `Scrim ${i}` : `Board ${i}`,
        updatedAt: updatedAt.get(id),
      })),
      { silent: true },
    );
    await Canvas.create({ id: strangerCanvasId, name: "Scrim stranger" });
    await UserCanvas.bulkCreate([
      ...ownedIds.map((canvas_id) => ({ user_id: userId, canvas_id, permissions: "admin" })),
      ...viewingIds.map((canvas_id) => ({ user_id: userId, canvas_id, permissions: "view" })),
      ...[...ownedIds, ...viewingIds].flatMap((canvas_id) =>
        memberIds.map((user_id) => ({ user_id, canvas_id, permissions: "edit" })),
      ),
      { user_id: memberIds[0], canvas_id: strangerCanvasId, permissions: "admin" },
    ]);
  }, 60000);

  afterAll(async () => {
    await UserCanvas.destroy({ where: { canvas_id: allCanvasIds } });
    await Canvas.destroy({ where: { id: allCanvasIds } });
    await User.destroy({ where: { id: [userId, ...memberIds] } });
    await sequelize.close();
  });

  async function listCanvases(query) {
    vi.restoreAllMocks();
    vi.spyOn(auth, "getUserFromRequest").mockResolvedValue({ id: userId });
    const sql = [];
    const findAll = Canvas.findAll.bind(Canvas);
    vi.spyOn(Canvas, "findAll").mockImplementation((options) =>
      findAll({ ...options, logging: (statement) => sql.push(statement) }),
    );
    const routePath = require.resolve("../../routes/activity");
    delete require.cache[routePath];
    const app = express();
    app.use("/api/activity", require("../../routes/activity"));

    const items = [];
    for (let page = 0; page < 10; page++) {
      const res = await request(app)
        .get("/api/activity/recent")
        .query({ resource_type: "canvas", page, ...query });
      expect(res.status).toBe(200);
      items.push(...res.body.activities);
      if (!res.body.hasMore) break;
    }
    return { ids: items.map((a) => a.resource_id), sql };
  }

  it("returns exactly the 50 most recent canvases, once each, in order", async () => {
    const { ids, sql } = await listCanvases({});

    const expected = [...updatedAt.keys()].slice(0, 50);
    expect(ids).toHaveLength(50);
    expect(new Set(ids).size).toBe(50);
    expect(ids).toEqual(expected);
    expect(ids).not.toContain(strangerCanvasId);

    // The old plan limited the parents in a subquery with a correlated
    // membership probe, scanning every canvas in the database.
    expect(sql.join("\n")).not.toMatch(/LIMIT 1 \) IS NOT NULL/);
  });

  it("applies the search before the limit", async () => {
    const { ids } = await listCanvases({ search: "scrim" });

    const expected = [...updatedAt.keys()].filter((_, i) => i % 3 === 0);
    expect(ids).toEqual(expected);
    expect(ids).not.toContain(strangerCanvasId);
  });

  it("orders by name with the flat join too", async () => {
    const { ids } = await listCanvases({ sort: "name_asc" });

    const byName = [...updatedAt.keys()]
      .map((id, i) => ({ id, name: (i % 3 === 0 ? `Scrim ${i}` : `Board ${i}`).toLowerCase() }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .slice(0, 50)
      .map((c) => c.id);
    expect(new Set(ids).size).toBe(50);
    expect([...ids].sort()).toEqual([...byName].sort());
  });
});
