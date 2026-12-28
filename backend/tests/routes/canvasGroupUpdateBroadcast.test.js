import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";
import { CanvasGroupUpdatedSchema } from "@draft-sim/shared-types";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const socketService = require("../../middleware/socketService");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasConnection,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../../models/Canvas.js");
const Team = require("../../models/Team");
const canvasMutations = require("../../services/canvasMutations");

/**
 * Which socket event `PUT /:canvasId/group/:groupId` broadcasts.
 *
 * `groupResized` carries dimensions and nothing else — its Zod schema strips
 * the rest — so any request that also changes metadata has to take the
 * `canvasGroupUpdated` branch, which carries the whole Group row. The caller
 * that sends both is a left-edge resize, which since 5a-0 persists the manual
 * size floor (`metadata.manualWidth`/`manualHeight`); a client left on a stale
 * floor would resolve the container to the wrong size on its next drop.
 *
 * Only a series length change (covered in seriesLengthResponse.test.js) still
 * pays for the full `canvasUpdate` snapshot: it creates/destroys Cards.
 */

function buildCanvasApp() {
  const routePath = require.resolve("../../routes/canvas");
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use("/api/canvas", require("../../routes/canvas"));
  return app;
}

let group;

beforeEach(() => {
  vi.restoreAllMocks();
  const transaction = {
    commit: vi.fn().mockResolvedValue(),
    rollback: vi.fn().mockResolvedValue(),
    finished: false,
  };
  group = {
    id: "g-1",
    canvas_id: "c-1",
    name: "Container",
    type: "custom",
    positionX: 100,
    positionY: 100,
    width: 600,
    height: 400,
    versus_draft_id: null,
    metadata: { layout: "grid", gridCols: 3 },
    // Sequelize's `update` mutates the instance, and the route reads
    // `group.width` / `group.positionX` back out for the broadcast.
    update: vi.fn(async function (values) {
      Object.assign(this, values);
    }),
    toJSON() {
      return { ...this };
    },
  };

  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {});
  vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
  vi.spyOn(canvasMutations, "assertCanvasAccess").mockResolvedValue(undefined);
  vi.spyOn(Canvas.sequelize, "transaction").mockImplementation(async (fn) => (typeof fn === "function" ? fn(transaction) : transaction));
  vi.spyOn(Canvas, "findByPk").mockResolvedValue({
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(),
    toJSON: () => ({ id: "c-1" }),
  });
  vi.spyOn(CanvasGroup, "findOne").mockResolvedValue(group);
  vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasConnection, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasAnnotation, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue([]);
  vi.spyOn(Team, "findAll").mockResolvedValue([]);
});

const emittedEvents = () =>
  socketService.emitToRoom.mock.calls.map((call) => call[1]);

describe("PUT /:canvasId/group/:groupId response version", () => {
  it("returns the version the write committed at, with the row read before the commit", async () => {
    const canvasVersion = require("../../services/canvasVersion");
    const bump = vi.spyOn(canvasVersion, "bumpCanvasVersion").mockResolvedValue(57);
    const res = await request(buildCanvasApp())
      .put("/api/canvas/c-1/group/g-1")
      .send({ positionX: 60, width: 640, height: 400 });
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(57);
    expect(socketService.emitToRoom.mock.calls[0][2].version).toBe(57);
    // The response row: read inside the write transaction, AFTER the bump
    // and BEFORE the commit, so it is exactly the state at that version.
    const transaction = CanvasGroup.findOne.mock.calls[0][0].transaction;
    const responseRead = CanvasGroup.findOne.mock.calls.findIndex(
      ([options]) => options.include !== undefined,
    );
    expect(responseRead).toBeGreaterThan(0);
    expect(CanvasGroup.findOne.mock.calls[responseRead][0].transaction).toBe(transaction);
    const readOrder = CanvasGroup.findOne.mock.invocationCallOrder[responseRead];
    expect(bump.mock.invocationCallOrder[0]).toBeLessThan(readOrder);
    expect(readOrder).toBeLessThan(transaction.commit.mock.invocationCallOrder[0]);
  });
});

