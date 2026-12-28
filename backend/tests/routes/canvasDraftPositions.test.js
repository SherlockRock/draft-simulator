import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const socketService = require("../../middleware/socketService");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasGroup,
  CanvasConnection,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../../models/Canvas");
const Draft = require("../../models/Draft.js");
const VersusDraft = require("../../models/VersusDraft.js");
const sequelize = require("../../config/database");
const canvasVersion = require("../../services/canvasVersion");

function loadRouter() {
  const routePath = require.resolve("../../routes/canvas");
  delete require.cache[routePath];
  return require("../../routes/canvas");
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/canvas", loadRouter());
  return app;
}

function mockTransaction() {
  const t = { commit: vi.fn(), rollback: vi.fn(), finished: false };
  t.commit.mockImplementation(async () => {
    t.finished = "commit";
  });
  t.rollback.mockImplementation(async () => {
    t.finished = "rollback";
  });
  vi.spyOn(Canvas.sequelize, "transaction").mockResolvedValue(t);
  return t;
}

const BODY = {
  positions: [
    { draft_id: "d1", positionX: 16, positionY: 64 },
    { draft_id: "d2", positionX: 740, positionY: 64 },
  ],
};

// Since the annotations lock order, Cards are LOCKED by `CanvasDraft.findAll`
// (`ORDER BY draft_id ASC ... FOR UPDATE`) and written by locked placement id,
// via instance updates for singles/swaps or one statement for larger moves. The
// static call took its row locks in caller-supplied array order with no dedupe,
// which is the deadlock this endpoint's lock order exists to remove — so these
// mocks moved with it.
const cardRow = (draftId, opts = {}) => ({
  id: opts.id ?? `row-${draftId}`,
  draft_id: draftId,
  positionX: opts.x ?? 0,
  positionY: opts.y ?? 0,
  group_id: opts.group ?? null,
  update: vi.fn().mockResolvedValue(undefined),
});

const mockCanvasDrafts = (draftIds) => {
  const rows = draftIds.map((draftId) => cardRow(draftId));
  vi.spyOn(CanvasDraft, "findAll").mockResolvedValue(rows);
  return new Map(rows.map((row) => [row.draft_id, row]));
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {});
  vi.spyOn(Canvas, "findByPk").mockResolvedValue({
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(undefined),
  });
});

