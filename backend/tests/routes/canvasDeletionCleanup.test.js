// Canvas deletion paths used to leak rows: the group -> series FK is SET NULL
// and CanvasDrafts -> Drafts is CASCADE the wrong way round, so nothing in the
// database ever removed a manual series or a draft whose last card was deleted.
// These tests pin the app-level cleanup that closes those leaks.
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

function mockSeries(id = "vd-1") {
  return { id, origin: "manual", destroy: vi.fn().mockResolvedValue() };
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

describe("DELETE /:canvasId/group/:groupId series cleanup", () => {
  it("destroys the manual series backing the group", async () => {
    mockTransaction();
    const group = mockGroup({ seriesId: "vd-1" });
    const series = mockSeries();
    CanvasGroup.findAll.mockResolvedValueOnce([group]);
    VersusDraft.findAll.mockResolvedValue([series]);
    CanvasDraft.findAll.mockResolvedValueOnce([mockCanvasDraft("d-1")]);

    const res = await request(buildApp()).delete("/api/canvas/c-1/group/g-1");

    expect(res.status).toBe(200);
    expect(series.destroy).toHaveBeenCalled();
  });

  it("never destroys a live series", async () => {
    mockTransaction();
    CanvasGroup.findAll.mockResolvedValueOnce([
      mockGroup({ seriesId: "vd-live" }),
    ]);
    // origin: "manual" is part of the lookup, so a live series never matches.
    VersusDraft.findAll.mockResolvedValue([]);
    CanvasDraft.findAll.mockResolvedValueOnce([mockCanvasDraft("d-1")]);

    const res = await request(buildApp()).delete("/api/canvas/c-1/group/g-1");

    expect(res.status).toBe(200);
    expect(VersusDraft.findAll).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ["vd-live"], origin: "manual" },
      }),
    );
    expect(VersusDraft.destroy).not.toHaveBeenCalled();
  });

  it("detaches the games before destroying the series when keepDrafts=true", async () => {
    mockTransaction();
    const group = mockGroup({ seriesId: "vd-1" });
    const series = mockSeries();
    CanvasGroup.findAll.mockResolvedValueOnce([group]);
    VersusDraft.findAll.mockResolvedValue([series]);
    CanvasDraft.findAll.mockResolvedValueOnce([mockCanvasDraft("d-1")]);
    Draft.findAll.mockResolvedValueOnce([{ id: "d-1" }, { id: "d-2" }]);

    const res = await request(buildApp()).delete(
      "/api/canvas/c-1/group/g-1?keepDrafts=true",
    );

    expect(res.status).toBe(200);
    // Without this the versus_draft_id cascade would delete the kept drafts.
    expect(Draft.update).toHaveBeenCalledWith(
      { versus_draft_id: null, seriesIndex: null },
      expect.objectContaining({ where: { id: ["d-1", "d-2"] } }),
    );
    expect(CanvasDraft.update).toHaveBeenCalledWith(
      { source_type: "canvas" },
      expect.objectContaining({ where: { draft_id: ["d-1", "d-2"] } }),
    );
    expect(series.destroy).toHaveBeenCalled();
    // The cards themselves survive as loose drafts.
    expect(CanvasDraft.destroy).not.toHaveBeenCalled();
  });

  it("destroys drafts the group leaves unreferenced when keepDrafts is absent", async () => {
    mockTransaction();
    CanvasGroup.findAll.mockResolvedValueOnce([mockGroup()]);
    CanvasDraft.findAll
      .mockResolvedValueOnce([mockCanvasDraft("d-1"), mockCanvasDraft("d-2")])
      // No cards remain pointing at either draft.
      .mockResolvedValueOnce([]);

    const res = await request(buildApp()).delete("/api/canvas/c-1/group/g-1");

    expect(res.status).toBe(200);
    expect(Draft.destroy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ["d-1", "d-2"], versus_draft_id: null },
      }),
    );
  });
});

