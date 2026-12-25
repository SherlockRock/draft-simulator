import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";
import { CanvasMetaUpdatedSchema } from "@draft-sim/shared-types";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const socketService = require("../../middleware/socketService");
const {
  Canvas,
  CanvasDraft,
  CanvasGroup,
  CanvasConnection,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../../models/Canvas");
const canvasMutations = require("../../services/canvasMutations");

/**
 * Canvas rename and card-layout changes touch only the canvas row. They used
 * to rebuild and broadcast the whole canvas snapshot (six queries, ~450 KB per
 * client on a 600-draft canvas); they now broadcast `canvasMetaUpdated`.
 */

function buildApp() {
  const routePath = require.resolve("../../routes/canvas");
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use("/api/canvas", require("../../routes/canvas"));
  return app;
}

let canvasRow;

beforeEach(() => {
  vi.restoreAllMocks();
  // Managed transactions (sequelize.transaction(cb)) run the callback.
  vi.spyOn(Canvas.sequelize, "transaction").mockImplementation(async (fn) => fn({}));
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(canvasMutations, "assertCanvasAccess").mockResolvedValue(undefined);
  vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {});
  canvasRow = {
    id: "c-1",
    name: "Old",
    description: "d",
    icon: "",
    cardLayout: "vertical",
    save: vi.fn().mockResolvedValue(undefined),
    toJSON() {
      const { save: _save, toJSON: _toJSON, ...rest } = this;
      return rest;
    },
  };
  vi.spyOn(Canvas, "findByPk").mockResolvedValue(canvasRow);
  for (const model of [
    CanvasDraft,
    CanvasGroup,
    CanvasConnection,
    CanvasAnnotation,
    CanvasPoolPlacement,
  ]) {
    vi.spyOn(model, "findAll").mockResolvedValue([]);
  }
});

const snapshotQueried = () =>
  [
    CanvasDraft,
    CanvasGroup,
    CanvasConnection,
    CanvasAnnotation,
    CanvasPoolPlacement,
  ].some((model) => model.findAll.mock.calls.length > 0);

describe("canvas meta broadcasts", () => {
  it("a rename broadcasts canvasMetaUpdated with name/description/icon", async () => {
    const res = await request(buildApp())
      .patch("/api/canvas/c-1/name")
      .send({ name: "New", description: "", icon: "🎯" });

    expect(res.status).toBe(200);
    expect(res.body.canvas).toMatchObject({ id: "c-1", name: "New" });
    expect(socketService.emitToRoom).toHaveBeenCalledTimes(1);
    const [room, event, payload] = socketService.emitToRoom.mock.calls[0];
    expect(room).toBe("c-1");
    expect(event).toBe("canvasMetaUpdated");
    expect(payload).toEqual({
      version: expect.any(Number),
      canvasId: "c-1",
      name: "New",
      description: "",
      icon: "🎯",
    });
    expect(CanvasMetaUpdatedSchema.safeParse(payload).success).toBe(true);
    expect(snapshotQueried()).toBe(false);
  });

  it("a card-layout change broadcasts only the layout", async () => {
    const res = await request(buildApp())
      .patch("/api/canvas/c-1/card-layout")
      .send({ cardLayout: "wide" });

    expect(res.status).toBe(200);
    expect(socketService.emitToRoom).toHaveBeenCalledWith(
      "c-1",
      "canvasMetaUpdated",
      {
        version: expect.any(Number),
        canvasId: "c-1",
        cardLayout: "wide",
      },
    );
    expect(snapshotQueried()).toBe(false);
  });

  it("a rejected layout broadcasts nothing", async () => {
    const res = await request(buildApp())
      .patch("/api/canvas/c-1/card-layout")
      .send({ cardLayout: "bogus" });

    expect(res.status).toBe(400);
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });
});