describe("PUT /:canvasId/draft-positions", () => {
  it("returns 403 for view-only permission and opens no transaction", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "view" });
    const transaction = vi.spyOn(Canvas.sequelize, "transaction");

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send(BODY);

    expect(res.status).toBe(403);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("rejects malformed positions with 400", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send({ positions: [{ draft_id: "d1", positionX: "nope" }] });

    expect(res.status).toBe(400);
  });

  // An empty group has no cards to quantize, so "Arrange as grid" sends
  // positions: [] with a real group. The old non-empty guard 400d it, and the
  // optimistic store write made it look like it worked until a reload.
  it("accepts empty positions when the group carries the work", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    mockTransaction();
    const findAll = vi.spyOn(CanvasDraft, "findAll");
    const groupRow = {
      id: "g1",
      metadata: { layout: "free" },
      update: vi.fn().mockResolvedValue(undefined),
      toJSON: () => ({ id: "g1", metadata: { layout: "grid" } }),
    };
    // The standalone group is LOCKED up front now, not resolved by an unlocked
    // findOne after the writes.
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([groupRow]);

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send({
        positions: [],
        group: {
          id: "g1",
          width: 1200,
          height: 800,
          metadata: { layout: "grid", gridCols: 3 },
        },
      });

    expect(res.status).toBe(200);
    // Zero Cards means zero Card locks, not a Card query returning nothing.
    expect(findAll).not.toHaveBeenCalled();
    expect(groupRow.update).toHaveBeenCalled();
    expect(socketService.emitToRoom).toHaveBeenCalledWith(
      "c1",
      "draftPositionsUpdated",
      expect.objectContaining({
        positions: [],
        group: { id: "g1", metadata: { layout: "grid" } },
      })
    );
  });

  // Relaxing the boolean guard alone would let an omitted array reach the
  // `for (const p of positions)` loop and 500 instead of 400.
  it("400s rather than 500s when positions is omitted and no group is sent", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    const transaction = vi.spyOn(Canvas.sequelize, "transaction");

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send({});

    expect(res.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("400s when positions is empty and the group carries no updatable props", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    const transaction = vi.spyOn(Canvas.sequelize, "transaction");

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send({ positions: [], group: { id: "g1" } });

    expect(res.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("400s when positions is not an array", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send({ positions: "nope", group: { id: "g1", width: 100 } });

    expect(res.status).toBe(400);
  });

  it("updates every draft in one transaction and emits draftPositionsUpdated", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    const t = mockTransaction();
    const cards = mockCanvasDrafts(["d1", "d2"]);

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send(BODY);

    expect(res.status).toBe(200);
    // One locking read for both Cards, then one write per locked instance.
    expect(CanvasDraft.findAll).toHaveBeenCalledTimes(1);
    expect(cards.get("d1").update).toHaveBeenCalledWith(
      { positionX: 16, positionY: 64 },
      expect.objectContaining({ transaction: t })
    );
    expect(cards.get("d2").update).toHaveBeenCalledWith(
      { positionX: 740, positionY: 64 },
      expect.objectContaining({ transaction: t })
    );
    expect(t.commit).toHaveBeenCalled();
    expect(socketService.emitToRoom).toHaveBeenCalledWith(
      "c1",
      "draftPositionsUpdated",
      expect.objectContaining({ positions: BODY.positions, group: null })
    );
  });

  // The whole move is one version, bumped LAST in its own transaction: a
  // snapshot read before this commit then carries an older version, and the
  // client's gate cannot let it overwrite the move.
  it("bumps the canvas version inside the move's transaction, after its writes", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    const t = mockTransaction();
    const cards = mockCanvasDrafts(["d1", "d2"]);
    const bump = vi.spyOn(canvasVersion, "bumpCanvasVersion").mockResolvedValue(41);

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send(BODY);

    expect(res.status).toBe(200);
    expect(res.body.version).toBe(41);
    expect(bump).toHaveBeenCalledExactlyOnceWith("c1", t);
    const bumpAt = bump.mock.invocationCallOrder[0];
    expect(cards.get("d2").update.mock.invocationCallOrder[0]).toBeLessThan(bumpAt);
    expect(bumpAt).toBeLessThan(t.commit.mock.invocationCallOrder[0]);
    expect(socketService.emitToRoom).toHaveBeenCalledExactlyOnceWith(
      "c1",
      "draftPositionsUpdated",
      expect.objectContaining({ version: 41, canvasId: "c1" })
    );
  });

  it("batches changed placements by locked id and preserves group tri-state", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    const t = mockTransaction();
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([{ id: "new" }]);
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([
      cardRow("a", { id: 1, group: "old" }),
      cardRow("b", { id: 2, group: "old" }),
      cardRow("c", { id: 3 }),
      cardRow("d", { id: 4 }),
    ]);
    const query = vi.spyOn(sequelize, "query").mockResolvedValue([]);
    const positions = [
      { draft_id: "c", positionX: 0, positionY: 0, group_id: "new" },
      { draft_id: "a", positionX: -1.5, positionY: 4 },
      { draft_id: "d", positionX: 0, positionY: 0 },
      { draft_id: "b", positionX: 2, positionY: 5, group_id: null },
    ];
    await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send({ positions })
      .expect(200);

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE "CanvasDrafts"'),
      {
        bind: [[3, 1, 2], [0, -1.5, 2], [0, 4, 5], ["new", "old", null]],
        transaction: t,
      }
    );
    expect(t.commit).toHaveBeenCalled();
    expect(socketService.emitToRoom).toHaveBeenCalledWith(
      "c1",
      "draftPositionsUpdated",
      expect.objectContaining({ positions })
    );
  });

  it("rolls back a failed batch write without broadcasting", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    const t = mockTransaction();
    mockCanvasDrafts(["d1", "d2", "d3"]);
    vi.spyOn(sequelize, "query").mockRejectedValue(new Error("write failed"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send({
        positions: [
          ...BODY.positions,
          { draft_id: "d3", positionX: 3, positionY: 4 },
        ],
      })
      .expect(500);
    expect(t.rollback).toHaveBeenCalled();
    expect(t.commit).not.toHaveBeenCalled();
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });

  // The container lookup is new: a Card's group_id is now checked against this
  // canvas's Groups, so this test has to say the group exists.
  it("includes group_id in the draft update when provided", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    mockTransaction();
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([{ id: "g1" }]);
    const cards = mockCanvasDrafts(["d1"]);

    await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send({
        positions: [
          { draft_id: "d1", positionX: 16, positionY: 64, group_id: "g1" },
        ],
      });

    expect(cards.get("d1").update).toHaveBeenCalledWith(
      { positionX: 16, positionY: 64, group_id: "g1" },
      expect.anything()
    );
  });

  it("rolls back and 404s when a draft is not on the canvas", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    const t = mockTransaction();
    // Absent from the locking read, so it is rejected BEFORE any write rather
    // than by a write that turns out to have affected zero rows.
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send(BODY);

    expect(res.status).toBe(404);
    expect(t.rollback).toHaveBeenCalled();
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });

  it("merges group metadata and broadcasts the updated group", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    mockTransaction();
    mockCanvasDrafts(["d1", "d2"]);
    const groupRow = {
      id: "g1",
      metadata: { layout: "free", disabledChampions: ["Ahri"] },
      update: vi.fn().mockResolvedValue(undefined),
      toJSON: () => ({ id: "g1", metadata: { layout: "grid" } }),
    };
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([groupRow]);

    const res = await request(buildApp())
      .put("/api/canvas/c1/draft-positions")
      .send({
        ...BODY,
        group: {
          id: "g1",
          width: 2200,
          height: 1800,
          metadata: { layout: "grid", gridCols: 3 },
        },
      });

    expect(res.status).toBe(200);
    expect(groupRow.update).toHaveBeenCalledWith(
      {
        width: 2200,
        height: 1800,
        metadata: {
          layout: "grid",
          gridCols: 3,
          disabledChampions: ["Ahri"],
        },
      },
      expect.anything()
    );
    expect(socketService.emitToRoom).toHaveBeenCalledWith(
      "c1",
      "draftPositionsUpdated",
      expect.objectContaining({ group: { id: "g1", metadata: { layout: "grid" } } })
    );
  });
});