describe("DELETE /:canvasId/group/:groupId with contents removes the subtree", () => {
  // g-1 holds two series (s-1, s-2) and a custom group (n-1) that holds a
  // third series (s-3). "other" is an unrelated top-level group.
  const tree = () => ({
    container: mockGroup({ id: "g-1" }),
    s1: mockGroup({ id: "s-1", seriesId: "vd-1", parent: "g-1" }),
    s2: mockGroup({ id: "s-2", seriesId: "vd-2", parent: "g-1" }),
    inner: mockGroup({ id: "n-1", parent: "g-1" }),
    s3: mockGroup({ id: "s-3", seriesId: "vd-3", parent: "n-1" }),
    other: mockGroup({ id: "other", seriesId: "vd-other" }),
  });
  const ids = ["g-1", "s-1", "s-2", "n-1", "s-3"];

  it("destroys every nested Group, its Cards, notes and manual series", async () => {
    mockTransaction();
    const g = tree();
    CanvasGroup.findAll.mockResolvedValueOnce(Object.values(g));
    const series = ["vd-1", "vd-2", "vd-3"].map(mockSeries);
    VersusDraft.findAll.mockResolvedValue(series);

    const res = await request(buildApp()).delete(
      "/api/canvas/c-1/group/g-1?keepDrafts=false",
    );

    expect(res.status).toBe(200);
    const subtree = expect.arrayContaining(ids);
    expect(CanvasDraft.findAll).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { group_id: subtree, canvas_id: "c-1" },
      }),
    );
    expect(CanvasDraft.destroy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { group_id: subtree, canvas_id: "c-1" },
      }),
    );
    expect(CanvasAnnotation.destroy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { group_id: subtree, canvas_id: "c-1" },
      }),
    );
    expect(VersusDraft.findAll).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: expect.arrayContaining(["vd-1", "vd-2", "vd-3"]),
          origin: "manual",
        },
      }),
    );
    // One statement for the whole subtree, so the NO ACTION parent FK is
    // checked once every row is gone.
    expect(CanvasGroup.destroy).toHaveBeenCalledTimes(1);
    const destroyed = CanvasGroup.destroy.mock.calls[0][0].where.id;
    expect([...destroyed].sort()).toEqual([...ids].sort());
    expect(destroyed).not.toContain("other");
    // Nothing is promoted: the children go with their container.
    expect(CanvasGroup.update).not.toHaveBeenCalled();
    for (const s of series) {
      expect(s.destroy).toHaveBeenCalled();
      expect(CanvasGroup.destroy.mock.invocationCallOrder[0]).toBeLessThan(
        s.destroy.mock.invocationCallOrder[0],
      );
    }
  });

  it("keeps a manual series another canvas's Group still shows", async () => {
    mockTransaction();
    CanvasGroup.findAll
      .mockResolvedValueOnce(Object.values(tree()))
      // vd-2 was imported onto another canvas too.
      .mockResolvedValueOnce([{ versus_draft_id: "vd-2" }]);
    const series = ["vd-1", "vd-2", "vd-3"].map(mockSeries);
    VersusDraft.findAll.mockResolvedValue(series);

    const res = await request(buildApp()).delete(
      "/api/canvas/c-1/group/g-1?keepDrafts=false",
    );

    expect(res.status).toBe(200);
    const lookup = CanvasGroup.findAll.mock.calls[1][0];
    expect(lookup.where.versus_draft_id).toEqual(["vd-1", "vd-2", "vd-3"]);
    expect(lookup.where.id[Op.notIn]).toEqual(expect.arrayContaining(ids));
    expect(series[0].destroy).toHaveBeenCalled();
    expect(series[1].destroy).not.toHaveBeenCalled();
    expect(series[2].destroy).toHaveBeenCalled();
  });

  it("drops connection endpoints on any Group in the subtree", async () => {
    mockTransaction();
    CanvasGroup.findAll.mockResolvedValueOnce(Object.values(tree()));
    const nested = mockConnection({
      source_draft_ids: [
        { type: "group", group_id: "s-3", anchor_type: "right" },
      ],
      target_draft_ids: [
        { type: "draft", draft_id: "outside", anchor_type: "left" },
      ],
    });
    const kept = mockConnection({
      source_draft_ids: [
        { type: "group", group_id: "other", anchor_type: "right" },
      ],
      target_draft_ids: [
        { type: "draft", draft_id: "outside", anchor_type: "left" },
      ],
    });
    CanvasConnection.findAll.mockResolvedValueOnce([nested, kept]);

    const res = await request(buildApp()).delete(
      "/api/canvas/c-1/group/g-1?keepDrafts=false",
    );

    expect(res.status).toBe(200);
    expect(nested.destroy).toHaveBeenCalled();
    expect(kept.destroy).not.toHaveBeenCalled();
    expect(kept.save).not.toHaveBeenCalled();
  });

  it("keepDrafts still removes only the Group and promotes its children", async () => {
    mockTransaction();
    const g = tree();
    CanvasGroup.findAll.mockResolvedValueOnce(Object.values(g));

    const res = await request(buildApp()).delete(
      "/api/canvas/c-1/group/g-1?keepDrafts=true",
    );

    expect(res.status).toBe(200);
    expect(CanvasGroup.update).toHaveBeenCalledWith(
      { parent_group_id: null },
      expect.objectContaining({
        where: { parent_group_id: "g-1", canvas_id: "c-1" },
      }),
    );
    expect(g.container.destroy).toHaveBeenCalled();
    expect(CanvasGroup.destroy).not.toHaveBeenCalled();
    expect(VersusDraft.findAll).not.toHaveBeenCalled();
  });
});

