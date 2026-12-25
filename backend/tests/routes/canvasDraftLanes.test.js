import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";
import { CanvasDraftUpdatedSchema } from "@draft-sim/shared-types";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const socketService = require("../../middleware/socketService");
const { Canvas, CanvasDraft, CanvasGroup, CanvasConnection, CanvasAnnotation, CanvasPoolPlacement } =
  require("../../models/Canvas");
const Draft = require("../../models/Draft");
const { DRAFT_ATTRIBUTES } = require("../../routes/canvasProjections");
const mutations = require("../../services/canvasMutations");
const canvasVersion = require("../../services/canvasVersion");
let transaction;
let draft;
let placements;

function app() {
  const route = require.resolve("../../routes/canvas");
  delete require.cache[route];
  const app = express();
  app.use(express.json());
  app.use("/canvas", require("../../routes/canvas"));
  return app;
}
const put = (body) => request(app()).put("/canvas/c1/draft/d1/lanes").send(body);

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(mutations, "assertCanvasAccess").mockResolvedValue(undefined);
  transaction = { commit: vi.fn(async () => { transaction.finished = "commit"; }),
    rollback: vi.fn(async () => { transaction.finished = "rollback"; }) };
  vi.spyOn(Draft.sequelize, "transaction").mockImplementation(async (fn) => (typeof fn === "function" ? fn(transaction) : transaction));
  draft = { picks: [...Array(10).fill("Ban"), "Ahri", "Aatrox"],
    lanes: { Ahri: "mid", Aatrox: "top" }, update: vi.fn(async (changes) => Object.assign(draft, changes)) };
  vi.spyOn(Draft, "findOne").mockResolvedValue(draft);
  vi.spyOn(CanvasDraft, "findOne").mockResolvedValue({ is_locked: true });
  placements = [{ canvas_id: "c1" }];
  vi.spyOn(CanvasDraft, "findAll").mockImplementation(async (query) =>
    query?.where?.draft_id ? placements : [{ draft_id: "d1", Draft: { lanes: draft.lanes } }]);
  for (const model of [CanvasGroup, CanvasConnection, CanvasAnnotation, CanvasPoolPlacement]) {
    vi.spyOn(model, "findAll").mockResolvedValue([]);
  }
  vi.spyOn(Canvas, "findByPk").mockResolvedValue({
    changed: vi.fn(), save: vi.fn(), toJSON: () => ({ id: "c1" }),
  });
  vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("PUT draft lanes", () => {
  it("allows locked cards, swaps lanes under a row lock, marks edited and broadcasts a lanes delta", async () => {
    const response = await put({ champion: "Ahri", lane: "top" }).expect(200);
    expect(response.body).toEqual({ lanes: { Ahri: "top", Aatrox: "mid" } });
    expect(mutations.assertCanvasAccess).toHaveBeenCalledWith({ userId: "u1", canvasId: "c1", level: "edit" });
    expect(CanvasDraft.findOne).toHaveBeenCalledWith({
      where: { canvas_id: "c1", draft_id: "d1" }, transaction,
    });
    expect(Draft.findOne).toHaveBeenCalledWith({ where: { id: "d1" }, lock: true, transaction });
    expect(draft.update).toHaveBeenCalledWith({
      lanes: response.body.lanes, lanesEdited: true,
      last_edited_at: expect.any(Date), last_edited_by: "u1",
    }, { transaction });
    expect(transaction.commit).toHaveBeenCalledOnce();
    // A delta, not the canvas snapshot: this Draft's lanes and its
    // "changed since your last visit" stamp, nothing else.
    expect(socketService.emitToRoom).toHaveBeenCalledWith("c1", "canvasDraftUpdated", {
      version: expect.any(Number), canvasId: "c1", draftId: "d1", placement: {},
      draft: { lanes: response.body.lanes, last_edited_at: expect.any(Date), last_edited_by: "u1" },
    });
    const wire = JSON.parse(JSON.stringify(socketService.emitToRoom.mock.calls[0][2]));
    expect(CanvasDraftUpdatedSchema.safeParse(wire).success).toBe(true);
    // No snapshot was built for it; structural snapshots still carry lanes.
    expect(CanvasDraft.findAll.mock.calls.some(([q]) => q?.include)).toBe(false);
    expect(DRAFT_ATTRIBUTES).toContain("lanes");
    expect(DRAFT_ATTRIBUTES).not.toContain("lanesEdited");
  });
  it("sends each canvas holding the draft the delta", async () => {
    placements = [{ canvas_id: "c1" }, { canvas_id: "c2" }];
    await put({ champion: "Ahri", lane: "top" }).expect(200);
    expect(socketService.emitToRoom.mock.calls.map(([room, event]) => [room, event]))
      .toEqual([["c1", "canvasDraftUpdated"], ["c2", "canvasDraftUpdated"]]);
    expect(CanvasDraft.findAll).toHaveBeenCalledWith({
      where: { draft_id: "d1" }, attributes: ["canvas_id"], raw: true, transaction,
    });
    // Each room gets its own canvas's version, bumped inside the write
    // transaction (before commit), in canvas id order.
    const versions = socketService.emitToRoom.mock.calls.map(([, , payload]) => payload.version);
    expect(versions[1]).toBe(versions[0] + 1);
    expect(socketService.emitToRoom.mock.calls.map(([, , payload]) => payload.canvasId))
      .toEqual(["c1", "c2"]);
  });
  it("bumps the canvas versions inside the write transaction", async () => {
    const bump = vi.spyOn(canvasVersion, "bumpCanvasVersions");
    await put({ champion: "Ahri", lane: "top" }).expect(200);
    expect(bump).toHaveBeenCalledWith(["c1", "c1"], transaction);
    expect(bump.mock.invocationCallOrder[0])
      .toBeLessThan(transaction.commit.mock.invocationCallOrder[0]);
  });
  it("clears a lane with the same response shape", async () => {
    draft.lanes = { Ahri: "mid" };
    expect((await put({ champion: "Ahri", lane: null }).expect(200)).body).toEqual({ lanes: null });
    expect(draft.lanesEdited).toBe(true);
  });
  it("rejects viewers", async () => {
    mutations.assertCanvasAccess.mockRejectedValueOnce(new mutations.NotAuthorizedError());
    await put({ champion: "Ahri", lane: "top" }).expect(403);
    expect(Draft.sequelize.transaction).not.toHaveBeenCalled();
  });
  it("rejects a draft outside this canvas", async () => {
    CanvasDraft.findOne.mockResolvedValueOnce(null);
    await put({ champion: "Ahri", lane: "top" }).expect(404);
    expect(Draft.findOne).not.toHaveBeenCalled();
    expect(transaction.rollback).toHaveBeenCalledOnce();
  });
  for (const body of [{}, { champion: "", lane: "top" }, { champion: "Ahri", lane: "adc" },
    { champion: 7, lane: null }, { champion: "Ahri" }]) {
    it("rejects malformed body " + JSON.stringify(body), async () => {
      await put(body).expect(400);
      expect(Draft.sequelize.transaction).not.toHaveBeenCalled();
    });
  }
  for (const champion of ["Ban", "NotPicked"]) {
    it("rejects non-pick " + champion, async () => {
      await put({ champion, lane: "mid" }).expect(400);
      expect(draft.update).not.toHaveBeenCalled();
      expect(transaction.rollback).toHaveBeenCalledOnce();
      expect(socketService.emitToRoom).not.toHaveBeenCalled();
    });
  }
  it("rolls back failed writes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    draft.update.mockRejectedValueOnce(new Error("write failed"));
    await put({ champion: "Ahri", lane: "top" }).expect(500);
    expect(transaction.rollback).toHaveBeenCalledOnce();
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });
});
