import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasConnection,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../../models/Canvas");
const { QueryTypes } = require("sequelize");

// tests/setup/canvasVersionStub.js replaces the module's exports with an
// in-memory counter for route tests; load a fresh copy for the real SQL.
function freshCanvasVersion() {
  const path = require.resolve("../../services/canvasVersion");
  const stubbed = require.cache[path];
  delete require.cache[path];
  const fresh = require(path);
  require.cache[path] = stubbed;
  return fresh;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("services/canvasVersion (real SQL)", () => {
  it("bumps with one UPDATE ... RETURNING inside the caller's transaction", async () => {
    const query = vi.spyOn(Canvas.sequelize, "query").mockResolvedValue([{ version: 8 }]);
    const transaction = { id: "t" };
    const { bumpCanvasVersion } = freshCanvasVersion();

    await expect(bumpCanvasVersion("c-1", transaction)).resolves.toBe(8);

    expect(query).toHaveBeenCalledOnce();
    const [sql, options] = query.mock.calls[0];
    expect(sql).toMatch(/UPDATE "Canvases" SET "version" = "version" \+ 1/);
    expect(sql).toMatch(/"updatedAt" = NOW\(\)/);
    expect(sql).toMatch(/RETURNING "version"/);
    expect(options).toEqual({
      replacements: { canvasId: "c-1" },
      type: QueryTypes.SELECT,
      transaction,
    });
  });

  it("returns null for a canvas that does not exist", async () => {
    vi.spyOn(Canvas.sequelize, "query").mockResolvedValue([]);
    const { bumpCanvasVersion } = freshCanvasVersion();
    await expect(bumpCanvasVersion("gone")).resolves.toBeNull();
  });

  it("bumps several canvases once each, in id order (a fixed lock order)", async () => {
    let next = 0;
    const query = vi
      .spyOn(Canvas.sequelize, "query")
      .mockImplementation(async (_sql, { replacements }) =>
        replacements.canvasId === "gone" ? [] : [{ version: (next += 1) }],
      );
    const { bumpCanvasVersions } = freshCanvasVersion();

    const versions = await bumpCanvasVersions(["c-b", "c-a", "c-b", "gone"], {});

    expect(query.mock.calls.map(([, o]) => o.replacements.canvasId)).toEqual([
      "c-a",
      "c-b",
      "gone",
    ]);
    expect([...versions]).toEqual([
      ["c-a", 1],
      ["c-b", 2],
    ]);
  });

  it("reads the version without bumping", async () => {
    const findByPk = vi.spyOn(Canvas, "findByPk").mockResolvedValue({ version: 4 });
    const query = vi.spyOn(Canvas.sequelize, "query");
    const { readCanvasVersion } = freshCanvasVersion();
    await expect(readCanvasVersion("c-1")).resolves.toBe(4);
    expect(findByPk).toHaveBeenCalledWith("c-1", { attributes: ["version"], raw: true });
    expect(query).not.toHaveBeenCalled();
  });
});

describe("buildCanvasSnapshot version", () => {
  function mockSnapshotReads() {
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({
      toJSON: () => ({ id: "c-1", name: "C", version: 13 }),
    });
    for (const model of [
      CanvasDraft,
      CanvasConnection,
      CanvasGroup,
      CanvasAnnotation,
      CanvasPoolPlacement,
    ]) {
      vi.spyOn(model, "findAll").mockResolvedValue([]);
    }
  }

  it("reads only, labelled with the version the caller bumped in its transaction", async () => {
    const canvasVersion = require("../../services/canvasVersion");
    const bump = vi.spyOn(canvasVersion, "bumpCanvasVersion");
    mockSnapshotReads();
    const { buildCanvasSnapshot } = require("../../routes/canvasProjections");

    const snapshot = await buildCanvasSnapshot("c-1", 12);

    // It used to bump on its own, after the caller's commit: a failure in
    // between left a committed change with no version advance.
    expect(bump).not.toHaveBeenCalled();
    expect(snapshot.version).toBe(12);
    // The label, not a newer value the row may have reached meanwhile.
    expect(snapshot.canvas.version).toBe(12);
  });

  it("refuses to build without a version", async () => {
    const { buildCanvasSnapshot } = require("../../routes/canvasProjections");
    await expect(buildCanvasSnapshot("c-1")).rejects.toThrow(TypeError);
  });

  it("after commit, a failed read resolves to null instead of throwing", async () => {
    const projections = require("../../routes/canvasProjections");
    vi.spyOn(projections, "buildCanvasSnapshot").mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(projections.buildCommittedCanvasSnapshot("c-1", 3)).resolves.toBeNull();
    await expect(projections.buildCommittedCanvasSnapshot("c-1", null)).resolves.toBeNull();
  });
});

describe("commitWithCanvasVersion (real)", () => {
  it("bumps after the work and before the post-bump read, in one transaction", async () => {
    const order = [];
    const transaction = { id: "t" };
    vi.spyOn(Canvas.sequelize, "transaction").mockImplementation(async (fn) => fn(transaction));
    vi.spyOn(Canvas.sequelize, "query").mockImplementation(async (_sql, options) => {
      order.push(["bump", options.transaction]);
      return [{ version: 5 }];
    });
    const { commitWithCanvasVersion } = freshCanvasVersion();

    const out = await commitWithCanvasVersion(
      "c-1",
      async (t) => order.push(["work", t]) && "written",
      async (t) => order.push(["read", t]) && "list",
    );

    expect(out).toEqual({ result: "written", version: 5, read: "list" });
    expect(order).toEqual([
      ["work", transaction],
      ["bump", transaction],
      ["read", transaction],
    ]);
  });

  it("a failed bump rejects the whole transaction (the write rolls back)", async () => {
    vi.spyOn(Canvas.sequelize, "transaction").mockImplementation(async (fn) => fn({}));
    vi.spyOn(Canvas.sequelize, "query").mockRejectedValue(new Error("bump failed"));
    const { commitWithCanvasVersion } = freshCanvasVersion();
    await expect(commitWithCanvasVersion("c-1", async () => "w")).rejects.toThrow("bump failed");
  });
});

describe("GET /canvas/:canvasId/version", () => {
  function buildApp() {
    const routePath = require.resolve("../../routes/canvas");
    delete require.cache[routePath];
    const app = express();
    app.use(express.json());
    app.use("/api/canvas", require("../../routes/canvas"));
    return app;
  }

  beforeEach(() => {
    vi.spyOn(auth, "getUserFromRequest").mockResolvedValue({ id: "u1" });
  });

  it("returns the version to a member", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ canvas_id: "c-1" });
    const canvasVersion = require("../../services/canvasVersion");
    vi.spyOn(canvasVersion, "readCanvasVersion").mockResolvedValue(42);

    const res = await request(buildApp()).get("/api/canvas/c-1/version");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ version: 42, picksRevision: 0, poolsRevision: 0 });
    expect(UserCanvas.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ where: { canvas_id: "c-1", user_id: "u1" } }),
    );
  });

  it("refuses a non-member", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue(null);
    const res = await request(buildApp()).get("/api/canvas/c-1/version");
    expect(res.status).toBe(403);
  });

  it("refuses an anonymous request", async () => {
    auth.getUserFromRequest.mockResolvedValue(null);
    const res = await request(buildApp()).get("/api/canvas/c-1/version");
    expect(res.status).toBe(401);
  });

  it("answers 404 for a canvas that is gone", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ canvas_id: "c-1" });
    const canvasVersion = require("../../services/canvasVersion");
    vi.spyOn(canvasVersion, "readCanvasVersion").mockResolvedValue(null);
    const res = await request(buildApp()).get("/api/canvas/c-1/version");
    expect(res.status).toBe(404);
  });
});
