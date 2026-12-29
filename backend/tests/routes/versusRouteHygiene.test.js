import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const sequelize = require("../../config/database");
const setupAssociations = require("../../models/associations");
const VersusDraft = require("../../models/VersusDraft");
const Draft = require("../../models/Draft");
const socketService = require("../../middleware/socketService");

/**
 * Small-fixes items 1 (c01-003) and 2 (c01-012) in routes/versus.js:
 * - GET /:id is public (optionalAuth), so it must not select the owner's email.
 * - PUT /:id must never roll back a transaction that has already committed,
 *   and every early return rolls back exactly once.
 */

function buildApp(before) {
  // The route destructures the middleware at load, so re-require it after
  // the spies are installed.
  const routePath = require.resolve("../../routes/versus");
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  if (before) app.use(before);
  app.use("/api/versus-drafts", require("../../routes/versus"));
  return app;
}

// Mirrors Sequelize: `finished` is set once the transaction commits or rolls
// back, and rolling back a finished transaction throws.
function fakeTransaction() {
  const tx = {
    finished: undefined,
    commit: vi.fn(async () => {
      tx.finished = "commit";
    }),
    rollback: vi.fn(async () => {
      if (tx.finished) {
        throw new Error(
          `Transaction cannot be rolled back because it has been finished with state: ${tx.finished}`,
        );
      }
      tx.finished = "rollback";
    }),
  };
  return tx;
}

function fakeVersusDraft(overrides = {}) {
  return {
    id: VD,
    owner_id: "u-1",
    name: "Series",
    type: "standard",
    getDrafts: vi.fn(async () => []),
    update: vi.fn(async () => {}),
    ...overrides,
  };
}

let associated = false;
let unhandled;
const onUnhandled = (reason) => unhandled.push(reason);

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "authenticate").mockImplementation((req, _res, next) => {
    req.user = { id: "u-1" };
    next();
  });
  vi.spyOn(auth, "optionalAuth").mockImplementation((req, _res, next) => {
    req.user = null;
    next();
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  if (!associated) {
    setupAssociations();
    associated = true;
  }
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
});

afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
});

const PUT_TIMEOUT_MS = 2000;
// Series ids are UUIDs: the routes refuse any other id (utils/draftId).
const VD = "0d000000-0000-4000-8000-000000000001";

describe("GET /api/versus-drafts/:id (public)", () => {
  it("does not select the owner's email for an unauthenticated request", async () => {
    const query = vi.spyOn(sequelize, "query").mockResolvedValue(null);

    const res = await request(buildApp()).get(`/api/versus-drafts/${VD}`);

    expect(res.status).toBe(404);
    expect(query).toHaveBeenCalledTimes(1);
    const sql = query.mock.calls[0][0];
    expect(sql).toMatch(/LEFT OUTER JOIN "Users" AS "owner"/);
    expect(sql).toMatch(/"owner"\."name"/);
    expect(sql).not.toMatch(/"owner"\."email"/);
  });

  it("returns no owner.email in the response body", async () => {
    const findByPk = vi.spyOn(VersusDraft, "findByPk");
    findByPk.mockImplementation(async (_id, options) => {
      const ownerInclude = options.include.find((i) => i.as === "owner");
      const fullOwner = { id: "u-1", name: "Owner", email: "o@example.com" };
      const owner = Object.fromEntries(
        ownerInclude.attributes.map((a) => [a, fullOwner[a]]),
      );
      return { id: VD, Drafts: [], owner };
    });

    const res = await request(buildApp()).get(`/api/versus-drafts/${VD}`);

    expect(res.status).toBe(200);
    expect(res.body.owner).toEqual({ id: "u-1", name: "Owner" });
    expect(res.body.owner).not.toHaveProperty("email");
  });
});

