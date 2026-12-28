import { beforeEach, describe, expect, it, vi } from "vitest";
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
  CanvasConnection,
  CanvasGroup,
  CanvasAnnotation,
} = require("../../models/Canvas.js");

function buildApp() {
  const routePath = require.resolve("../../routes/canvas");
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use("/api/canvas", require("../../routes/canvas"));
  return app;
}

function connectionRow(overrides = {}) {
  const row = {
    id: "connection-1",
    canvas_id: "c1",
    source_draft_ids: [],
    target_draft_ids: [],
    vertices: [],
    style: "solid",
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(),
    toJSON: () => ({
      id: row.id,
      canvas_id: row.canvas_id,
      source_draft_ids: row.source_draft_ids,
      target_draft_ids: row.target_draft_ids,
      vertices: row.vertices,
      style: row.style,
    }),
    ...overrides,
  };
  return row;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {});
  vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
  vi.spyOn(Canvas, "findByPk").mockResolvedValue({
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(),
  });
  vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([{ draft_id: "d1" }]);
  vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([{ id: "g1" }]);
  vi.spyOn(CanvasAnnotation, "findAll").mockResolvedValue([{ id: "a1" }]);
  vi.spyOn(CanvasConnection, "findAll").mockResolvedValue([]);
});

// The connection routes broadcast the canvas's full connection list. They
// used to read it after res.json, so a failure there reached the catch's
// res.status(500) on a sent response: ERR_HTTP_HEADERS_SENT thrown out of the
// handler, which exits the process. Then the read moved first and a failure
// became a 500, but the write had already committed, so a client retry made a
// duplicate. Now the write answers success and the broadcast is skipped
// (clients replace their list with allConnections, so it cannot go without).
describe("connection routes when the connection list read fails", () => {
  const readFails = () =>
    CanvasConnection.findAll.mockRejectedValue(new Error("db down"));

  it("POST /connections answers 201 and does not broadcast", async () => {
    vi.spyOn(CanvasConnection, "create").mockResolvedValue(connectionRow());
    readFails();
    const res = await request(buildApp())
      .post("/api/canvas/c1/connections")
      .send({
        sourceDraftIds: [{ draftId: "d1" }],
        targetDraftIds: [{ draftId: "d1" }],
      });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });

  it("PATCH /connections/:id answers 200 and does not broadcast", async () => {
    vi.spyOn(CanvasConnection, "findOne").mockResolvedValue(
      connectionRow({
        source_draft_ids: [
          { type: "draft", draft_id: "d1", anchor_type: "right" },
        ],
      }),
    );
    readFails();
    const res = await request(buildApp())
      .patch("/api/canvas/c1/connections/22222222-2222-4222-8222-222222222222")
      .send({ addTarget: { draftId: "d1" } });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });

  it("DELETE /connections/:id answers 200 and does not broadcast", async () => {
    vi.spyOn(CanvasConnection, "destroy").mockResolvedValue(1);
    readFails();
    const res = await request(buildApp()).delete(
      "/api/canvas/c1/connections/22222222-2222-4222-8222-222222222222",
    );
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });

  it("POST /connections/:id/vertices answers 201 and does not broadcast", async () => {
    vi.spyOn(CanvasConnection, "findOne").mockResolvedValue(connectionRow());
    readFails();
    const res = await request(buildApp())
      .post("/api/canvas/c1/connections/22222222-2222-4222-8222-222222222222/vertices")
      .send({ x: 10, y: 20 });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });

  it("still broadcasts the list after a successful create", async () => {
    vi.spyOn(CanvasConnection, "create").mockResolvedValue(connectionRow());
    CanvasConnection.findAll.mockResolvedValue([{ id: "connection-1" }]);
    const res = await request(buildApp())
      .post("/api/canvas/c1/connections")
      .send({
        sourceDraftIds: [{ draftId: "d1" }],
        targetDraftIds: [{ draftId: "d1" }],
      });
    expect(res.status).toBe(201);
    expect(socketService.emitToRoom).toHaveBeenCalledWith(
      "c1",
      "connectionCreated",
      expect.objectContaining({ allConnections: [{ id: "connection-1" }] }),
    );
  });
});
