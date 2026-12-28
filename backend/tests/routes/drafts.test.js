import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const socketService = require("../../middleware/socketService");
const Draft = require("../../models/Draft");
// Required as a namespace, not destructured: the route re-requires this module
// at call time, so a spy has to be installed on the shared exports object.
const helpers = require("../../helpers");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasConnection,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../../models/Canvas.js");

const EDIT_FORBIDDEN =
  "Forbidden: You don't have permission to edit this canvas";

function loadRouter() {
  const routePath = require.resolve("../../routes/drafts");
  delete require.cache[routePath];
  return require("../../routes/drafts");
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/drafts", loadRouter());
  return app;
}

function mockCanvasAccess(permissions) {
  vi.spyOn(UserCanvas, "findOne").mockResolvedValue(
    permissions ? { permissions } : null,
  );
}

function mockDraft({ ownerId = "owner-1" } = {}) {
  return {
    id: "d-1",
    owner_id: ownerId,
    name: "Draft",
    public: false,
    type: "canvas",
    description: "",
    icon: "",
    save: vi.fn().mockResolvedValue(),
    toJSON() {
      return {
        id: this.id,
        owner_id: this.owner_id,
        name: this.name,
        public: this.public,
        type: this.type,
        description: this.description,
        icon: this.icon,
      };
    },
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  // Managed transactions (sequelize.transaction(cb)) run the callback.
  vi.spyOn(Canvas.sequelize, "transaction").mockImplementation(async (fn) => fn({}));
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {});
  vi.spyOn(CanvasAnnotation, "findAll").mockResolvedValue([]);
  vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue([]);
});

