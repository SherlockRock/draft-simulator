// The toolbar's bulk delete: one request that runs the single-item deletes
// with the same access check, and broadcasts one canvasUpdate at the end.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const socketService = require("../../middleware/socketService");
const presenceEjection = require("../../services/presenceEjection");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasConnection,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../../models/Canvas.js");
const { Op } = require("sequelize");
const Draft = require("../../models/Draft.js");
const VersusDraft = require("../../models/VersusDraft.js");
const Pool = require("../../models/Pool.js");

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
  const t = { finished: false };
  t.commit = vi.fn().mockImplementation(() => {
    t.finished = "commit";
  });
  t.rollback = vi.fn().mockImplementation(() => {
    t.finished = "rollback";
  });
  vi.spyOn(Canvas.sequelize, "transaction").mockResolvedValue(t);
  return t;
}

function mockCanvasRow(id = "c-1") {
  return {
    id,
    toJSON: () => ({ id }),
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(),
  };
}

// A CanvasGroup instance as the route sees it, with the fields it reads.
function mockGroup({ id = "g-1", seriesId = null, parent = null } = {}) {
  return {
    id,
    canvas_id: "c-1",
    positionX: 100,
    positionY: 200,
    versus_draft_id: seriesId,
    parent_group_id: parent,
    destroy: vi.fn().mockResolvedValue(),
    toJSON: () => ({ id }),
  };
}

function mockCanvasDraft(draftId, groupId = "g-1") {
  return {
    draft_id: draftId,
    group_id: groupId,
    positionX: 10,
    positionY: 20,
    update: vi.fn().mockResolvedValue(),
    destroy: vi.fn().mockResolvedValue(),
  };
}

function mockConnection(overrides = {}) {
  return {
    source_draft_ids: [
      { type: "draft", draft_id: "outside", anchor_type: "bottom" },
    ],
    target_draft_ids: [
      { type: "annotation", annotation_id: "a-1", anchor_type: "top" },
    ],
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(),
    destroy: vi.fn().mockResolvedValue(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {});
  vi.spyOn(presenceEjection, "ejectUserFromCanvas").mockImplementation(
    () => {},
  );
  vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "admin" });
  vi.spyOn(UserCanvas, "destroy").mockResolvedValue(0);
  vi.spyOn(Canvas, "findByPk").mockResolvedValue(mockCanvasRow());
  vi.spyOn(CanvasConnection, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasConnection, "destroy").mockResolvedValue(0);
  vi.spyOn(CanvasAnnotation, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasAnnotation, "destroy").mockResolvedValue(0);
  vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue([]);
  vi.spyOn(Pool, "destroy").mockResolvedValue(0);
  vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);
  // The delete route promotes direct child Groups before the destroy
  // (design §8.2.0): `parent_group_id` has no `onDelete`, so a container
  // holding a Group would otherwise violate the FK.
  vi.spyOn(CanvasGroup, "update").mockResolvedValue([0]);
  vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasDraft, "destroy").mockResolvedValue(0);
  vi.spyOn(CanvasDraft, "update").mockResolvedValue([0]);
  vi.spyOn(Draft, "findAll").mockResolvedValue([]);
  vi.spyOn(Draft, "update").mockResolvedValue([0]);
  vi.spyOn(Draft, "destroy").mockResolvedValue(0);
  vi.spyOn(VersusDraft, "findOne").mockResolvedValue(null);
  vi.spyOn(VersusDraft, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasGroup, "destroy").mockResolvedValue(0);
  vi.spyOn(VersusDraft, "destroy").mockResolvedValue(0);
});

function mockNote(id) {
  return { id, destroy: vi.fn().mockResolvedValue() };
}

function mockPlacement(id) {
  return { id, Pool: { destroy: vi.fn().mockResolvedValue() } };
}

const canvasUpdates = () =>
  socketService.emitToRoom.mock.calls.filter(([, event]) => event === "canvasUpdate");