describe("annotations in group deletion", () => {
  it("locks Groups, Cards, then annotations in ascending order before writes", async () => {
    mockTransaction();
    const group = mockGroup();
    const card = mockCanvasDraft("d-1");
    const annotation = {
      id: "a-1",
      positionX: 30,
      positionY: 40,
      update: vi.fn().mockResolvedValue(),
    };
    CanvasGroup.findAll.mockResolvedValueOnce([group]);
    CanvasDraft.findAll.mockResolvedValueOnce([card]);
    CanvasAnnotation.findAll.mockResolvedValueOnce([annotation]);

    const res = await request(buildApp()).delete(
      "/api/canvas/c-1/group/g-1?keepDrafts=true",
    );

    expect(res.status).toBe(200);
    expect(CanvasGroup.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ order: [["id", "ASC"]], lock: true }),
    );
    expect(CanvasDraft.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ order: [["draft_id", "ASC"]], lock: true }),
    );
    expect(CanvasAnnotation.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ order: [["id", "ASC"]], lock: true }),
    );
    expect(CanvasGroup.findAll.mock.invocationCallOrder[0]).toBeLessThan(
      CanvasDraft.findAll.mock.invocationCallOrder[0],
    );
    expect(CanvasDraft.findAll.mock.invocationCallOrder[0]).toBeLessThan(
      CanvasAnnotation.findAll.mock.invocationCallOrder[0],
    );
    expect(CanvasAnnotation.findAll.mock.invocationCallOrder[0]).toBeLessThan(
      card.update.mock.invocationCallOrder[0],
    );
    expect(annotation.update).toHaveBeenCalledWith(
      { positionX: 130, positionY: 240, group_id: null },
      expect.objectContaining({ transaction: expect.anything() }),
    );
  });

  it("deletes all annotations from a zero-Card D13 grid Group", async () => {
    mockTransaction();
    const group = {
      ...mockGroup(),
      type: "custom",
      metadata: {
        layout: "grid",
        rowLabels: ["S", "A", "Situational"],
      },
    };
    CanvasGroup.findAll.mockResolvedValueOnce([group]);
    CanvasDraft.findAll.mockResolvedValueOnce([]);
    CanvasAnnotation.findAll.mockResolvedValueOnce([
      { id: "a-1" },
      { id: "a-2" },
      { id: "a-3" },
    ]);

    const res = await request(buildApp()).delete(
      "/api/canvas/c-1/group/g-1?keepDrafts=false",
    );

    expect(res.status).toBe(200);
    expect(CanvasAnnotation.destroy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { group_id: ["g-1"], canvas_id: "c-1" },
      }),
    );
    expect(CanvasAnnotation.destroy.mock.invocationCallOrder[0]).toBeLessThan(
      CanvasGroup.destroy.mock.invocationCallOrder[0],
    );
  });

  it("trims annotation endpoints deleted with the Group from the pre-write snapshot", async () => {
    mockTransaction();
    const group = mockGroup();
    const connection = mockConnection({
      target_draft_ids: [
        { type: "annotation", annotation_id: "a-1", anchor_type: "top" },
        {
          type: "annotation",
          annotation_id: "outside-note",
          anchor_type: "top",
        },
      ],
    });
    CanvasGroup.findAll.mockResolvedValueOnce([group]);
    CanvasDraft.findAll.mockResolvedValueOnce([]);
    CanvasAnnotation.findAll.mockResolvedValueOnce([{ id: "a-1" }]);
    CanvasConnection.findAll.mockResolvedValueOnce([connection]);

    const res = await request(buildApp()).delete(
      "/api/canvas/c-1/group/g-1?keepDrafts=false",
    );

    expect(res.status).toBe(200);
    expect(connection.target_draft_ids).toEqual([
      {
        type: "annotation",
        annotation_id: "outside-note",
        anchor_type: "top",
      },
    ]);
    expect(connection.save).toHaveBeenCalledWith(
      expect.objectContaining({ transaction: expect.anything() }),
    );
  });

  it("destroys a connection when deleted Group annotations empty one side", async () => {
    mockTransaction();
    const group = mockGroup();
    const connection = mockConnection();
    CanvasGroup.findAll.mockResolvedValueOnce([group]);
    CanvasDraft.findAll.mockResolvedValueOnce([]);
    CanvasAnnotation.findAll.mockResolvedValueOnce([{ id: "a-1" }]);
    CanvasConnection.findAll.mockResolvedValueOnce([connection]);

    const res = await request(buildApp()).delete(
      "/api/canvas/c-1/group/g-1?keepDrafts=false",
    );

    expect(res.status).toBe(200);
    expect(connection.destroy).toHaveBeenCalledWith(
      expect.objectContaining({ transaction: expect.anything() }),
    );
    expect(connection.save).not.toHaveBeenCalled();
  });
});

