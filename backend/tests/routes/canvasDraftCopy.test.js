import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const sockets = require("../../middleware/socketService");
const { Canvas, CanvasDraft, CanvasGroup, CanvasConnection, CanvasAnnotation, CanvasPoolPlacement } =
  require("../../models/Canvas");
const Draft = require("../../models/Draft");
const mutations = require("../../services/canvasMutations");
const original = {
  id: "old", owner_id: "owner", public: true, type: "versus",
  versus_draft_id: "series", seriesIndex: 2, picksVersion: 8, lastPickMutationId: "mutation",
  name: "Game", picks: Array(20).fill("Ahri"), description: "Notes", icon: "icon",
  winner: "red", completed: true, completedAt: "2026-11-20T12:00:00Z",
  firstPick: "red", blueSideTeam: 2, lanes: { Ahri: "mid" }, lanesEdited: true,
};
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "copier" }; next();
  });
  vi.spyOn(mutations, "assertCanvasAccess").mockResolvedValue(undefined);
  vi.spyOn(CanvasDraft, "findOne").mockResolvedValue({
    Draft: original, positionX: 10, positionY: 20, group_id: null, is_locked: true,
    team1Name: "One", team2Name: "Two",
  });
  vi.spyOn(Draft, "create").mockImplementation(async (values) => ({
    id: "new", toJSON: () => ({ ...values, id: "new" }),
  }));
  vi.spyOn(CanvasDraft, "create").mockImplementation(async (values) => ({
    toJSON: () => values,
  }));
  for (const model of [CanvasDraft, CanvasGroup, CanvasConnection, CanvasAnnotation, CanvasPoolPlacement]) {
    vi.spyOn(model, "findAll").mockResolvedValue([]);
  }
  vi.spyOn(Canvas, "findByPk").mockResolvedValue({
    changed: vi.fn(), save: vi.fn(), toJSON: () => ({ id: "c1" }),
  });
  vi.spyOn(sockets, "emitToRoom").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("copy draft game fields", () => {
  it("copies all game fields and deliberately resets identity, membership, ownership, privacy, history and lock", async () => {
    const path = require.resolve("../../routes/canvas"); delete require.cache[path];
    const app = express(); app.use(express.json()); app.use("/canvas", require("../../routes/canvas"));
    const response = await request(app).post("/canvas/c1/draft/old/copy").send({}).expect(201);
    const written = Draft.create.mock.calls[0][0];
    for (const key of ["picks", "description", "icon", "winner", "completed", "completedAt",
      "firstPick", "blueSideTeam", "lanes", "lanesEdited"]) {
      expect(written[key], key).toEqual(original[key]);
    }
    expect(written.name).toBe("Game (Copy)");
    expect(written.owner_id).toBe("copier");
    expect(written.public).toBe(false);
    expect(written.type).toBe("canvas");
    for (const key of ["id", "versus_draft_id", "seriesIndex", "picksVersion", "lastPickMutationId", "is_locked"]) {
      expect(Object.hasOwn(written, key), key).toBe(false);
    }
    const card = CanvasDraft.create.mock.calls[0][0];
    expect(card.is_locked).toBe(false);
    expect(card.source_type).toBe("canvas");
    expect(card.team1Name).toBe("One"); expect(card.team2Name).toBe("Two");
    expect(response.body.canvasDraft.Draft.lanes).toEqual(original.lanes);
    expect(CanvasDraft.findOne.mock.calls[0][0].include).toEqual([{ model: Draft }]);
  });
});