describe("PUT /api/versus-drafts/:id transaction handling", () => {
  // Every PUT first lists the series' games (to hold their queues).
  beforeEach(() => {
    vi.spyOn(Draft, "findAll").mockResolvedValue([]);
  });

  it("does not roll back after commit when the post-commit reload throws", async () => {
    const tx = fakeTransaction();
    vi.spyOn(sequelize, "transaction").mockResolvedValue(tx);
    const findByPk = vi.spyOn(VersusDraft, "findByPk");
    findByPk.mockResolvedValueOnce(fakeVersusDraft());
    findByPk.mockRejectedValueOnce(new Error("reload failed"));

    const res = await request(buildApp())
      .put(`/api/versus-drafts/${VD}`)
      .send({ name: "Renamed" })
      .timeout(PUT_TIMEOUT_MS);

    expect(res.status).toBe(500);
    expect(tx.commit).toHaveBeenCalledTimes(1);
    expect(tx.rollback).not.toHaveBeenCalled();
    expect(unhandled).toEqual([]);
  });

  it("does not roll back after commit when the broadcast throws", async () => {
    const tx = fakeTransaction();
    vi.spyOn(sequelize, "transaction").mockResolvedValue(tx);
    const findByPk = vi.spyOn(VersusDraft, "findByPk");
    findByPk.mockResolvedValueOnce(fakeVersusDraft());
    findByPk.mockResolvedValueOnce({ id: VD, toJSON: () => ({}) });
    vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {
      throw new Error("emit failed");
    });

    const res = await request(buildApp())
      .put(`/api/versus-drafts/${VD}`)
      .send({ name: "Renamed" })
      .timeout(PUT_TIMEOUT_MS);

    expect(res.status).toBe(500);
    expect(tx.rollback).not.toHaveBeenCalled();
    expect(unhandled).toEqual([]);
  });

  it("answers 500 when opening the transaction fails", async () => {
    vi.spyOn(sequelize, "transaction").mockRejectedValue(
      new Error("pool exhausted"),
    );

    const res = await request(buildApp())
      .put(`/api/versus-drafts/${VD}`)
      .send({ name: "Renamed" })
      .timeout(PUT_TIMEOUT_MS);

    expect(res.status).toBe(500);
    expect(unhandled).toEqual([]);
  });

  it("rolls back exactly once when an update fails before commit", async () => {
    const tx = fakeTransaction();
    vi.spyOn(sequelize, "transaction").mockResolvedValue(tx);
    vi.spyOn(VersusDraft, "findByPk").mockResolvedValueOnce(
      fakeVersusDraft({
        update: vi.fn(async () => {
          throw new Error("update failed");
        }),
      }),
    );

    const res = await request(buildApp())
      .put(`/api/versus-drafts/${VD}`)
      .send({ name: "Renamed" })
      .timeout(PUT_TIMEOUT_MS);

    expect(res.status).toBe(500);
    expect(tx.commit).not.toHaveBeenCalled();
    expect(tx.rollback).toHaveBeenCalledTimes(1);
  });

  // Review of #32: a rejecting rollback must not escape the catch.
  it("answers 500 without an unhandled rejection when rollback itself fails", async () => {
    const tx = fakeTransaction();
    tx.rollback.mockRejectedValue(new Error("connection lost"));
    vi.spyOn(sequelize, "transaction").mockResolvedValue(tx);
    vi.spyOn(VersusDraft, "findByPk").mockResolvedValueOnce(
      fakeVersusDraft({
        update: vi.fn(async () => {
          throw new Error("update failed");
        }),
      }),
    );

    const res = await request(buildApp())
      .put(`/api/versus-drafts/${VD}`)
      .send({ name: "Renamed" })
      .timeout(PUT_TIMEOUT_MS);

    expect(res.status).toBe(500);
    expect(tx.rollback).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
  });

  // Review of #32: a throw after the response went out must not make the
  // catch answer twice (ERR_HTTP_HEADERS_SENT escapes the handler).
  it("does not answer twice when a throw follows a sent response", async () => {
    const tx = fakeTransaction();
    vi.spyOn(sequelize, "transaction").mockResolvedValue(tx);
    vi.spyOn(VersusDraft, "findByPk").mockResolvedValueOnce(null);
    // Send the 404, then throw, as if code after res.json failed.
    const throwAfterFirstSend = (_req, res, next) => {
      const json = res.json.bind(res);
      let sent = false;
      res.json = (body) => {
        if (sent) return json(body);
        sent = true;
        json(body);
        throw new Error("after send");
      };
      next();
    };

    const res = await request(buildApp(throwAfterFirstSend))
      .put(`/api/versus-drafts/${VD}`)
      .send({})
      .timeout(PUT_TIMEOUT_MS);

    expect(res.status).toBe(404);
    expect(tx.rollback).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
  });

  const started = { id: "g2", seriesIndex: 1, picks: ["Ahri"] };
  it.each([
    ["404 when missing", null, {}, 404],
    ["403 for a non-owner", fakeVersusDraft({ owner_id: "u-2" }), {}, 403],
    [
      "400 for a type change after Game 2 started",
      fakeVersusDraft({
        getDrafts: vi.fn(async () => [{ seriesIndex: 0, picks: [] }, started]),
      }),
      { type: "fearless" },
      400,
    ],
    [
      "400 for shrinking past a started game",
      fakeVersusDraft({
        getDrafts: vi.fn(async () => [
          { id: "g1", seriesIndex: 0, picks: [] },
          started,
        ]),
      }),
      { length: 1 },
      400,
    ],
  ])(
    "rolls back exactly once on early return: %s",
    async (_label, draft, body, status) => {
      const tx = fakeTransaction();
      vi.spyOn(sequelize, "transaction").mockResolvedValue(tx);
      vi.spyOn(VersusDraft, "findByPk").mockResolvedValueOnce(draft);
      // Every PUT first lists the series' games (to hold their queues).
      vi.spyOn(Draft, "findAll").mockResolvedValue([
        { id: "g1", seriesIndex: 0 },
        { id: "g2", seriesIndex: 1 },
      ]);

      const res = await request(buildApp())
        .put(`/api/versus-drafts/${VD}`)
        .send(body)
        .timeout(PUT_TIMEOUT_MS);

      expect(res.status).toBe(status);
      expect(tx.commit).not.toHaveBeenCalled();
      expect(tx.rollback).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    },
  );
});
