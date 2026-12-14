import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const mutations = require("../../services/canvasMutations");
const canvasChanges = require("../../services/canvasChanges");

function app() {
  const route = require.resolve("../../routes/canvas");
  delete require.cache[route];
  const app = express();
  app.use(express.json());
  app.use("/canvas", require("../../routes/canvas"));
  return app;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(mutations, "assertCanvasAccess").mockResolvedValue(undefined);
  vi.spyOn(canvasChanges, "markDraftsSeen").mockResolvedValue(true);
  vi.spyOn(canvasChanges, "markAllSeen").mockResolvedValue(new Date("2026-12-13T12:00:00Z"));
});
afterEach(() => vi.restoreAllMocks());

describe("POST /canvas/:id/changes/seen", () => {
  const AT = "2026-12-13T11:00:00.000Z";
  it("records the seen edit times for the caller (view access is enough)", async () => {
    await request(app())
      .post("/canvas/c1/changes/seen")
      .send({ drafts: [{ id: "d1", at: AT, extra: 1 }] })
      .expect(200);
    expect(mutations.assertCanvasAccess).toHaveBeenCalledWith({ userId: "u1", canvasId: "c1", level: "view" });
    expect(canvasChanges.markDraftsSeen).toHaveBeenCalledWith({
      canvasId: "c1",
      userId: "u1",
      drafts: [{ id: "d1", at: AT }],
    });
  });

  it.each([[{}], [{ drafts: [] }], [{ drafts: ["d1"] }], [{ drafts: [{ id: "d1", at: "nope" }] }]])(
    "refuses a bad body %j",
    async (body) => {
      await request(app()).post("/canvas/c1/changes/seen").send(body).expect(400);
      expect(canvasChanges.markDraftsSeen).not.toHaveBeenCalled();
    },
  );

  it("403 when the caller has no membership row", async () => {
    canvasChanges.markDraftsSeen.mockResolvedValue(false);
    await request(app()).post("/canvas/c1/changes/seen").send({ drafts: [{ id: "d1", at: AT }] }).expect(403);
  });
});

describe("POST /canvas/:id/changes/seen-all", () => {
  it("moves the caller's cutoff to now and returns it", async () => {
    const res = await request(app()).post("/canvas/c1/changes/seen-all").expect(200);
    expect(res.body.since).toBe("2026-12-13T12:00:00.000Z");
    expect(canvasChanges.markAllSeen).toHaveBeenCalledWith({ canvasId: "c1", userId: "u1" });
  });

  it("refused access is a 403, not a 500", async () => {
    mutations.assertCanvasAccess.mockRejectedValue(new mutations.NotAuthorizedError());
    await request(app()).post("/canvas/c1/changes/seen-all").expect(403);
    expect(canvasChanges.markAllSeen).not.toHaveBeenCalled();
  });
});
