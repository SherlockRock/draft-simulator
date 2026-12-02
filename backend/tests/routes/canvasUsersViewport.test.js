import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const { Canvas, UserCanvas } = require("../../models/Canvas.js");
const User = require("../../models/User.js");

function buildApp() {
  const routePath = require.resolve("../../routes/canvas");
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use("/api/canvas", require("../../routes/canvas"));
  return app;
}

function mockCanvasUser(viewport) {
  vi.spyOn(Canvas, "findByPk").mockResolvedValue({
    Users: [
      {
        id: "u2",
        name: "Coach",
        picture: "coach.png",
        display_name: null,
        UserCanvas: {
          permissions: "edit",
          lastAccessedAt: "2026-12-01T10:00:00.000Z",
          createdAt: "2026-11-01T10:00:00.000Z",
          ...viewport,
        },
      },
    ],
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "view" });
});

describe("GET /:canvasId/users last-known viewport", () => {
  it.each([
    { x: -1200, y: 450, zoom: 0.5 },
    { x: 0, y: 0, zoom: 1 },
  ])("returns a saved viewport $x, $y at zoom $zoom", async (viewport) => {
    mockCanvasUser({
      lastViewportX: viewport.x,
      lastViewportY: viewport.y,
      lastZoomLevel: viewport.zoom,
    });

    const res = await request(buildApp()).get("/api/canvas/c-1/users");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      users: [
        {
          id: "u2",
          name: "Coach",
          picture: "coach.png",
          display_name: null,
          permissions: "edit",
          lastAccessedAt: "2026-12-01T10:00:00.000Z",
          lastViewport: viewport,
          isOwner: true,
        },
      ],
    });
    expect(Canvas.findByPk).toHaveBeenCalledWith("c-1", {
      include: [
        {
          model: User,
          attributes: ["id", "name", "picture", "display_name"],
          through: {
            attributes: expect.arrayContaining([
              "lastViewportX",
              "lastViewportY",
              "lastZoomLevel",
            ]),
          },
        },
      ],
    });
  });

  it.each([
    { lastViewportX: null, lastViewportY: 450, lastZoomLevel: 0.5 },
    { lastViewportX: -1200, lastViewportY: null, lastZoomLevel: 0.5 },
    { lastViewportX: -1200, lastViewportY: 450, lastZoomLevel: null },
    { lastViewportX: null, lastViewportY: null, lastZoomLevel: null },
  ])("returns null for an incomplete viewport %j", async (viewport) => {
    mockCanvasUser(viewport);

    const res = await request(buildApp()).get("/api/canvas/c-1/users");

    expect(res.status).toBe(200);
    expect(res.body.users[0].lastViewport).toBeNull();
  });
});
