import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const sequelize = require("../../config/database");
const NavigatorSession = require("../../models/NavigatorSession");
const NavigatorDraft = require("../../models/NavigatorDraft");

function buildApp() {
  const routePath = require.resolve("../../routes/navigator");
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use("/api/navigator", require("../../routes/navigator"));
  return app;
}

const SESSION = { id: "44444444-4444-4444-8444-444444444444" };

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(sequelize, "transaction").mockImplementation((fn) => fn({}));
  // What Postgres does with a missing our_side: a not-null violation.
  vi.spyOn(NavigatorSession, "create").mockImplementation(async (values) => {
    if (values.our_side == null) {
      throw new Error(
        'null value in column "our_side" violates not-null constraint',
      );
    }
    return SESSION;
  });
  vi.spyOn(NavigatorDraft, "create").mockResolvedValue({ id: "d1" });
  vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(SESSION);
});

describe("POST /api/navigator input validation", () => {
  it("answers 400 without our_side and creates nothing", async () => {
    const res = await request(buildApp())
      .post("/api/navigator")
      .send({ name: "Scrim" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/our_side/);
    expect(NavigatorSession.create).not.toHaveBeenCalled();
  });

  it.each([
    ["our_side", { our_side: "green" }],
    ["draft_mode", { our_side: "blue", draft_mode: "chaos" }],
    ["series_length", { our_side: "blue", series_length: 2 }],
    ["side_swap_mode", { our_side: "red", side_swap_mode: "sometimes" }],
    ["name", { our_side: "red", name: 42 }],
    ["blue_pool", { our_side: "red", blue_pool: "x" }],
  ])("answers 400 for a bad %s", async (field, body) => {
    const res = await request(buildApp()).post("/api/navigator").send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(new RegExp(field));
    expect(NavigatorSession.create).not.toHaveBeenCalled();
  });

  // Review of #39: pools must match the shared schemas the client uses
  // (TeamPoolSchema for blue/red, string[] | null for opponent_pool).
  const POOL = {
    display: { top: ["Garen"], jungle: [], mid: ["Ahri"], adc: [], support: [] },
    search: ["Garen", "Ahri"],
  };

  it.each([
    ["blue_pool", { our_side: "blue", blue_pool: {} }],
    ["red_pool", { our_side: "blue", red_pool: { display: {}, search: "x" } }],
    ["opponent_pool", { our_side: "blue", opponent_pool: {} }],
    ["opponent_pool", { our_side: "blue", opponent_pool: ["Ahri", 3] }],
    ["name", { our_side: "blue", name: "n".repeat(256) }],
    ["name", { our_side: "blue", name: "😀".repeat(256) }],
  ])("answers 400 for a malformed %s", async (field, body) => {
    const res = await request(buildApp()).post("/api/navigator").send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(new RegExp(field));
    expect(NavigatorSession.create).not.toHaveBeenCalled();
  });

  it.each([
    ["schema-shaped team pools", { blue_pool: POOL, red_pool: POOL }],
    ["an opponent pool of names", { opponent_pool: ["Ahri", "Zed"] }],
    ["a null opponent pool", { opponent_pool: null }],
    ["a 255-character name", { name: "n".repeat(255) }],
    // Postgres VARCHAR counts characters; JS .length counts UTF-16 units.
    ["a 255-character name of astral characters", { name: "😀".repeat(255) }],
  ])("accepts %s", async (_label, extra) => {
    const res = await request(buildApp())
      .post("/api/navigator")
      .send({ our_side: "red", ...extra });
    expect(res.status).toBe(201);
    expect(NavigatorSession.create).toHaveBeenCalledTimes(1);
  });

  it("still creates a session from valid input", async () => {
    const res = await request(buildApp()).post("/api/navigator").send({
      name: "Scrim",
      our_side: "blue",
      draft_mode: "fearless",
      series_length: 3,
      side_swap_mode: "manual",
    });
    expect(res.status).toBe(201);
    expect(NavigatorSession.create).toHaveBeenCalledTimes(1);
  });
});
