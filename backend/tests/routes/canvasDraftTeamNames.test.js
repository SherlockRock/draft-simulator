import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";
import { CanvasDraftUpdatedSchema } from "@draft-sim/shared-types";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const socketService = require("../../middleware/socketService");
const { Canvas, CanvasDraft, CanvasGroup, CanvasConnection, CanvasAnnotation, CanvasPoolPlacement } =
  require("../../models/Canvas");
const Draft = require("../../models/Draft.js");
// The route destructures assertCanvasAccess at module load, so the spy must be
// installed BEFORE buildApp() re-requires the router — which is why buildApp
// deletes the route from the require cache on every call.
const canvasMutations = require("../../services/canvasMutations");

const CANVAS_ID = "canvas-1";
const DRAFT_ID = "draft-1";

function buildApp() {
  // Re-require the router each time so route-level module state is fresh.
  const routePath = require.resolve("../../routes/canvas");
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use("/api/canvas", require("../../routes/canvas"));
  return app;
}

// The row the route mutates; assertions read its .update calls.
let canvasDraftRow;
// The same Card as the canvas projection returns it after the write.
const projectedRow = {
  draft_id: DRAFT_ID,
  positionX: 1,
  positionY: 2,
  group_id: null,
  team1Name: "T1",
  team2Name: null,
  Draft: {
    id: DRAFT_ID,
    name: "Game 1",
    picks: [],
    type: "canvas",
    winner: "red",
    completed: true,
    blueSideTeam: 2,
    firstPick: "blue",
    completedAt: new Date("2026-12-01T00:00:00Z"),
    last_edited_at: new Date("2026-12-01T00:00:00Z"),
    last_edited_by: "user-1",
    VersusDraft: { origin: null, league_series_id: null },
  },
};

beforeEach(() => {
  vi.restoreAllMocks();
  // Managed transactions (sequelize.transaction(cb)) run the callback.
  vi.spyOn(Canvas.sequelize, "transaction").mockImplementation(async (fn) => fn({}));
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "user-1" };
    next();
  });
  canvasDraftRow = { update: vi.fn().mockResolvedValue(undefined) };
  // The write path reads the model instance; the broadcast reads the one row
  // back through the canvas projection (raw + nest), as the snapshot would.
  vi.spyOn(CanvasDraft, "findOne").mockImplementation(async (query) =>
    query?.raw ? projectedRow : canvasDraftRow,
  );
  vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasConnection, "findAll").mockResolvedValue([]);
  // A group carrying a linked Team proves TEAM_INCLUDE survived the broadcast.
  vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([
    {
      toJSON: () => ({ id: "g1", Team1: { id: "t1", name: "T1" } }),
      id: "g1",
      Team1: { id: "t1", name: "T1" },
    },
  ]);
  vi.spyOn(Canvas, "findByPk").mockResolvedValue({
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(undefined),
    toJSON: () => ({ id: CANVAS_ID }),
  });
  vi.spyOn(canvasMutations, "assertCanvasAccess").mockResolvedValue(undefined);
  vi.spyOn(CanvasAnnotation, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue([]);
  vi.spyOn(Draft, "update").mockResolvedValue([1]);
  // Names are esclub's on an imported game (S3 Q3 A); this card's series is not.
  vi.spyOn(Draft, "findOne").mockResolvedValue(null);
  vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {});
});