// A canvas's Groups as the locked findAll returns them: real instances need
// only the fields the walker and the fan-out read, plus an update spy.
const groupRow = (id, opts = {}) => ({
  id,
  type: opts.type ?? "custom",
  parent_group_id: opts.parent ?? null,
  positionX: opts.x ?? 0,
  positionY: opts.y ?? 0,
  metadata: opts.metadata ?? {},
  update: vi.fn().mockResolvedValue(undefined),
  toJSON: () => ({ id }),
});

const mockCanvasGroups = (rows) => {
  vi.spyOn(CanvasGroup, "findAll").mockResolvedValue(rows);
  return new Map(rows.map((row) => [row.id, row]));
};

const putGroups = (body) =>
  request(buildApp()).put("/api/canvas/c1/draft-positions").send(body);

describe("PUT /:canvasId/draft-positions — pools[]", () => {
  const pool = { id: "pl-1", positionX: -12.5, positionY: 84 };

  beforeEach(() => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
  });

  function mockPools(pools = []) {
    vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue(pools);
  }

  it("accepts a pools-only commit in one transaction and broadcasts one versioned commit without a snapshot", async () => {
    const t = mockTransaction();
    const row = { id: pool.id, update: vi.fn().mockResolvedValue(undefined) };
    mockPools([row]);
    const res = await putGroups({ pools: [pool] });
    expect(res.status).toBe(200);
    expect(CanvasPoolPlacement.findAll).toHaveBeenCalledWith({
      where: { canvas_id: "c1", id: [pool.id] },
      order: [["id", "ASC"]], lock: true, transaction: t,
    });
    expect(row.update).toHaveBeenCalledExactlyOnceWith(
      { positionX: pool.positionX, positionY: pool.positionY }, { transaction: t },
    );
    expect(t.commit).toHaveBeenCalledOnce();
    expect(t.rollback).not.toHaveBeenCalled();
    expect(socketService.emitToRoom).toHaveBeenCalledExactlyOnceWith(
      "c1",
      "draftPositionsUpdated",
      expect.objectContaining({
        version: expect.any(Number),
        canvasId: "c1",
        groups: [],
        positions: [],
        pools: [{ placementId: pool.id, positionX: pool.positionX, positionY: pool.positionY }],
      }),
    );
    expect(t.commit.mock.invocationCallOrder[0]).toBeLessThan(socketService.emitToRoom.mock.invocationCallOrder[0]);
  });

  it("writes pools and cards through the same transaction after locking all referenced rows", async () => {
    const t = mockTransaction();
    const row = { id: pool.id, update: vi.fn().mockResolvedValue(undefined) };
    mockPools([row]);
    const card = cardRow("d1");
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([card]);
    const res = await putGroups({ positions: [BODY.positions[0]], pools: [pool] });
    expect(res.status).toBe(200);
    expect(card.update).toHaveBeenCalledWith({ positionX: 16, positionY: 64 }, { transaction: t });
    expect(row.update).toHaveBeenCalledWith(expect.anything(), { transaction: t });
    expect(CanvasPoolPlacement.findAll.mock.invocationCallOrder[0]).toBeLessThan(card.update.mock.invocationCallOrder[0]);
    expect(socketService.emitToRoom.mock.calls).toEqual([
      ["c1", "draftPositionsUpdated", {
        version: expect.any(Number),
        canvasId: "c1",
        groups: [],
        positions: [BODY.positions[0]],
        annotations: [],
        pools: [{ placementId: pool.id, positionX: pool.positionX, positionY: pool.positionY }],
        group: null,
      }],
    ]);
  });

  it("emits ONE versioned event carrying the group, card, note and pool parts", async () => {
    const t = mockTransaction();
    const pools = [pool, { id: "pl-2", positionX: 30, positionY: -40 }];
    mockPools(pools.map((p) => ({ id: p.id, update: vi.fn().mockResolvedValue(undefined) })));
    mockCanvasDrafts(["d1"]);
    mockCanvasGroups([groupRow("g1")]);
    const annotation = { id: "a1", positionX: 12, positionY: 24 };
    vi.spyOn(CanvasAnnotation, "findAll").mockResolvedValue([
      { id: annotation.id, update: vi.fn().mockResolvedValue(undefined) },
    ]);
    const positions = [BODY.positions[0]];
    const res = await putGroups({
      positions, annotations: [annotation], pools,
      groups: [{ id: "g1", positionX: 10, positionY: 20 }],
    });
    expect(res.status).toBe(200);
    // One packet, one version: several packets under one version would be
    // dropped by the client's gate after the first.
    expect(socketService.emitToRoom.mock.calls).toEqual([
      ["c1", "draftPositionsUpdated", {
        version: expect.any(Number),
        canvasId: "c1",
        groups: [{ groupId: "g1", positionX: 10, positionY: 20 }],
        positions,
        annotations: [annotation],
        pools: pools.map((p) => ({
          placementId: p.id, positionX: p.positionX, positionY: p.positionY,
        })),
        group: null,
      }],
    ]);
    expect(t.commit.mock.invocationCallOrder[0]).toBeLessThan(socketService.emitToRoom.mock.invocationCallOrder[0]);
  });

  it.each([
    ["non-array", {}], ["null", null], ["null entry", [null]],
    ["empty id", [{ ...pool, id: "" }]], ["non-string id", [{ ...pool, id: 2 }]],
    ["missing coordinate", [{ id: "pl-1", positionX: 1 }]],
    ["string coordinate", [{ ...pool, positionY: "1" }]],
    ["null coordinate", [{ ...pool, positionX: null }]],
    ["duplicates", [pool, { ...pool, positionX: 1 }]],
  ])("rejects %s before opening a transaction", async (_label, pools) => {
    const transaction = vi.spyOn(Canvas.sequelize, "transaction");
    const res = await putGroups({ pools });
    expect(res.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("rejects a non-finite JSON number before opening a transaction", async () => {
    const transaction = vi.spyOn(Canvas.sequelize, "transaction");
    const res = await request(buildApp()).put("/api/canvas/c1/draft-positions")
      .set("Content-Type", "application/json")
      .send('{"pools":[{"id":"pl-1","positionX":1e999,"positionY":0}]}');
    expect(res.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each(["missing", "foreign"])("rejects a %s placement before any batch writes", async (id) => {
    const t = mockTransaction();
    const cards = mockCanvasDrafts(["d1"]);
    vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue([]);
    const res = await putGroups({ positions: [BODY.positions[0]], pools: [{ ...pool, id }] });
    expect(res.status).toBe(404);
    expect(CanvasPoolPlacement.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: { canvas_id: "c1", id: [id] }, transaction: t,
    }));
    expect(cards.get("d1").update).not.toHaveBeenCalled();
    expect(t.rollback).toHaveBeenCalledOnce();
    expect(t.commit).not.toHaveBeenCalled();
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });

  it("rejects a pools-only batch for view-only users", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "view" });
    const transaction = vi.spyOn(Canvas.sequelize, "transaction");
    expect((await putGroups({ pools: [pool] })).status).toBe(403);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("PUT /:canvasId/draft-positions — groups[]", () => {
  beforeEach(() => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
  });

  it("400s when groups is not an array", async () => {
    const transaction = vi.spyOn(Canvas.sequelize, "transaction");

    const res = await putGroups({ groups: "nope" });

    expect(res.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("400s on a malformed group entry", async () => {
    const res = await putGroups({ groups: [{ id: "g1", positionX: 10 }] });

    expect(res.status).toBe(400);
  });

  it("400s on a non-string, non-null parentId", async () => {
    const res = await putGroups({
      groups: [{ id: "g1", positionX: 10, positionY: 10, parentId: 7 }],
    });

    expect(res.status).toBe(400);
  });

  // Two entries for one id have no defined resolution order, and the fan-out
  // would take its delta from whichever happened to be written last.
  it("400s when the same group id appears twice", async () => {
    const res = await putGroups({
      groups: [
        { id: "g1", positionX: 10, positionY: 10 },
        { id: "g1", positionX: 20, positionY: 20 },
      ],
    });

    expect(res.status).toBe(400);
  });

  // The whole point of the relaxed guard: a container move writes no Cards.
  it("accepts a groups-only commit", async () => {
    mockTransaction();
    const rows = mockCanvasGroups([groupRow("g1", { x: 100, y: 100 })]);
    const cardFindAll = vi.spyOn(CanvasDraft, "findAll");

    const res = await putGroups({
      groups: [{ id: "g1", positionX: 300, positionY: 250 }],
    });

    expect(res.status).toBe(200);
    expect(cardFindAll).not.toHaveBeenCalled();
    expect(rows.get("g1").update).toHaveBeenCalledWith(
      { positionX: 300, positionY: 250 },
      expect.anything()
    );
  });

  it("a groups-only commit is still one versioned draftPositionsUpdated (no groupMoved)", async () => {
    mockTransaction();
    mockCanvasGroups([groupRow("g1")]);

    await putGroups({ groups: [{ id: "g1", positionX: 5, positionY: 5 }] });

    const calls = socketService.emitToRoom.mock.calls;
    expect(calls.map((c) => c[1])).toEqual(["draftPositionsUpdated"]);
    expect(calls[0][2]).toMatchObject({
      groups: [{ groupId: "g1", positionX: 5, positionY: 5 }],
      positions: [],
    });
  });

  it("locks the canvas's groups in id order before writing", async () => {
    mockTransaction();
    mockCanvasGroups([groupRow("g1")]);

    await putGroups({ groups: [{ id: "g1", positionX: 5, positionY: 5 }] });

    expect(CanvasGroup.findAll).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { canvas_id: "c1" },
        order: [["id", "ASC"]],
        lock: true,
      })
    );
  });

  // Card-only commits are the hot path (every grid drag) and must not start
  // taking a canvas-wide Group lock. Still true under the introduced lock
  // order: a batch that references no container queries no Groups at all, and
  // one that references containers locks only those.
  it("takes no group lock when only cards move", async () => {
    mockTransaction();
    const findAll = vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);
    mockCanvasDrafts(["d1", "d2"]);

    await putGroups(BODY);

    expect(findAll).not.toHaveBeenCalled();
  });

  it("404s when a group in groups[] is not on the canvas", async () => {
    const t = mockTransaction();
    mockCanvasGroups([groupRow("g1")]);

    const res = await putGroups({
      groups: [{ id: "ghost", positionX: 0, positionY: 0 }],
    });

    expect(res.status).toBe(404);
    expect(t.rollback).toHaveBeenCalled();
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });

  // The delta is DERIVED from the locked row, never sent — that is what makes a
  // container move idempotent and what stops two concurrent drags summing.
  it("derives the delta and applies it to every descendant group", async () => {
    mockTransaction();
    const rows = mockCanvasGroups([
      groupRow("g-root", { x: 100, y: 100 }),
      groupRow("g-child", { parent: "g-root", x: 150, y: 180 }),
      groupRow("g-grandchild", { parent: "g-child", x: 160, y: 200 }),
      groupRow("g-other", { x: 900, y: 900 }),
    ]);

    const res = await putGroups({
      groups: [{ id: "g-root", positionX: 130, positionY: 90 }],
    });

    expect(res.status).toBe(200);
    // dx = +30, dy = -10 against the STORED 100,100.
    expect(rows.get("g-child").update).toHaveBeenCalledWith(
      { positionX: 180, positionY: 170 },
      expect.anything()
    );
    expect(rows.get("g-grandchild").update).toHaveBeenCalledWith(
      { positionX: 190, positionY: 190 },
      expect.anything()
    );
    expect(rows.get("g-other").update).not.toHaveBeenCalled();
  });

  it("writes nothing to descendants when the container did not move", async () => {
    mockTransaction();
    const rows = mockCanvasGroups([
      groupRow("g-root", { x: 100, y: 100 }),
      groupRow("g-child", { parent: "g-root", x: 150, y: 180 }),
    ]);

    await putGroups({
      groups: [{ id: "g-root", positionX: 100, positionY: 100 }],
    });

    expect(rows.get("g-child").update).not.toHaveBeenCalled();
  });

  // A parent and one of its descendants in the same commit: the descendant's
  // own absolute entry wins, and its subtree rides on that entry's delta, not
  // the parent's. Without pruning, g-grandchild would take both deltas.
  it("prunes an explicitly-moved descendant and its subtree from the fan-out", async () => {
    mockTransaction();
    const rows = mockCanvasGroups([
      groupRow("g-root", { x: 0, y: 0 }),
      groupRow("g-child", { parent: "g-root", x: 10, y: 10 }),
      groupRow("g-grandchild", { parent: "g-child", x: 20, y: 20 }),
    ]);

    await putGroups({
      groups: [
        { id: "g-root", positionX: 100, positionY: 0 },
        { id: "g-child", positionX: 500, positionY: 10 },
      ],
    });

    expect(rows.get("g-child").update).toHaveBeenCalledWith(
      { positionX: 500, positionY: 10 },
      expect.anything()
    );
    // +490 from g-child alone — not +590 with g-root's +100 double-applied.
    expect(rows.get("g-grandchild").update).toHaveBeenCalledWith(
      { positionX: 510, positionY: 20 },
      expect.anything()
    );
  });

  it("carries a group entry for the container and every descendant it wrote", async () => {
    mockTransaction();
    mockCanvasGroups([
      groupRow("g-root", { x: 0, y: 0 }),
      groupRow("g-child", { parent: "g-root", x: 10, y: 10 }),
    ]);

    await putGroups({
      groups: [{ id: "g-root", positionX: 40, positionY: 0 }],
    });

    const [event] = socketService.emitToRoom.mock.calls.map((c) => c[2]);
    expect(event.groups).toEqual(
      expect.arrayContaining([
        { groupId: "g-root", positionX: 40, positionY: 0 },
        { groupId: "g-child", positionX: 50, positionY: 10 },
      ]),
    );
  });

  // Cards render at container + relative offset, so a client applying the Card
  // message first can paint them at the OLD container position.
  // The commit broadcast is a set of COMPLETE absolute row-setters, one per
  // written row. A receiver that fanned out on these would move an explicitly
  // listed child twice — and for a multi-entry payload the child's event is
  // emitted before its parent's, so nothing would correct it (plan A3).
  it("never marks a committed group entry as a subtree move", async () => {
    mockTransaction();
    mockCanvasGroups([
      groupRow("g-root", { x: 0, y: 0 }),
      groupRow("g-child", { parent: "g-root", x: 10, y: 10 })
    ]);

    await putGroups({ groups: [{ id: "g-root", positionX: 40, positionY: 0 }] });

    const [event] = socketService.emitToRoom.mock.calls.map((c) => c[2]);
    expect(event.groups.length).toBe(2);
    for (const entry of event.groups) expect(entry).not.toHaveProperty("subtree");
  });

  it("emits no separate groupMoved for a mixed commit: one event, groups listed first", async () => {
    mockTransaction();
    mockCanvasGroups([groupRow("g1", { x: 0, y: 0 })]);
    mockCanvasDrafts(["d1", "d2"]);

    await putGroups({
      ...BODY,
      groups: [{ id: "g1", positionX: 10, positionY: 10 }],
    });

    const calls = socketService.emitToRoom.mock.calls;
    expect(calls.map((c) => c[1])).toEqual(["draftPositionsUpdated"]);
    expect(Object.keys(calls[0][2]).indexOf("groups")).toBeLessThan(
      Object.keys(calls[0][2]).indexOf("positions")
    );
  });

  describe("§8.1 validation", () => {
    it("rejects a parent that is not on this canvas", async () => {
      const t = mockTransaction();
      mockCanvasGroups([groupRow("g1")]);

      const res = await putGroups({
        groups: [
          { id: "g1", positionX: 0, positionY: 0, parentId: "elsewhere" },
        ],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("That group isn't on this canvas");
      expect(t.rollback).toHaveBeenCalled();
    });

    it("rejects nesting a group under a series", async () => {
      mockCanvasGroups([groupRow("g1"), groupRow("s1", { type: "series" })]);
      mockTransaction();

      const res = await putGroups({
        groups: [{ id: "g1", positionX: 0, positionY: 0, parentId: "s1" }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Can't put a group inside a series");
    });

    it("rejects a self-nest", async () => {
      mockTransaction();
      mockCanvasGroups([groupRow("g1")]);

      const res = await putGroups({
        groups: [{ id: "g1", positionX: 0, positionY: 0, parentId: "g1" }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Can't put a group inside itself");
    });

    it("rejects dropping a container into its own descendant", async () => {
      mockTransaction();
      mockCanvasGroups([
        groupRow("g-root"),
        groupRow("g-child", { parent: "g-root" }),
      ]);

      const res = await putGroups({
        groups: [
          { id: "g-root", positionX: 0, positionY: 0, parentId: "g-child" },
        ],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Can't put a group inside itself");
    });

    // Each entry is legal against the STORED tree; together they are a cycle.
    // Validating against the tree the request would produce is what catches it.
    it("rejects a cycle formed by two entries in the same request", async () => {
      mockTransaction();
      mockCanvasGroups([groupRow("g-a"), groupRow("g-b")]);

      const res = await putGroups({
        groups: [
          { id: "g-a", positionX: 0, positionY: 0, parentId: "g-b" },
          { id: "g-b", positionX: 0, positionY: 0, parentId: "g-a" },
        ],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Can't put a group inside itself");
    });

    it("accepts a reparent up to the depth cap", async () => {
      mockTransaction();
      const rows = mockCanvasGroups([
        groupRow("d0"),
        groupRow("d1", { parent: "d0" }),
        groupRow("d2", { parent: "d1" }),
        groupRow("d3", { parent: "d2" }),
        groupRow("loose"),
      ]);

      const res = await putGroups({
        groups: [{ id: "loose", positionX: 0, positionY: 0, parentId: "d3" }],
      });

      expect(res.status).toBe(200);
      expect(rows.get("loose").update).toHaveBeenCalledWith(
        { positionX: 0, positionY: 0, parent_group_id: "d3" },
        expect.anything()
      );
    });

    it("rejects a reparent one level past the depth cap", async () => {
      mockTransaction();
      mockCanvasGroups([
        groupRow("d0"),
        groupRow("d1", { parent: "d0" }),
        groupRow("d2", { parent: "d1" }),
        groupRow("d3", { parent: "d2" }),
        groupRow("d4", { parent: "d3" }),
        groupRow("loose"),
      ]);

      const res = await putGroups({
        groups: [{ id: "loose", positionX: 0, positionY: 0, parentId: "d4" }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Too deeply nested");
    });

    // The cap measures the deepest LEAF of the moved subtree, not the moved
    // node. Same destination, same moved node's depth (3) — only the subtree's
    // height differs, and that is what decides it.
    const chainToDepth2 = () => [
      groupRow("d0"),
      groupRow("d1", { parent: "d0" }),
      groupRow("d2", { parent: "d1" }),
    ];

    it("accepts a one-level subtree whose leaf lands exactly on the cap", async () => {
      mockTransaction();
      mockCanvasGroups([
        ...chainToDepth2(),
        groupRow("sub"),
        groupRow("sub-child", { parent: "sub" }),
      ]);

      const res = await putGroups({
        groups: [{ id: "sub", positionX: 0, positionY: 0, parentId: "d2" }],
      });

      expect(res.status).toBe(200);
    });

    it("rejects a two-level subtree moved to the same place", async () => {
      mockTransaction();
      mockCanvasGroups([
        ...chainToDepth2(),
        groupRow("sub"),
        groupRow("sub-child", { parent: "sub" }),
        groupRow("sub-grandchild", { parent: "sub-child" }),
      ]);

      const res = await putGroups({
        groups: [{ id: "sub", positionX: 0, positionY: 0, parentId: "d2" }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Too deeply nested");
    });

    it("moves a group to top level on an explicit null parentId", async () => {
      mockTransaction();
      const rows = mockCanvasGroups([
        groupRow("g-root"),
        groupRow("g-child", { parent: "g-root", x: 10, y: 10 }),
      ]);

      const res = await putGroups({
        groups: [
          { id: "g-child", positionX: 10, positionY: 10, parentId: null },
        ],
      });

      expect(res.status).toBe(200);
      expect(rows.get("g-child").update).toHaveBeenCalledWith(
        { positionX: 10, positionY: 10, parent_group_id: null },
        expect.anything()
      );
      expect(socketService.emitToRoom.mock.calls[0][2].groups).toContainEqual({
        groupId: "g-child",
        positionX: 10,
        positionY: 10,
        parentId: null,
      });
    });

    // Absent key vs null: an omitted parentId must leave parentage alone.
    it("leaves parentage untouched when parentId is omitted", async () => {
      mockTransaction();
      const rows = mockCanvasGroups([
        groupRow("g-root"),
        groupRow("g-child", { parent: "g-root", x: 10, y: 10 }),
      ]);

      await putGroups({
        groups: [{ id: "g-child", positionX: 60, positionY: 10 }],
      });

      expect(rows.get("g-child").update).toHaveBeenCalledWith(
        { positionX: 60, positionY: 10 },
        expect.anything()
      );
    });

    it("rejects a card dropped into a group that is not on this canvas", async () => {
      const t = mockTransaction();
      vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);
      const cards = mockCanvasDrafts(["d1"]);

      const res = await putGroups({
        positions: [
          { draft_id: "d1", positionX: 0, positionY: 0, group_id: "foreign" },
        ],
      });

      expect(res.status).toBe(404);
      expect(cards.get("d1").update).not.toHaveBeenCalled();
      expect(t.rollback).toHaveBeenCalled();
    });

    it("allows an explicit null group_id without a container lookup", async () => {
      mockTransaction();
      const findAll = vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);
      mockCanvasDrafts(["d1"]);

      const res = await putGroups({
        positions: [
          { draft_id: "d1", positionX: 0, positionY: 0, group_id: null },
        ],
      });

      expect(res.status).toBe(200);
      expect(findAll).not.toHaveBeenCalled();
    });
  });
});

// S3 final review (Codex MAJOR 1 / Opus MINOR 4): an imported series' teams,
// names, length and draft type are esclub's (plan D9). The group PUT guards
// them; this batch route merges `group.metadata` too, so it drops those keys
// for a group whose VersusDraft has a league_series_id. The drag UI never
// sends them; layout keys still save.
describe("PUT /:canvasId/draft-positions — group.metadata of an imported series", () => {
  const ESCLUB_KEYS = {
    blueTeamName: "Changed by editor",
    redTeamName: "Other",
    length: 7,
    draftMode: "ironman",
    seriesType: "ironman",
  };
  const STORED = {
    blueTeamName: "Alpha",
    redTeamName: "Beta",
    length: 3,
    seriesType: "fearless",
    draftMode: "fearless",
    layout: "free",
  };

  let t;
  let row;
  beforeEach(() => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    t = mockTransaction();
    row = {
      ...groupRow("g1", { type: "series", metadata: { ...STORED } }),
      versus_draft_id: "vd-1",
    };
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([row]);
  });

  const putMetadata = (metadata) =>
    putGroups({ positions: [], group: { id: "g1", metadata } });

  it("drops the esclub-owned keys and keeps the layout keys", async () => {
    vi.spyOn(VersusDraft, "count").mockResolvedValue(1);

    const res = await putMetadata({ ...ESCLUB_KEYS, layout: "grid", gridCols: 3 });

    expect(res.status).toBe(200);
    expect(row.update).toHaveBeenCalledWith(
      { metadata: { ...STORED, layout: "grid", gridCols: 3 } },
      expect.objectContaining({ transaction: t }),
    );
    expect(t.commit).toHaveBeenCalled();
  });

  it("writes nothing when only esclub-owned keys were sent", async () => {
    vi.spyOn(VersusDraft, "count").mockResolvedValue(1);

    const res = await putMetadata(ESCLUB_KEYS);

    expect(res.status).toBe(200);
    expect(row.update).not.toHaveBeenCalled();
  });

  it("asks about the group's VersusDraft once, in the transaction, after the group lock", async () => {
    vi.spyOn(VersusDraft, "count").mockResolvedValue(1);

    await putMetadata({ length: 7 });

    expect(VersusDraft.count).toHaveBeenCalledTimes(1);
    const [opts] = VersusDraft.count.mock.calls[0];
    expect(opts.where.id).toEqual(["vd-1"]);
    expect(opts.transaction).toBe(t);
    expect(VersusDraft.count.mock.invocationCallOrder[0]).toBeGreaterThan(
      CanvasGroup.findAll.mock.invocationCallOrder[0],
    );
  });

  it("renders one COUNT of the group's VersusDraft with league_series_id set (sequelize.query stubbed)", async () => {
    // A plain aggregate: Sequelize asks for one row, and pg returns the count
    // as a string.
    const query = vi.spyOn(sequelize, "query").mockResolvedValue({ count: "1" });

    const res = await putMetadata({ length: 7, layout: "grid" });

    expect(res.status).toBe(200);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toBe(
      'SELECT count(*) AS "count" FROM "VersusDrafts" AS "VersusDraft" WHERE "VersusDraft"."id" IN (\'vd-1\') AND "VersusDraft"."league_series_id" IS NOT NULL;',
    );
    expect(row.update.mock.calls[0][0].metadata.length).toBe(3);
  });

  it("keeps every key after a purge (league_series_id NULL)", async () => {
    vi.spyOn(VersusDraft, "count").mockResolvedValue(0);

    const res = await putMetadata({ ...ESCLUB_KEYS, layout: "grid" });

    expect(res.status).toBe(200);
    expect(row.update).toHaveBeenCalledWith(
      { metadata: { ...STORED, ...ESCLUB_KEYS, layout: "grid" } },
      expect.anything(),
    );
  });

  it("makes no query for layout-only metadata", async () => {
    const count = vi.spyOn(VersusDraft, "count");

    const res = await putMetadata({ layout: "grid", gridCols: 2 });

    expect(res.status).toBe(200);
    expect(count).not.toHaveBeenCalled();
    expect(row.update).toHaveBeenCalledWith(
      { metadata: { ...STORED, layout: "grid", gridCols: 2 } },
      expect.anything(),
    );
  });

  it("makes no query for a group with no VersusDraft", async () => {
    row.versus_draft_id = null;
    const count = vi.spyOn(VersusDraft, "count");

    const res = await putMetadata({ blueTeamName: "Custom" });

    expect(res.status).toBe(200);
    expect(count).not.toHaveBeenCalled();
    expect(row.update.mock.calls[0][0].metadata.blueTeamName).toBe("Custom");
  });
});

describe("POST /:canvasId/draft/:draftId/copy grid placement", () => {
  // The source row as the DB actually returns it: group_id is a real column, so
  // an ungrouped draft carries null, never a missing key. Getting that wrong is
  // what let the group-inheritance branch look tested when it was not.
  const mockCopyDeps = (original, canvasGroups = []) => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    vi.spyOn(CanvasDraft, "findOne").mockResolvedValue({
      group_id: null,
      Draft: { name: "Orig", picks: Array(20).fill("") },
      ...original,
    });
    vi.spyOn(Draft, "create").mockResolvedValue({
      id: "new-draft",
      toJSON: () => ({ id: "new-draft" }),
    });
    // Broadcast fetches — return empty sets.
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasConnection, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasAnnotation, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue([]);
    // Doubles as the container-reference lookup: an explicit group_id must name
    // a Group on THIS canvas.
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue(
      canvasGroups.map((id) => ({ id, toJSON: () => ({ id }) }))
    );
    // touchCanvasTimestamp + broadcast both call Canvas.findByPk.
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({
      changed: vi.fn(),
      save: vi.fn().mockResolvedValue(undefined),
      toJSON: () => ({}),
    });
    return vi.spyOn(CanvasDraft, "create").mockResolvedValue({ toJSON: () => ({}) });
  };

  it("copy honors explicit position and group_id", async () => {
    const createCanvasDraft = mockCopyDeps(
      { positionX: 100, positionY: 100 },
      ["g1"]
    );

    const res = await request(buildApp())
      .post("/api/canvas/c1/draft/d1/copy")
      .send({ positionX: 16, positionY: 64, group_id: "g1" });

    expect(res.status).toBe(201);
    expect(createCanvasDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        positionX: 16,
        positionY: 64,
        group_id: "g1",
      })
    , expect.anything());
  });

  it("copy without a body falls back to offset placement", async () => {
    const createCanvasDraft = mockCopyDeps({ positionX: 100, positionY: 200 });

    const res = await request(buildApp())
      .post("/api/canvas/c1/draft/d1/copy")
      .send({});

    expect(res.status).toBe(201);
    expect(createCanvasDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        positionX: 150,
        positionY: 250,
        group_id: null,
      })
    , expect.anything());
  });

  // d67ab28: a copy stays in its source's group. Copying a card out of a group
  // and having it land loose was the bug that commit fixed.
  it("copy without a body inherits the original's group", async () => {
    const createCanvasDraft = mockCopyDeps({
      positionX: 100,
      positionY: 200,
      group_id: "g9",
    });

    const res = await request(buildApp())
      .post("/api/canvas/c1/draft/d1/copy")
      .send({});

    expect(res.status).toBe(201);
    expect(createCanvasDraft).toHaveBeenCalledWith(
      expect.objectContaining({ group_id: "g9" })
    , expect.anything());
  });

  // The escape hatch from that inheritance: an explicit null means "loose",
  // and must not be read as "no opinion".
  it("an explicit null group_id copies a grouped draft out of its group", async () => {
    const createCanvasDraft = mockCopyDeps({
      positionX: 100,
      positionY: 200,
      group_id: "g9",
    });

    const res = await request(buildApp())
      .post("/api/canvas/c1/draft/d1/copy")
      .send({ group_id: null });

    expect(res.status).toBe(201);
    expect(createCanvasDraft).toHaveBeenCalledWith(
      expect.objectContaining({ group_id: null })
    , expect.anything());
  });

  // Same container-reference rule as the batch endpoint: a Card may only be
  // placed in a Group on this canvas.
  it("404s when the requested group is not on this canvas", async () => {
    const createCanvasDraft = mockCopyDeps({ positionX: 100, positionY: 200 });

    const res = await request(buildApp())
      .post("/api/canvas/c1/draft/d1/copy")
      .send({ group_id: "on-another-canvas" });

    expect(res.status).toBe(404);
    expect(createCanvasDraft).not.toHaveBeenCalled();
  });

  // The route has no transaction, so the check has to precede Draft.create or
  // the rejection strands a Draft row nothing points at.
  it("creates no Draft row when the group check rejects", async () => {
    mockCopyDeps({ positionX: 100, positionY: 200 });

    await request(buildApp())
      .post("/api/canvas/c1/draft/d1/copy")
      .send({ group_id: "on-another-canvas" });

    expect(Draft.create).not.toHaveBeenCalled();
  });

  // The inherited container came off a row on this canvas and cannot be
  // foreign, so it must not cost a lookup per copy.
  it("does not look up the inherited group", async () => {
    mockCopyDeps({ positionX: 100, positionY: 200, group_id: "g9" });

    await request(buildApp()).post("/api/canvas/c1/draft/d1/copy").send({});

    // Only the broadcast's fetch, never a validation fetch scoped to ids.
    expect(CanvasGroup.findAll).not.toHaveBeenCalledWith(
      expect.objectContaining({ attributes: ["id"] })
    );
  });
});