describe("DELETE /:canvasId series cleanup", () => {
  it("destroys manual series before the canvas cascade hides the groups", async () => {
    mockTransaction();
    vi.spyOn(Canvas, "destroy").mockResolvedValue(1);
    CanvasGroup.findAll.mockResolvedValueOnce([
      { versus_draft_id: "vd-1" },
      { versus_draft_id: null },
      { versus_draft_id: "vd-2" },
    ]);

    const res = await request(buildApp()).delete("/api/canvas/c-1");

    expect(res.status).toBe(200);
    expect(VersusDraft.destroy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ["vd-1", "vd-2"], origin: "manual" },
      }),
    );
    // Reading the groups has to happen while the canvas still exists.
    expect(VersusDraft.destroy.mock.invocationCallOrder[0]).toBeLessThan(
      Canvas.destroy.mock.invocationCallOrder[0],
    );
  });

  it("skips the series delete when the canvas has no groups", async () => {
    mockTransaction();
    vi.spyOn(Canvas, "destroy").mockResolvedValue(1);
    CanvasGroup.findAll.mockResolvedValueOnce([]);

    const res = await request(buildApp()).delete("/api/canvas/c-1");

    expect(res.status).toBe(200);
    expect(VersusDraft.destroy).not.toHaveBeenCalled();
  });

  it("destroys annotations before Canvas.destroy", async () => {
    mockTransaction();
    vi.spyOn(Canvas, "destroy").mockResolvedValue(1);
    CanvasGroup.findAll.mockResolvedValueOnce([]);

    const res = await request(buildApp()).delete("/api/canvas/c-1");

    expect(res.status).toBe(200);
    expect(CanvasAnnotation.destroy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { canvas_id: "c-1" } }),
    );
    expect(CanvasAnnotation.destroy.mock.invocationCallOrder[0]).toBeLessThan(
      Canvas.destroy.mock.invocationCallOrder[0],
    );
  });

  // The Pool row is the unit of deletion (design §1.4): its FK points pool ->
  // canvas with ON DELETE CASCADE, never the other way, so a bulk canvas
  // delete has to destroy the claimed Pool rows itself or they orphan.
  it("destroys claimed pool rows before Canvas.destroy", async () => {
    mockTransaction();
    vi.spyOn(Canvas, "destroy").mockResolvedValue(1);
    CanvasGroup.findAll.mockResolvedValueOnce([]);
    CanvasPoolPlacement.findAll.mockResolvedValue([
      { pool_id: "p-1" },
      { pool_id: "p-2" },
    ]);

    const res = await request(buildApp()).delete("/api/canvas/c-1");

    expect(res.status).toBe(200);
    expect(Pool.destroy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ["p-1", "p-2"] } }),
    );
    expect(Pool.destroy.mock.invocationCallOrder[0]).toBeLessThan(
      Canvas.destroy.mock.invocationCallOrder[0],
    );
  });
});

describe("DELETE /:canvasId/draft/:draftId draft cleanup", () => {
  function arrangeDraftDelete({ remainingCards = [] } = {}) {
    mockTransaction();
    const canvasDraft = mockCanvasDraft("d-1", null);
    CanvasDraft.findAll
      // Cards matching this canvas + draft.
      .mockResolvedValueOnce([canvasDraft])
      // The unreferenced-draft check.
      .mockResolvedValueOnce(remainingCards)
      // The canvas refresh payload.
      .mockResolvedValue([]);
    return canvasDraft;
  }

  it("destroys the underlying draft once no card references it", async () => {
    const canvasDraft = arrangeDraftDelete();

    const res = await request(buildApp()).delete("/api/canvas/c-1/draft/d-1");

    expect(res.status).toBe(200);
    expect(canvasDraft.destroy).toHaveBeenCalled();
    expect(Draft.destroy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ["d-1"], versus_draft_id: null },
      }),
    );
  });

  it("keeps the draft when another canvas still shows it", async () => {
    arrangeDraftDelete({ remainingCards: [{ draft_id: "d-1" }] });

    const res = await request(buildApp()).delete("/api/canvas/c-1/draft/d-1");

    expect(res.status).toBe(200);
    expect(Draft.destroy).not.toHaveBeenCalled();
  });
});