describe("draft route canvas access", () => {
  it("POST / with canvas_id returns original 403 text for view permission", async () => {
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({ id: "c-1" });
    mockCanvasAccess("view");
    vi.spyOn(Draft, "create").mockResolvedValue(mockDraft({ ownerId: "u1" }));

    const res = await request(buildApp()).post("/api/drafts").send({
      name: "New Draft",
      canvas_id: "c-1",
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: EDIT_FORBIDDEN });
    expect(Draft.create).not.toHaveBeenCalled();
  });

  it("PUT /:id allows a non-owner with canvas edit permission", async () => {
    const draft = mockDraft({ ownerId: "owner-1" });
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    vi.spyOn(CanvasDraft, "findOne").mockResolvedValue({ canvas_id: "c-1" });
    mockCanvasAccess("edit");
    vi.spyOn(Canvas, "findByPk").mockResolvedValue(null);
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);

    const res = await request(buildApp())
      .put("/api/drafts/d-1?canvas_id=c-1")
      .send({ name: "Renamed" });

    expect(res.status).toBe(200);
    expect(draft.save).toHaveBeenCalled();
  });

  // The canvas payload projects blueSideTeam/firstPick; every snapshot
  // broadcast reads DRAFT_ATTRIBUTES, so pin them there.
  it("keeps blueSideTeam and firstPick in the canvas projection", () => {
    const { DRAFT_ATTRIBUTES } = require("../../routes/canvasProjections");
    expect(DRAFT_ATTRIBUTES).toContain("blueSideTeam");
    expect(DRAFT_ATTRIBUTES).toContain("firstPick");
  });

  // A description edit is a content edit ("changed since your last visit"),
  // so the canvas room hears the stamp — via the narrow event, not the whole
  // canvas snapshot this used to rebuild (~450 KB per client on a 600-draft
  // canvas). `description` itself is not in the canvas payload.
  it("sends draftNameUpdated with the stamp, not a snapshot, for a description-only edit", async () => {
    const emitted = [];
    socketService.emitToRoom.mockImplementation((room, event, payload) => {
      emitted.push({ room, event, payload });
    });

    const draft = mockDraft({ ownerId: "u1" });
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({
      toJSON: () => ({ id: "c-1" }),
    });
    // The Draft's verified placements decide the rooms.
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([{ canvas_id: "c-1" }]);
    vi.spyOn(CanvasConnection, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);

    await request(buildApp())
      .put("/api/drafts/d-1?canvas_id=c-1")
      .send({ description: "changed" })
      .expect(200);

    const canvasEvents = emitted.filter((e) => e.room === "c-1");
    expect(canvasEvents).toHaveLength(1);
    expect(canvasEvents[0].event).toBe("draftNameUpdated");
    expect(canvasEvents[0].payload).toMatchObject({
      draftId: "d-1",
      last_edited_by: "u1",
    });
    expect(canvasEvents[0].payload.last_edited_at).toBeInstanceOf(Date);
    expect(CanvasGroup.findAll).not.toHaveBeenCalled();
  });

  // The rooms come from the Draft's placements, never from `canvas_id`: an
  // owner passes no placement check, so the query could name a canvas the
  // Draft is not on, and a Draft on several canvases changes on all of them.
  it("broadcasts to every canvas the Draft is on, and never to an unverified canvas_id", async () => {
    const emitted = [];
    socketService.emitToRoom.mockImplementation((room, event, payload) => {
      emitted.push({ room, event, payload });
    });
    const draft = mockDraft({ ownerId: "u1" });
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({ toJSON: () => ({ id: "c-1" }) });
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([
      { canvas_id: "c-a" },
      { canvas_id: "c-b" },
    ]);

    await request(buildApp())
      .put("/api/drafts/d-1?canvas_id=not-a-placement")
      .send({ description: "changed" })
      .expect(200);

    const named = emitted.filter((e) => e.event === "draftNameUpdated");
    expect(named.map((e) => e.room).sort()).toEqual(["c-a", "c-b"]);
    for (const { room, payload } of named) {
      expect(payload.canvasId).toBe(room);
      expect(typeof payload.version).toBe("number");
    }
    expect(emitted.some((e) => e.room === "not-a-placement")).toBe(false);
  });

  it("sends nothing to the canvas for a public-flag toggle (not content)", async () => {
    const emitted = [];
    socketService.emitToRoom.mockImplementation((room, event, payload) => {
      emitted.push({ room, event, payload });
    });
    const draft = mockDraft({ ownerId: "u1" });
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({
      toJSON: () => ({ id: "c-1" }),
    });

    await request(buildApp())
      .put("/api/drafts/d-1?canvas_id=c-1")
      .send({ public: !draft.public })
      .expect(200);

    expect(emitted.filter((e) => e.room === "c-1")).toEqual([]);
  });

  it("sends the narrow name event when a rename also changes the description", async () => {
    const emitted = [];
    socketService.emitToRoom.mockImplementation((room, event, payload) => {
      emitted.push({ room, event, payload });
    });

    const draft = mockDraft({ ownerId: "u1" });
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([{ canvas_id: "c-1" }]);
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({
      toJSON: () => ({ id: "c-1" }),
    });
    vi.spyOn(CanvasConnection, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);
    vi.spyOn(helpers, "generateUniqueCanvasDraftName").mockResolvedValue(
      "Renamed",
    );

    await request(buildApp())
      .put("/api/drafts/d-1?canvas_id=c-1")
      .send({ name: "Renamed", description: "changed" })
      .expect(200);

    const canvasEvents = emitted.filter((e) => e.room === "c-1");
    expect(canvasEvents).toHaveLength(1);
    expect(canvasEvents[0].event).toBe("draftNameUpdated");
    expect(canvasEvents[0].payload).toMatchObject({
      draftId: "d-1",
      name: "Renamed",
      last_edited_by: "u1",
    });
    expect(CanvasGroup.findAll).not.toHaveBeenCalled();
  });

  it("PUT /:id keeps the existing draft 403 for non-owner view permission", async () => {
    const draft = mockDraft({ ownerId: "owner-1" });
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    vi.spyOn(CanvasDraft, "findOne").mockResolvedValue({ canvas_id: "c-1" });
    mockCanvasAccess("view");
    vi.spyOn(Canvas, "findByPk").mockResolvedValue(null);
    vi.spyOn(CanvasConnection, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);

    const res = await request(buildApp())
      .put("/api/drafts/d-1?canvas_id=c-1")
      .send({ name: "Renamed" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Not authorized to edit this draft" });
    expect(draft.save).not.toHaveBeenCalled();
  });

  it("de-duplicates a rename against the canvas the edit is on, not the first association", async () => {
    const draft = mockDraft({ ownerId: "u1" });
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    // Draft lives on two canvases; the request is scoped to the SECOND one.
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([
      { canvas_id: "c-first" },
      { canvas_id: "c-current" },
    ]);
    vi.spyOn(Canvas, "findByPk").mockResolvedValue(null);
    const unique = vi
      .spyOn(helpers, "generateUniqueCanvasDraftName")
      .mockResolvedValue("Renamed");

    await request(buildApp())
      .put("/api/drafts/d-1?canvas_id=c-current")
      .send({ name: "Renamed" })
      .expect(200);

    expect(unique).toHaveBeenCalledWith("Renamed", "c-current", "d-1");
  });

  it("falls back to the first association when the draft is not on the named canvas", async () => {
    const draft = mockDraft({ ownerId: "u1" });
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([
      { canvas_id: "c-first" },
    ]);
    vi.spyOn(Canvas, "findByPk").mockResolvedValue(null);
    const unique = vi
      .spyOn(helpers, "generateUniqueCanvasDraftName")
      .mockResolvedValue("Renamed");

    await request(buildApp())
      .put("/api/drafts/d-1?canvas_id=c-elsewhere")
      .send({ name: "Renamed" })
      .expect(200);

    expect(unique).toHaveBeenCalledWith("Renamed", "c-first", "d-1");
  });

  it("leaves public untouched when a rename omits it, and emits the narrow event", async () => {
    // Renaming used to send `public: false`, which silently un-published the
    // draft AND pushed the broadcast down the full-canvasUpdate branch.
    const draft = mockDraft({ ownerId: "u1" });
    draft.public = true;
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([{ canvas_id: "c-1" }]);
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({
      toJSON: () => ({ id: "c-1" }),
    });
    vi.spyOn(helpers, "generateUniqueCanvasDraftName").mockResolvedValue(
      "Renamed",
    );
    const emitted = [];
    socketService.emitToRoom.mockImplementation((room, event, payload) => {
      emitted.push({ room, event, payload });
    });

    await request(buildApp())
      .put("/api/drafts/d-1?canvas_id=c-1")
      .send({ name: "Renamed" })
      .expect(200);

    expect(draft.public).toBe(true);
    const canvasEvents = emitted.filter((e) => e.room === "c-1");
    expect(canvasEvents.map((e) => e.event)).toEqual(["draftNameUpdated"]);
    // A rename is a content edit: the stamp rides along so other members'
    // canvases can mark the draft changed live.
    expect(canvasEvents[0].payload).toEqual({
      version: expect.any(Number),
      canvasId: "c-1",
      draftId: "d-1",
      name: "Renamed",
      last_edited_at: expect.any(Date),
      last_edited_by: expect.any(String),
    });
  });
});

describe("draft creation lanes", () => {
  it("POST / stores sanitised lanes (a synced guest canvas carries them)", async () => {
    vi.spyOn(Draft, "create").mockResolvedValue(mockDraft({ ownerId: "u1" }));
    const picks = [...Array(10).fill(""), "Ahri", "Aatrox", "", "", "", "", "", "", "", ""];
    const res = await request(buildApp()).post("/api/drafts").send({
      name: "Synced", public: false, picks,
      lanes: { Ahri: "mid", Aatrox: "sideways", Gnar: "top" },
    });
    expect(res.status).toBe(200);
    expect(Draft.create.mock.calls[0][0].lanes).toEqual({ Ahri: "mid" });
  });
  it("POST / without lanes stores null", async () => {
    vi.spyOn(Draft, "create").mockResolvedValue(mockDraft({ ownerId: "u1" }));
    await request(buildApp()).post("/api/drafts").send({ name: "Plain", public: false });
    expect(Draft.create.mock.calls[0][0].lanes).toBeNull();
  });
});

// Kept on purpose through the test purge: POST /:id/complete used to let any
// logged-in user complete any draft (no owner check) and was removed on
// 2026-11-15. This is the only guard against it coming back.
describe("removed draft completion route", () => {
  it("returns 404 without reading or changing the draft", async () => {
    const draft = {
      ...mockDraft(),
      completed: false,
      winner: "blue",
      update: vi.fn().mockResolvedValue(),
    };
    vi.spyOn(Draft, "findByPk").mockResolvedValue(draft);
    const app = express();
    app.use(express.json());
    // Authenticate before routing, including when the endpoint is absent.
    app.use(auth.protect);
    app.use("/api/drafts", loadRouter());

    await request(app).post(`/api/drafts/${draft.id}/complete`).send({ winner: "red" }).expect(404);

    expect(auth.protect).toHaveBeenCalled();
    expect(Draft.findByPk).not.toHaveBeenCalled();
    expect(draft.update).not.toHaveBeenCalled();
    expect(draft.save).not.toHaveBeenCalled();
    expect(draft.winner).toBe("blue");
  });
});