describe("PUT /:canvasId/group/:groupId broadcast selection", () => {
  // This is the RESIZE route. The container drag — the only caller that ever
  // sent a bare position — commits through `PUT /draft-positions` since 5a-2,
  // where the server fans the delta out over the subtree. A `groupMoved` from
  // here would tell receivers to move child Groups by a left-edge delta that
  // moved the frame's edge, not world space.
  it("never emits groupMoved, even for a bare move", async () => {
    const res = await request(buildCanvasApp())
      .put("/api/canvas/c-1/group/g-1")
      .send({ positionX: 250, positionY: 300 });

    expect(res.status).toBe(200);
    expect(emittedEvents()).not.toContain("groupMoved");
  });

  it("emits groupResized with the new left edge for a left-edge resize", async () => {
    const res = await request(buildCanvasApp())
      .put("/api/canvas/c-1/group/g-1")
      .send({ positionX: 60, width: 640, height: 400 });

    expect(res.status).toBe(200);
    expect(emittedEvents()).toEqual(["groupResized"]);
    expect(socketService.emitToRoom).toHaveBeenCalledWith(
      "c-1",
      "groupResized",
      expect.objectContaining({ groupId: "g-1", positionX: 60 }),
    );
  });

  // GroupResizedSchema requires BOTH dimensions numeric, and the route accepts
  // one or an explicit null — so this would emit an event every client drops.
  it("falls back to canvasGroupUpdated when only one dimension is a number", async () => {
    const res = await request(buildCanvasApp())
      .put("/api/canvas/c-1/group/g-1")
      .send({ positionX: 60, width: 640, height: null });

    expect(res.status).toBe(200);
    expect(emittedEvents()).toEqual(["canvasGroupUpdated"]);
    const [, , payload] = socketService.emitToRoom.mock.calls[0];
    expect(payload.group).toMatchObject({ id: "g-1", positionX: 60, width: 640, height: null });
  });

  it("emits canvasGroupUpdated when a left-edge resize also stores the manual floor", async () => {
    const res = await request(buildCanvasApp())
      .put("/api/canvas/c-1/group/g-1")
      .send({
        positionX: 60,
        width: 640,
        height: 400,
        metadata: { manualWidth: 640, manualHeight: 400 },
      });

    expect(res.status).toBe(200);
    expect(emittedEvents()).toEqual(["canvasGroupUpdated"]);
    const [, , payload] = socketService.emitToRoom.mock.calls[0];
    expect(payload.group.metadata).toMatchObject({ manualWidth: 640, manualHeight: 400 });
    expect(group.update.mock.calls.at(-1)[0].metadata).toMatchObject({
      layout: "grid",
      gridCols: 3,
      manualWidth: 640,
      manualHeight: 400,
    });
  });

  it("emits groupResized for a size-only change", async () => {
    const res = await request(buildCanvasApp())
      .put("/api/canvas/c-1/group/g-1")
      .send({ width: 640, height: 400 });

    expect(res.status).toBe(200);
    expect(emittedEvents()).toEqual(["groupResized"]);
    expect(socketService.emitToRoom).toHaveBeenCalledWith("c-1", "groupResized", {
      version: expect.any(Number),
      canvasId: "c-1",
      groupId: "g-1",
      width: 640,
      height: 400,
    });
  });

  // A rename used to broadcast the whole canvas snapshot (~450 KB per client
  // on a 600-draft canvas). It now carries the one Group row it changed, and
  // the server no longer reads the snapshot at all.
  it("emits a schema-valid canvasGroupUpdated for a rename, without building a snapshot", async () => {
    const res = await request(buildCanvasApp())
      .put("/api/canvas/c-1/group/g-1")
      .send({ name: "Renamed" });

    expect(res.status).toBe(200);
    expect(emittedEvents()).toEqual(["canvasGroupUpdated"]);
    const [room, , payload] = socketService.emitToRoom.mock.calls[0];
    expect(room).toBe("c-1");
    const parsed = CanvasGroupUpdatedSchema.parse(payload);
    // Only the written column: a stale position here would clobber a
    // concurrent move committed through PUT /draft-positions.
    expect(parsed.group).toEqual({ id: "g-1", name: "Renamed" });
    expect(CanvasDraft.findAll).not.toHaveBeenCalled();
    expect(CanvasAnnotation.findAll).not.toHaveBeenCalled();
  });

  it("emits canvasGroupUpdated for a metadata-only change", async () => {
    const res = await request(buildCanvasApp())
      .put("/api/canvas/c-1/group/g-1")
      .send({ metadata: { gameType: "scrim" } });

    expect(res.status).toBe(200);
    expect(emittedEvents()).toEqual(["canvasGroupUpdated"]);
    const [, , payload] = socketService.emitToRoom.mock.calls[0];
    expect(payload.group.metadata).toMatchObject({ layout: "grid", gameType: "scrim" });
  });
});
