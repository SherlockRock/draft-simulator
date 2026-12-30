import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const CANVAS = "11111111-1111-4111-8111-111111111111";
const CONNECTION = "22222222-2222-4222-8222-222222222222";
const VERTEX = "33333333-3333-4333-8333-333333333333";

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
    id: CONNECTION,
    canvas_id: CANVAS,
    source_draft_ids: [{ type: "draft", draft_id: "d1", anchor_type: "top" }],
    target_draft_ids: [],
    vertices: [{ id: VERTEX, x: 1, y: 2 }],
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

// Every connection and vertex mutation, with the call that commits it.
const routes = [
  {
    name: "POST /connections",
    status: 201,
    arrange: () =>
      vi.spyOn(CanvasConnection, "create").mockResolvedValue(connectionRow()),
    committed: () => CanvasConnection.create,
    send: (app) =>
      request(app)
        .post(`/api/canvas/${CANVAS}/connections`)
        .send({
          sourceDraftIds: [{ draftId: "d1" }],
          targetDraftIds: [{ draftId: "d1" }],
        }),
  },
  {
    name: "PATCH /connections/:id",
    status: 200,
    arrange: () => {
      const row = connectionRow();
      vi.spyOn(CanvasConnection, "findOne").mockResolvedValue(row);
      return row;
    },
    committed: (row) => row.save,
    send: (app) =>
      request(app)
        .patch(`/api/canvas/${CANVAS}/connections/${CONNECTION}`)
        .send({ addTarget: { draftId: "d1" } }),
  },
  {
    name: "DELETE /connections/:id",
    status: 200,
    arrange: () => vi.spyOn(CanvasConnection, "destroy").mockResolvedValue(1),
    committed: () => CanvasConnection.destroy,
    send: (app) =>
      request(app).delete(`/api/canvas/${CANVAS}/connections/${CONNECTION}`),
  },
  {
    name: "POST /connections/:id/vertices",
    status: 201,
    arrange: () => {
      const row = connectionRow();
      vi.spyOn(CanvasConnection, "findOne").mockResolvedValue(row);
      return row;
    },
    committed: (row) => row.save,
    send: (app) =>
      request(app)
        .post(`/api/canvas/${CANVAS}/connections/${CONNECTION}/vertices`)
        .send({ x: 10, y: 20 }),
  },
  {
    name: "PUT /connections/:id/vertices/:vertexId",
    status: 200,
    arrange: () => {
      const row = connectionRow();
      vi.spyOn(CanvasConnection, "findOne").mockResolvedValue(row);
      return row;
    },
    committed: (row) => row.save,
    send: (app) =>
      request(app)
        .put(
          `/api/canvas/${CANVAS}/connections/${CONNECTION}/vertices/${VERTEX}`,
        )
        .send({ x: 10, y: 20 }),
  },
  {
    name: "DELETE /connections/:id/vertices/:vertexId",
    status: 200,
    arrange: () => {
      const row = connectionRow();
      vi.spyOn(CanvasConnection, "findOne").mockResolvedValue(row);
      return row;
    },
    committed: (row) => row.save,
    send: (app) =>
      request(app).delete(
        `/api/canvas/${CANVAS}/connections/${CONNECTION}/vertices/${VERTEX}`,
      ),
  },
];

let unhandled;
const onUnhandled = (reason) => unhandled.push(reason);

beforeEach(() => {
  vi.restoreAllMocks();
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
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

afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

// A 500 after the write committed tells the client the write failed; a retry
// then creates a duplicate. Once the mutation is durable the route answers
// success, and the timestamp touch, the read for the broadcast and the
// broadcast itself are best-effort.
describe("connection and vertex routes after the write commits", () => {
  for (const route of routes) {
    it(`${route.name} answers ${route.status} once when the timestamp touch fails`, async () => {
      const row = route.arrange();
      Canvas.findByPk.mockRejectedValue(new Error("db blip"));
      const res = await route.send(buildApp());
      await settle();
      expect(res.status).toBe(route.status);
      expect(res.body.success).toBe(true);
      expect(route.committed(row)).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    });

    it(`${route.name} answers ${route.status} and no ERR_HTTP_HEADERS_SENT when the broadcast throws`, async () => {
      const row = route.arrange();
      socketService.emitToRoom.mockImplementation(() => {
        throw new Error("socket layer exploded");
      });
      const res = await route.send(buildApp());
      await settle();
      expect(res.status).toBe(route.status);
      expect(res.body.success).toBe(true);
      expect(route.committed(row)).toHaveBeenCalledTimes(1);
      expect(socketService.emitToRoom).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    });
  }

  it("POST /connections answers 201 with one create when the list read fails", async () => {
    vi.spyOn(CanvasConnection, "create").mockResolvedValue(connectionRow());
    CanvasConnection.findAll.mockRejectedValue(new Error("db down"));
    const res = await routes[0].send(buildApp());
    await settle();
    expect(res.status).toBe(201);
    expect(res.body.connection.id).toBe(CONNECTION);
    expect(CanvasConnection.create).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  });
});

describe("malformed connection id", () => {
  const malformed = [
    ["PATCH", (app) => request(app).patch(`/api/canvas/${CANVAS}/connections/nope`).send({ addTarget: { draftId: "d1" } })],
    ["DELETE", (app) => request(app).delete(`/api/canvas/${CANVAS}/connections/nope`)],
    ["POST vertex", (app) => request(app).post(`/api/canvas/${CANVAS}/connections/nope/vertices`).send({ x: 1, y: 2 })],
    ["PUT vertex", (app) => request(app).put(`/api/canvas/${CANVAS}/connections/nope/vertices/${VERTEX}`).send({ x: 1, y: 2 })],
    ["DELETE vertex", (app) => request(app).delete(`/api/canvas/${CANVAS}/connections/nope/vertices/${VERTEX}`)],
  ];

  for (const [name, send] of malformed) {
    it(`${name} answers 400 without querying`, async () => {
      // What Postgres does with a non-uuid in a uuid column.
      const castError = new Error('invalid input syntax for type uuid: "nope"');
      vi.spyOn(CanvasConnection, "findOne").mockRejectedValue(castError);
      vi.spyOn(CanvasConnection, "destroy").mockRejectedValue(castError);
      const res = await send(buildApp());
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Invalid connection id");
      expect(CanvasConnection.findOne).not.toHaveBeenCalled();
      expect(CanvasConnection.destroy).not.toHaveBeenCalled();
    });
  }
});