describe("PUT /canvas/:canvasId/draft/:draftId team names", () => {
  it("persists both names onto the CanvasDraft row", async () => {
    await request(buildApp())
      .put(`/api/canvas/${CANVAS_ID}/draft/${DRAFT_ID}`)
      .send({ team1Name: "T1", team2Name: "Gen.G" })
      .expect(200);

    expect(canvasDraftRow.update).toHaveBeenCalledWith(
      expect.objectContaining({ team1Name: "T1", team2Name: "Gen.G" }),
      { transaction: expect.anything() },
    );
  });

  it("stores a blank name as null so it inherits again", async () => {
    await request(buildApp())
      .put(`/api/canvas/${CANVAS_ID}/draft/${DRAFT_ID}`)
      .send({ team1Name: "   " })
      .expect(200);

    expect(canvasDraftRow.update).toHaveBeenCalledWith(
      expect.objectContaining({ team1Name: null }),
      { transaction: expect.anything() },
    );
  });

  it("rejects a user without edit access", async () => {
    canvasMutations.assertCanvasAccess.mockRejectedValueOnce(
      new canvasMutations.NotAuthorizedError(),
    );
    await request(buildApp())
      .put(`/api/canvas/${CANVAS_ID}/draft/${DRAFT_ID}`)
      .send({ team1Name: "T1" })
      .expect(403);
    expect(canvasDraftRow.update).not.toHaveBeenCalled();
  });

  // A delta, not the canvas snapshot: the snapshot was ~450 KB per client on
  // a 600-draft canvas, and its hand-built predecessor once stripped
  // Team1/Team2 from every client's groups. The delta carries no groups at
  // all, so that regression class cannot recur through this route.
  it("broadcasts a schema-valid canvasDraftUpdated delta and builds no snapshot", async () => {
    const emitted = [];
    socketService.emitToRoom.mockImplementation((room, event, payload) => {
      emitted.push({ room, event, payload });
    });

    await request(buildApp())
      .put(`/api/canvas/${CANVAS_ID}/draft/${DRAFT_ID}`)
      .send({ team1Name: "T1" })
      .expect(200);

    // The written field plus the "changed since your last visit" stamp: a
    // card team name is a content edit.
    expect(emitted).toEqual([
      {
        room: CANVAS_ID,
        event: "canvasDraftUpdated",
        payload: {
          version: expect.any(Number),
          canvasId: CANVAS_ID,
          draftId: DRAFT_ID,
          placement: { team1Name: "T1" },
          draft: {
            last_edited_at: projectedRow.Draft.last_edited_at,
            last_edited_by: "user-1",
          },
        },
      },
    ]);
    expect(Draft.update).toHaveBeenCalledWith(
      expect.objectContaining({ last_edited_by: "user-1" }),
      { where: { id: DRAFT_ID }, transaction: expect.anything() },
    );
    const wire = JSON.parse(JSON.stringify(emitted[0].payload));
    expect(CanvasDraftUpdatedSchema.safeParse(wire).success).toBe(true);
    expect(CanvasGroup.findAll).not.toHaveBeenCalled();
    expect(CanvasDraft.findAll).not.toHaveBeenCalled();
  });

  it("bumps the canvas version inside the write transaction, after the writes", async () => {
    const tx = { id: "tx" };
    Canvas.sequelize.transaction.mockImplementation(async (fn) => fn(tx));
    const canvasVersion = require("../../services/canvasVersion");
    const bump = vi.spyOn(canvasVersion, "bumpCanvasVersion").mockResolvedValue(41);
    const emitted = [];
    socketService.emitToRoom.mockImplementation((room, event, payload) => {
      emitted.push(payload);
    });

    await request(buildApp())
      .put(`/api/canvas/${CANVAS_ID}/draft/${DRAFT_ID}`)
      .send({ team1Name: "T1", winner: "blue" })
      .expect(200);

    expect(bump).toHaveBeenCalledWith(CANVAS_ID, tx);
    expect(canvasDraftRow.update).toHaveBeenCalledWith({ team1Name: "T1" }, { transaction: tx });
    expect(bump.mock.invocationCallOrder[0]).toBeGreaterThan(
      Draft.update.mock.invocationCallOrder[0],
    );
    expect(emitted[0].version).toBe(41);
  });

  it("does not bump the version for a write it does not broadcast", async () => {
    const canvasVersion = require("../../services/canvasVersion");
    const bump = vi.spyOn(canvasVersion, "bumpCanvasVersion");
    await request(buildApp())
      .put(`/api/canvas/${CANVAS_ID}/draft/${DRAFT_ID}`)
      .send({ positionX: 5 })
      .expect(200);
    expect(bump).not.toHaveBeenCalled();
  });

  it("puts the game fields on the delta but keeps completedAt off the wire", async () => {
    vi.spyOn(Draft, "update").mockResolvedValue([1]);
    const emitted = [];
    socketService.emitToRoom.mockImplementation((room, event, payload) => {
      emitted.push({ room, event, payload });
    });

    await request(buildApp())
      .put(`/api/canvas/${CANVAS_ID}/draft/${DRAFT_ID}`)
      .send({ winner: "red", blueSideTeam: 2 })
      .expect(200);

    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe("canvasDraftUpdated");
    expect(emitted[0].payload.draft).toEqual({
      winner: "red",
      completed: true,
      blueSideTeam: 2,
      last_edited_at: projectedRow.Draft.last_edited_at,
      last_edited_by: "user-1",
      // The result moved, so `playedAt` rides along (null: not a live game).
      playedAt: null,
    });
    expect(emitted[0].payload.draft).not.toHaveProperty("completedAt");
    const wire = JSON.parse(JSON.stringify(emitted[0].payload));
    expect(CanvasDraftUpdatedSchema.safeParse(wire).success).toBe(true);
  });

  it("does not broadcast a position-only write", async () => {
    await request(buildApp())
      .put(`/api/canvas/${CANVAS_ID}/draft/${DRAFT_ID}`)
      .send({ positionX: 5, positionY: 6 })
      .expect(200);
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });
});