describe("POST /:canvasId/bulk-delete", () => {
  it("removes a mixed selection and broadcasts one canvasUpdate", async () => {
    mockTransaction();
    const group = mockGroup({ id: "g-1" });
    CanvasGroup.findAll
      // The group delete's locked snapshot.
      .mockResolvedValueOnce([group])
      .mockResolvedValue([]);
    const card = mockCanvasDraft("d-1", null);
    CanvasDraft.findAll
      // The group's Cards (none).
      .mockResolvedValueOnce([])
      // The loose draft's Cards on this canvas.
      .mockResolvedValueOnce([card])
      .mockResolvedValue([]);
    const note = mockNote("a-1");
    vi.spyOn(CanvasAnnotation, "findOne").mockResolvedValue(note);
    const placement = mockPlacement("p-1");
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placement);

    const res = await request(buildApp())
      .post("/api/canvas/c-1/bulk-delete")
      .send({
        groups: ["g-1"],
        keepContents: true,
        drafts: ["d-1"],
        annotations: ["a-1"],
        pools: ["p-1"],
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, deleted: 4, failed: [] });
    expect(group.destroy).toHaveBeenCalled();
    expect(card.destroy).toHaveBeenCalled();
    expect(note.destroy).toHaveBeenCalled();
    expect(placement.Pool.destroy).toHaveBeenCalled();
    expect(canvasUpdates()).toHaveLength(1);
  });

  it("deletes groups before loose items and passes keepContents through", async () => {
    mockTransaction();
    const order = [];
    const group = mockGroup({ id: "g-1" });
    group.destroy.mockImplementation(async () => order.push("group"));
    CanvasGroup.findAll.mockResolvedValueOnce([group]).mockResolvedValue([]);
    vi.spyOn(CanvasAnnotation, "findOne").mockImplementation(async () => {
      order.push("note");
      return mockNote("a-1");
    });

    const res = await request(buildApp())
      .post("/api/canvas/c-1/bulk-delete")
      .send({ annotations: ["a-1"], groups: ["g-1"], keepContents: true });

    expect(res.status).toBe(200);
    expect(order).toEqual(["group", "note"]);
    // keepContents promotes children rather than destroying the subtree.
    expect(CanvasGroup.update).toHaveBeenCalled();
    expect(CanvasGroup.destroy).not.toHaveBeenCalled();
  });

  it("reports items the single routes refuse and still deletes the rest", async () => {
    mockTransaction();
    // d-1 sits in a series group: the single route answers 403.
    CanvasDraft.findAll
      .mockResolvedValueOnce([mockCanvasDraft("d-1", "s-1")])
      .mockResolvedValue([]);
    CanvasGroup.findAll
      .mockResolvedValueOnce([{ id: "s-1", type: "series" }])
      .mockResolvedValue([]);
    vi.spyOn(CanvasAnnotation, "findOne")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(mockNote("a-2"));

    const res = await request(buildApp())
      .post("/api/canvas/c-1/bulk-delete")
      .send({ drafts: ["d-1"], annotations: ["missing", "a-2"] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: false,
      deleted: 1,
      failed: [
        { kind: "draft", id: "d-1", status: 403 },
        { kind: "annotation", id: "missing", status: 404 },
      ],
    });
    expect(canvasUpdates()).toHaveLength(1);
  });

  it("batches eligible cards and prunes only their endpoints in the same transaction", async () => {
    const tx = {};
    vi.spyOn(Canvas.sequelize, "transaction").mockImplementation((run) => run(tx));
    CanvasDraft.findAll
      .mockResolvedValueOnce([
        mockCanvasDraft("a", null),
        mockCanvasDraft("b", "custom"),
        mockCanvasDraft("c", "series"),
      ])
      .mockResolvedValueOnce([mockCanvasDraft("b", null)]); // shared on another canvas
    CanvasGroup.findAll.mockResolvedValueOnce([{ id: "series" }]);
    const a = { draft_id: "a" };
    const b = { draft_id: "b" };
    const c = { draft_id: "c", anchor_type: "top" };
    const note = { annotation_id: "n" };
    CanvasConnection.findAll.mockResolvedValueOnce([
      { id: "gone", source_draft_ids: [a, b], target_draft_ids: [c] },
      { id: "trim", source_draft_ids: [a, c], target_draft_ids: [note, b] },
      { id: "keep", source_draft_ids: [note], target_draft_ids: [c] },
    ]);
    const write = vi.spyOn(CanvasConnection, "bulkCreate").mockResolvedValue([]);
    const res = await request(buildApp())
      .post("/api/canvas/c-1/bulk-delete")
      .send({ drafts: ["a", "missing", "b", "c", "a"] });

    expect(res.body).toEqual({
      success: false,
      deleted: 2,
      failed: [
        { kind: "draft", id: "missing", status: 404 },
        { kind: "draft", id: "c", status: 403 },
      ],
    });
    expect(CanvasConnection.destroy).toHaveBeenCalledWith({
      where: { canvas_id: "c-1", id: ["gone"] },
      transaction: tx,
    });
    expect(write).toHaveBeenCalledWith(
      [expect.objectContaining({
        id: "trim", source_draft_ids: [c], target_draft_ids: [note],
      })],
      expect.objectContaining({ transaction: tx }),
    );
    expect(CanvasDraft.destroy).toHaveBeenCalledWith({
      where: { canvas_id: "c-1", draft_id: ["a", "b"] },
      transaction: tx,
    });
    expect(Draft.destroy).toHaveBeenCalledWith({
      where: { id: ["a"], versus_draft_id: null },
      transaction: tx,
    });
    expect(canvasUpdates()).toHaveLength(1);
  });

  it("isolates a database constraint failure and commits the other card", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Canvas.sequelize, "transaction").mockImplementation((run) => run({}));
    const bad = { original: { code: "23503" } };
    CanvasDraft.findAll
      .mockResolvedValueOnce([mockCanvasDraft("a"), mockCanvasDraft("b")])
      .mockResolvedValueOnce([mockCanvasDraft("a")])
      .mockResolvedValueOnce([mockCanvasDraft("b")]);
    CanvasDraft.destroy.mockRejectedValueOnce(bad).mockRejectedValueOnce(bad);
    const res = await request(buildApp())
      .post("/api/canvas/c-1/bulk-delete")
      .send({ drafts: ["a", "b"] });

    expect(res.body).toEqual({
      success: false,
      deleted: 1,
      failed: [{ kind: "draft", id: "a", status: 500 }],
    });
    expect(canvasUpdates()).toHaveLength(1);
  });

  it("never retries an ambiguous connection failure or broadcasts a success", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const transaction = vi.spyOn(Canvas.sequelize, "transaction")
      .mockRejectedValue(new Error("connection lost"));
    const res = await request(buildApp())
      .post("/api/canvas/c-1/bulk-delete")
      .send({ drafts: ["a", "b"] });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(res.body).toEqual({
      success: false,
      deleted: 0,
      failed: ["a", "b"].map((id) => ({ kind: "draft", id, status: 500 })),
    });
    expect(canvasUpdates()).toHaveLength(0);
  });

  it("broadcasts nothing when nothing was deleted", async () => {
    vi.spyOn(CanvasAnnotation, "findOne").mockResolvedValue(null);

    const res = await request(buildApp())
      .post("/api/canvas/c-1/bulk-delete")
      .send({ annotations: ["missing"] });

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(0);
    expect(canvasUpdates()).toHaveLength(0);
  });

  it("refuses a viewer like the single-item routes do", async () => {
    UserCanvas.findOne.mockResolvedValue({ permissions: "view" });
    const findNote = vi.spyOn(CanvasAnnotation, "findOne");

    const res = await request(buildApp())
      .post("/api/canvas/c-1/bulk-delete")
      .send({ annotations: ["a-1"] });

    expect(res.status).toBe(403);
    expect(findNote).not.toHaveBeenCalled();
    expect(canvasUpdates()).toHaveLength(0);
  });

  it.each([
    [{ drafts: "d-1" }],
    [{ groups: [1] }],
    [{ pools: [""] }],
    [{ keepContents: "yes" }],
    [{ annotations: Array.from({ length: 501 }, (_, i) => `a-${i}`) }],
  ])("rejects a malformed body %#", async (body) => {
    const res = await request(buildApp())
      .post("/api/canvas/c-1/bulk-delete")
      .send(body);

    expect(res.status).toBe(400);
    expect(canvasUpdates()).toHaveLength(0);
  });
});
