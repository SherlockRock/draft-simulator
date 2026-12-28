import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const auth = require("../../middleware/auth");
const sequelize = require("../../config/database");
const socketService = require("../../middleware/socketService");
const canvasVersion = require("../../services/canvasVersion");
const canvasProjections = require("../../routes/canvasProjections");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasGroup,
  CanvasConnection,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../../models/Canvas");
const Draft = require("../../models/Draft");
const VersusDraft = require("../../models/VersusDraft");
const UserToken = require("../../models/UserToken");
const Pool = require("../../models/Pool");
const SavedPool = require("../../models/SavedPool");

const IMPORT_FORBIDDEN =
  "Forbidden: You don't have permission to import into this canvas";

function loadRouter() {
  const routePath = require.resolve("../../routes/users");
  delete require.cache[routePath];
  return require("../../routes/users");
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/users", loadRouter());
  return app;
}

function importBody() {
  return {
    data: {
      drafts: [{ name: "Imported Draft", picks: Array(20).fill("") }],
      versusSeries: [],
    },
    options: { dedupeStrategy: "skip" },
  };
}

function makeTransaction() {
  const transaction = {
    finished: false,
    commit: vi.fn().mockImplementation(async () => {
      transaction.finished = "commit";
    }),
    rollback: vi.fn().mockImplementation(async () => {
      transaction.finished = "rollback";
    }),
  };
  return transaction;
}

function mockOwnedCanvasWith({
  annotations = [],
  groups = [],
  drafts = [],
  pools = [],
}) {
  // The export reads each table with its own flat query (no nested
  // has-many includes), so each child list is mocked on its own model.
  const onCanvas = (rows) =>
    rows.map((row) => ({ canvas_id: "source-canvas", ...row }));
  vi.spyOn(UserCanvas, "findAll").mockResolvedValue([
    { canvas_id: "source-canvas" },
  ]);
  vi.spyOn(Canvas, "findAll").mockResolvedValue([
    {
      id: "source-canvas",
      name: "Review board",
      description: "",
      icon: "",
      createdAt: new Date("2026-08-12T00:00:00.000Z"),
    },
  ]);
  vi.spyOn(CanvasDraft, "findAll").mockResolvedValue(onCanvas(drafts));
  vi.spyOn(CanvasGroup, "findAll").mockResolvedValue(onCanvas(groups));
  vi.spyOn(CanvasAnnotation, "findAll").mockResolvedValue(
    onCanvas(annotations),
  );
  vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue(onCanvas(pools));
  vi.spyOn(VersusDraft, "findAll").mockResolvedValue([]);
}

async function importCanvasWith(
  importedCanvas,
  { canvasId = "destination-canvas", dedupeStrategy = "overwrite" } = {},
) {
  return request(buildApp())
    .post("/api/users/me/import")
    .send({
      exportData: {
        exportedAt: "2026-08-12T00:00:00.000Z",
        canvases: [
          {
            id: "source-canvas",
            name: "Review board",
            drafts: [],
            groups: [],
            ...importedCanvas,
          },
        ],
        versusSeries: [],
      },
      options: {
        canvasIds: ["source-canvas"],
        versusSeriesIds: [],
        dedupeStrategy,
        canvasImportMode: "target_canvas",
        targetCanvasId: canvasId,
      },
    });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "u1" };
    next();
  });
  vi.spyOn(socketService, "emitToRoom").mockImplementation(() => {});
  vi.spyOn(canvasProjections, "buildCanvasSnapshot").mockResolvedValue({
    canvas: { id: "c-1" },
    drafts: [],
    groups: [],
    connections: [],
    annotations: [],
    pools: [],
  });
  vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue([]);
  vi.spyOn(Pool, "destroy").mockResolvedValue(0);
  vi.spyOn(SavedPool, "findAll").mockResolvedValue([]);
});

describe("user import route canvas access", () => {
  it("POST /me/import/canvas/:canvasId returns original 403 text and does not create a transaction for view permission", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "view" });
    const transaction = vi.spyOn(sequelize, "transaction");

    const res = await request(buildApp())
      .post("/api/users/me/import/canvas/c-1")
      .send(importBody());

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: IMPORT_FORBIDDEN });
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("batched canvas JSON imports", () => {
  function setupBatch() {
    const transaction = makeTransaction();
    vi.spyOn(sequelize, "transaction").mockResolvedValue(transaction);
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({
      id: "c-1", changed: vi.fn(), save: vi.fn(),
    });
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([
      { Draft: { name: "Game" } },
    ]);
    vi.spyOn(Draft, "bulkCreate").mockResolvedValue([]);
    vi.spyOn(CanvasDraft, "bulkCreate").mockResolvedValue([]);
    return transaction;
  }

  function sendBatch(dedupeStrategy) {
    const drafts = ["Game", "Game 1", "Game 1"].map((name, i) => ({
      name, picks: Array(20).fill(""), team1Name: String(i),
    }));
    return request(buildApp()).post("/api/users/me/import/canvas/c-1")
      .send({ data: { drafts }, options: { dedupeStrategy } });
  }

  it.each([
    ["rename", ["Game 1", "Game 2", "Game 3"], [0, 1, 2]],
    ["skip", ["Game 1"], [1]],
  ])("resolves %s against existing and newly reserved names", async (mode, names, indices) => {
    const transaction = setupBatch();
    const res = await sendBatch(mode);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({
      draftsCreated: names.length, draftsSkipped: 3 - names.length,
    });
    expect(CanvasDraft.findAll).toHaveBeenCalledOnce();
    expect(CanvasDraft.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: { canvas_id: "c-1" },
      include: [expect.objectContaining({ where: { type: "canvas" } })],
      transaction,
    }));
    for (const model of [Draft, CanvasDraft]) {
      expect(model.bulkCreate).toHaveBeenCalledOnce();
      expect(model.bulkCreate.mock.calls[0][1]).toMatchObject({ transaction, validate: true });
    }
    const rows = Draft.bulkCreate.mock.calls[0][0];
    expect(rows.map(row => row.name)).toEqual(names);
    expect(new Set(rows.map(row => row.id)).size).toBe(names.length);
    expect(CanvasDraft.bulkCreate.mock.calls[0][0]).toEqual(indices.map((i, j) =>
      expect.objectContaining({
        draft_id: rows[j].id, canvas_id: "c-1", positionX: 50 + i * 40, team1Name: String(i),
      }),
    ));
    expect(transaction.commit).toHaveBeenCalledOnce();
  });

  it.each([false, true])("returns 500 without broadcasting on insert failure (rollback fails: %s)", async (lost) => {
    const transaction = setupBatch();
    if (lost) transaction.rollback.mockRejectedValueOnce(new Error("offline"));
    CanvasDraft.bulkCreate.mockRejectedValueOnce(new Error("lost connection"));
    const res = await sendBatch("rename");
    expect(res.status).toBe(500);
    expect(Draft.bulkCreate).toHaveBeenCalledOnce();
    expect(transaction.rollback).toHaveBeenCalledOnce();
    expect(transaction.commit).not.toHaveBeenCalled();
    expect(socketService.emitToRoom).not.toHaveBeenCalled();
  });
});

describe("imported draft pick revisions", () => {
  it.each(["account export", "canvas JSON"])(
    "%s overwrite invalidates pending pick mutations",
    async (format) => {
      const transaction = makeTransaction();
      vi.spyOn(sequelize, "transaction").mockResolvedValue(transaction);
      vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "admin" });
      vi.spyOn(Canvas, "findByPk").mockResolvedValue({
        id: "destination-canvas",
        changed: vi.fn(),
        save: vi.fn(),
      });
      const update = vi.fn().mockResolvedValue(undefined);
      // Which canvases show the overwritten Draft (each gets a version bump).
      vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([
        { canvas_id: "destination-canvas" },
        { canvas_id: "elsewhere" },
      ]);
      const bump = vi.spyOn(canvasVersion, "bumpCanvasVersions");
      vi.spyOn(CanvasDraft, "findOne").mockResolvedValue({
        Draft: { id: "existing-draft", firstPick: "blue", blueSideTeam: 1, update },
        update: vi.fn().mockResolvedValue(undefined),
      });
      const picks = Array(20).fill("");
      picks[10] = "Orianna";
      const imported = {
        id: "export-draft",
        name: "Imported Draft",
        picks,
        positionX: 0,
        positionY: 0,
      };
      const res =
        format === "account export"
          ? await importCanvasWith({ drafts: [imported] })
          : await request(buildApp())
              .post("/api/users/me/import/canvas/destination-canvas")
              .send({
                data: { drafts: [imported], versusSeries: [] },
                options: { dedupeStrategy: "overwrite" },
              });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.summary.draftsUpdated).toBe(1);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          picks,
          picksVersion: sequelize.literal('"picksVersion" + 1'),
          lastPickMutationId: null,
        }),
        { transaction },
      );
      expect(transaction.commit).toHaveBeenCalled();
      // Every canvas showing the overwritten Draft advances, inside the
      // import's transaction and before its commit.
      expect(bump).toHaveBeenCalledOnce();
      expect([...new Set(bump.mock.calls[0][0])].sort()).toEqual([
        "destination-canvas",
        "elsewhere",
      ]);
      expect(bump.mock.calls[0][1]).toBe(transaction);
      expect(bump.mock.invocationCallOrder[0]).toBeLessThan(
        transaction.commit.mock.invocationCallOrder[0],
      );
    },
  );
});

describe("annotation deletion cleanup", () => {
  it("new_canvases overwrite clears annotations from an existing same-name canvas", async () => {
    const transaction = {
      finished: false,
      commit: vi.fn().mockImplementation(async () => {
        transaction.finished = "commit";
      }),
      rollback: vi.fn().mockImplementation(async () => {
        transaction.finished = "rollback";
      }),
    };
    vi.spyOn(sequelize, "transaction").mockResolvedValue(transaction);
    const destinationCanvas = {
      id: "c-1",
      update: vi.fn().mockResolvedValue(),
      changed: vi.fn(),
      save: vi.fn().mockResolvedValue(),
    };
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({
      Canvas: destinationCanvas,
    });
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasDraft, "destroy").mockResolvedValue(0);
    vi.spyOn(CanvasConnection, "destroy").mockResolvedValue(0);
    vi.spyOn(CanvasGroup, "destroy").mockResolvedValue(1);
    const annotationDestroy = vi
      .spyOn(CanvasAnnotation, "destroy")
      .mockResolvedValue(3);

    const res = await request(buildApp())
      .post("/api/users/me/import")
      .send({
        exportData: {
          exportedAt: "2026-08-12T00:00:00.000Z",
          canvases: [
            {
              id: "source-canvas",
              name: "Collision",
              drafts: [],
              groups: [],
              annotations: [],
            },
          ],
          versusSeries: [],
        },
        options: {
          canvasIds: ["source-canvas"],
          versusSeriesIds: [],
          dedupeStrategy: "overwrite",
          canvasImportMode: "new_canvases",
        },
      });

    expect(res.status).toBe(200);
    expect(annotationDestroy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { canvas_id: "c-1" } }),
    );
    expect(annotationDestroy.mock.invocationCallOrder[0]).toBeLessThan(
      CanvasGroup.destroy.mock.invocationCallOrder[0],
    );
  });

  it("account deletion destroys annotations before each owned canvas", async () => {
    const user = { id: "u1", email: "owner@example.com", destroy: vi.fn() };
    vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
      req.user = user;
      next();
    });
    vi.spyOn(UserCanvas, "findAll").mockResolvedValue([{ canvas_id: "c-1" }]);
    vi.spyOn(UserCanvas, "destroy").mockResolvedValue(1);
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasConnection, "destroy").mockResolvedValue(0);
    const annotationDestroy = vi
      .spyOn(CanvasAnnotation, "destroy")
      .mockResolvedValue(2);
    vi.spyOn(Canvas, "destroy").mockResolvedValue(1);
    vi.spyOn(Draft, "destroy").mockResolvedValue(0);
    vi.spyOn(VersusDraft, "update").mockResolvedValue([0]);
    vi.spyOn(UserToken, "destroy").mockResolvedValue(1);
    vi.spyOn(sequelize, "transaction").mockImplementation(async (cb) => cb({}));

    const res = await request(buildApp())
      .delete("/api/users/me")
      .send({ confirmEmail: "owner@example.com" });

    expect(res.status).toBe(200);
    expect(annotationDestroy).toHaveBeenCalledWith({
      where: { canvas_id: "c-1" },
    });
    expect(annotationDestroy.mock.invocationCallOrder[0]).toBeLessThan(
      Canvas.destroy.mock.invocationCallOrder[0],
    );
  });
});

// The Pool row is the unit of deletion (design §1.4): its FK points pool ->
// parent with ON DELETE CASCADE, never the other way, so these bulk-parent
// deletion paths must destroy claimed Pool rows themselves or they orphan.
describe("pool deletion cleanup", () => {
  it("new_canvases overwrite destroys claimed pools from an existing same-name canvas", async () => {
    const transaction = {
      finished: false,
      commit: vi.fn().mockImplementation(async () => {
        transaction.finished = "commit";
      }),
      rollback: vi.fn().mockImplementation(async () => {
        transaction.finished = "rollback";
      }),
    };
    vi.spyOn(sequelize, "transaction").mockResolvedValue(transaction);
    const destinationCanvas = {
      id: "c-1",
      update: vi.fn().mockResolvedValue(),
      changed: vi.fn(),
      save: vi.fn().mockResolvedValue(),
    };
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({
      Canvas: destinationCanvas,
    });
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasDraft, "destroy").mockResolvedValue(0);
    vi.spyOn(CanvasConnection, "destroy").mockResolvedValue(0);
    vi.spyOn(CanvasGroup, "destroy").mockResolvedValue(1);
    vi.spyOn(CanvasAnnotation, "destroy").mockResolvedValue(0);
    vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue([
      { pool_id: "p-1" },
    ]);
    const poolDestroy = vi.spyOn(Pool, "destroy").mockResolvedValue(1);

    const res = await request(buildApp())
      .post("/api/users/me/import")
      .send({
        exportData: {
          exportedAt: "2026-08-12T00:00:00.000Z",
          canvases: [
            {
              id: "source-canvas",
              name: "Collision",
              drafts: [],
              groups: [],
              annotations: [],
            },
          ],
          versusSeries: [],
        },
        options: {
          canvasIds: ["source-canvas"],
          versusSeriesIds: [],
          dedupeStrategy: "overwrite",
          canvasImportMode: "new_canvases",
        },
      });

    expect(res.status).toBe(200);
    expect(poolDestroy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ["p-1"] } }),
    );
    expect(poolDestroy.mock.invocationCallOrder[0]).toBeLessThan(
      CanvasGroup.destroy.mock.invocationCallOrder[0],
    );
  });

  it("account deletion destroys claimed pools for each owned canvas before Canvas.destroy", async () => {
    const user = { id: "u1", email: "owner@example.com", destroy: vi.fn() };
    vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
      req.user = user;
      next();
    });
    vi.spyOn(UserCanvas, "findAll").mockResolvedValue([{ canvas_id: "c-1" }]);
    vi.spyOn(UserCanvas, "destroy").mockResolvedValue(1);
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasConnection, "destroy").mockResolvedValue(0);
    vi.spyOn(CanvasAnnotation, "destroy").mockResolvedValue(0);
    vi.spyOn(CanvasPoolPlacement, "findAll").mockResolvedValue([
      { pool_id: "p-1" },
    ]);
    const poolDestroy = vi.spyOn(Pool, "destroy").mockResolvedValue(1);
    vi.spyOn(Canvas, "destroy").mockResolvedValue(1);
    vi.spyOn(Draft, "destroy").mockResolvedValue(0);
    vi.spyOn(VersusDraft, "update").mockResolvedValue([0]);
    vi.spyOn(UserToken, "destroy").mockResolvedValue(1);
    const transaction = vi
      .spyOn(sequelize, "transaction")
      .mockImplementation(async (cb) => cb({}));

    const res = await request(buildApp())
      .delete("/api/users/me")
      .send({ confirmEmail: "owner@example.com" });

    expect(res.status).toBe(200);
    expect(poolDestroy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ["p-1"] } }),
    );
    expect(poolDestroy.mock.invocationCallOrder[0]).toBeLessThan(
      Canvas.destroy.mock.invocationCallOrder[0],
    );
    // Deleting saved-entry pools is atomic with the user row (design §1.4
    // site 5): a managed transaction wraps destroyPoolsForSavedEntries and
    // req.user.destroy together.
    expect(transaction).toHaveBeenCalled();
    expect(user.destroy).toHaveBeenCalledWith(
      expect.objectContaining({ transaction: expect.anything() }),
    );
  });
});

describe("user export annotations", () => {
  it("exports content, membership, and both manual size floors", async () => {
    mockOwnedCanvasWith({
      annotations: [
        {
          id: "annotation-1",
          positionX: 10,
          positionY: 20,
          width: 420,
          height: 180,
          manualWidth: 420,
          manualHeight: 180,
          text: "their jungler always flexes here",
          color: "amber",
          fontSize: "lg",
          group_id: "group-1",
        },
      ],
    });

    const res = await request(buildApp()).get("/api/users/me/export");

    expect(res.status).toBe(200);
    expect(res.body.canvases[0].annotations).toEqual([
      expect.objectContaining({
        id: "annotation-1",
        text: "their jungler always flexes here",
        color: "amber",
        fontSize: "lg",
        manualWidth: 420,
        manualHeight: 180,
        group_id: "group-1",
      }),
    ]);
  });

  it("preserves null manual size floors and emits an empty annotation array", async () => {
    mockOwnedCanvasWith({
      annotations: [
        {
          id: "annotation-null-floor",
          positionX: 0,
          positionY: 0,
          width: 380,
          height: 120,
          manualWidth: null,
          manualHeight: null,
          text: "",
          color: "slate",
          fontSize: "md",
          group_id: null,
        },
      ],
    });
    const withNulls = await request(buildApp()).get("/api/users/me/export");
    expect(withNulls.body.canvases[0].annotations[0]).toEqual(
      expect.objectContaining({ manualWidth: null, manualHeight: null }),
    );

    mockOwnedCanvasWith({ annotations: [] });
    const empty = await request(buildApp()).get("/api/users/me/export");
    expect(empty.body.canvases[0].annotations).toEqual([]);
  });
});

describe("user import annotations", () => {
  beforeEach(() => {
    vi.spyOn(sequelize, "transaction").mockImplementation(async () =>
      makeTransaction(),
    );
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    vi.spyOn(Canvas, "findByPk").mockImplementation(async (id) => ({
      id,
      changed: vi.fn(),
      save: vi.fn().mockResolvedValue(undefined),
    }));
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasGroup, "findOne").mockResolvedValue(null);
    vi.spyOn(CanvasDraft, "findOne").mockResolvedValue(null);
  });

  it("remaps group membership and preserves manual size floors", async () => {
    vi.spyOn(CanvasGroup, "create").mockResolvedValue({ id: "new-group" });
    vi.spyOn(CanvasAnnotation, "findOne").mockResolvedValue(null);
    const create = vi
      .spyOn(CanvasAnnotation, "create")
      .mockResolvedValue({ id: "new-annotation" });

    const res = await importCanvasWith({
      groups: [
        {
          id: "export-group",
          name: "Faker — Mid",
          type: "custom",
          positionX: 0,
          positionY: 0,
        },
      ],
      annotations: [
        {
          id: "export-annotation",
          positionX: 5,
          positionY: 6,
          width: 420,
          height: 180,
          manualWidth: 410,
          manualHeight: 170,
          text: "S tier",
          color: "slate",
          fontSize: "md",
          group_id: "export-group",
        },
      ],
    });

    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        canvas_id: "destination-canvas",
        source_id: "export-annotation",
        group_id: "new-group",
        manualWidth: 410,
        manualHeight: 170,
      }),
      expect.anything(),
    );
    expect(create.mock.calls[0][0]).not.toHaveProperty("id");
  });

  it("keeps null manual size floors null on import", async () => {
    vi.spyOn(CanvasAnnotation, "findOne").mockResolvedValue(null);
    const create = vi
      .spyOn(CanvasAnnotation, "create")
      .mockResolvedValue({ id: "new-annotation" });

    await importCanvasWith({
      annotations: [
        {
          id: "export-annotation",
          positionX: 0,
          positionY: 0,
          width: 380,
          height: 120,
          manualWidth: null,
          manualHeight: null,
          text: "",
          color: "slate",
          fontSize: "md",
          group_id: null,
        },
      ],
    });

    expect(create.mock.calls[0][0]).toEqual(
      expect.objectContaining({ manualWidth: null, manualHeight: null }),
    );
  });

  it("dedupes a repeated export by canvas_id and source_id", async () => {
    const stored = new Map();
    vi.spyOn(CanvasAnnotation, "findOne").mockImplementation(async ({ where }) =>
      stored.get(`${where.canvas_id}:${where.source_id}`) ?? null,
    );
    const create = vi
      .spyOn(CanvasAnnotation, "create")
      .mockImplementation(async (attrs) => {
        stored.set(`${attrs.canvas_id}:${attrs.source_id}`, {
          id: "destination-annotation",
          update: vi.fn().mockResolvedValue(undefined),
        });
        return stored.get(`${attrs.canvas_id}:${attrs.source_id}`);
      });
    const annotation = {
      id: "export-annotation",
      positionX: 0,
      positionY: 0,
      width: 380,
      height: 120,
      text: "same note",
      color: "slate",
      fontSize: "md",
      group_id: null,
    };

    expect((await importCanvasWith({ annotations: [annotation] })).status).toBe(200);
    expect((await importCanvasWith({ annotations: [annotation] })).status).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("imports one export into two canvases without reusing its primary key", async () => {
    vi.spyOn(CanvasAnnotation, "findOne").mockResolvedValue(null);
    const create = vi
      .spyOn(CanvasAnnotation, "create")
      .mockResolvedValue({ id: "model-generated-id" });
    const imported = {
      annotations: [
        {
          id: "export-annotation",
          positionX: 0,
          positionY: 0,
          width: 380,
          height: 120,
          text: "portable",
          color: "slate",
          fontSize: "md",
          group_id: null,
        },
      ],
    };

    expect((await importCanvasWith(imported, { canvasId: "canvas-a" })).status).toBe(200);
    expect((await importCanvasWith(imported, { canvasId: "canvas-b" })).status).toBe(200);
    expect(create.mock.calls.map(([attrs]) => attrs.canvas_id)).toEqual([
      "canvas-a",
      "canvas-b",
    ]);
    for (const [attrs] of create.mock.calls) {
      expect(attrs.source_id).toBe("export-annotation");
      expect(attrs).not.toHaveProperty("id");
    }
  });

  it("accepts an older export with no annotations key", async () => {
    vi.spyOn(CanvasAnnotation, "findOne").mockResolvedValue(null);
    const create = vi.spyOn(CanvasAnnotation, "create");
    const res = await importCanvasWith({});
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

});

describe("user export pools", () => {
  it("exports name, champions, and position keyed by the PLACEMENT id", async () => {
    mockOwnedCanvasWith({
      pools: [
        {
          id: "placement-1",
          positionX: 15,
          positionY: 25,
          Pool: {
            id: "pool-row-1",
            name: "Blue side jungle",
            champions: {
              top: [],
              jungle: ["Vi"],
              mid: [],
              adc: [],
              support: [],
            },
          },
        },
      ],
    });

    const res = await request(buildApp()).get("/api/users/me/export");

    expect(res.status).toBe(200);
    expect(res.body.canvases[0].pools).toEqual([
      {
        id: "placement-1",
        name: "Blue side jungle",
        champions: {
          top: [],
          jungle: ["Vi"],
          mid: [],
          adc: [],
          support: [],
        },
        positionX: 15,
        positionY: 25,
      },
    ]);
  });

  it("never leaks the Pool row's own id, and emits an empty pools array when there are none", async () => {
    mockOwnedCanvasWith({
      pools: [
        {
          id: "placement-2",
          positionX: 0,
          positionY: 0,
          Pool: {
            id: "pool-row-2",
            name: "Empty",
            champions: {
              top: [],
              jungle: [],
              mid: [],
              adc: [],
              support: [],
            },
          },
        },
      ],
    });
    const withPool = await request(buildApp()).get("/api/users/me/export");
    expect(withPool.body.canvases[0].pools[0].id).toBe("placement-2");
    expect(withPool.body.canvases[0].pools[0].id).not.toBe("pool-row-2");

    mockOwnedCanvasWith({ pools: [] });
    const empty = await request(buildApp()).get("/api/users/me/export");
    expect(empty.body.canvases[0].pools).toEqual([]);
  });
});

describe("user import pools", () => {
  beforeEach(() => {
    vi.spyOn(sequelize, "transaction").mockImplementation(async () =>
      makeTransaction(),
    );
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "edit" });
    vi.spyOn(Canvas, "findByPk").mockImplementation(async (id) => ({
      id,
      changed: vi.fn(),
      save: vi.fn().mockResolvedValue(undefined),
    }));
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasGroup, "findOne").mockResolvedValue(null);
    vi.spyOn(CanvasDraft, "findOne").mockResolvedValue(null);
  });

  it("creates a Pool + placement with source_id = the exported placement id", async () => {
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(null);
    const poolCreate = vi
      .spyOn(Pool, "create")
      .mockResolvedValue({ id: "new-pool-row" });
    const placementCreate = vi
      .spyOn(CanvasPoolPlacement, "create")
      .mockResolvedValue({ id: "new-placement" });

    const champions = {
      top: ["Aatrox"],
      jungle: [],
      mid: [],
      adc: [],
      support: [],
    };

    const res = await importCanvasWith({
      pools: [
        {
          id: "export-placement",
          name: "Top laners",
          champions,
          positionX: 100,
          positionY: 200,
        },
      ],
    });

    expect(res.status).toBe(200);
    expect(poolCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Top laners", champions }),
      expect.anything(),
    );
    expect(placementCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        canvas_id: "destination-canvas",
        pool_id: "new-pool-row",
        positionX: 100,
        positionY: 200,
        source_id: "export-placement",
      }),
      expect.anything(),
    );
    expect(res.body.summary.poolsCreated).toBe(1);
  });

  it("skips an existing placement under dedupeStrategy skip", async () => {
    const existingPool = { update: vi.fn().mockResolvedValue(undefined) };
    const existingPlacement = {
      id: "existing-placement",
      Pool: existingPool,
      update: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(
      existingPlacement,
    );
    const poolCreate = vi.spyOn(Pool, "create");
    const placementCreate = vi.spyOn(CanvasPoolPlacement, "create");

    const res = await importCanvasWith(
      {
        pools: [
          {
            id: "export-placement",
            name: "Top laners",
            champions: {
              top: [],
              jungle: [],
              mid: [],
              adc: [],
              support: [],
            },
            positionX: 0,
            positionY: 0,
          },
        ],
      },
      { dedupeStrategy: "skip" },
    );

    expect(res.status).toBe(200);
    expect(poolCreate).not.toHaveBeenCalled();
    expect(placementCreate).not.toHaveBeenCalled();
    expect(existingPool.update).not.toHaveBeenCalled();
    expect(existingPlacement.update).not.toHaveBeenCalled();
    expect(res.body.summary.poolsSkipped).toBe(1);
  });

  it("updates name/champions/position on the existing pair under dedupeStrategy overwrite", async () => {
    const existingPool = {
      version: 3,
      update: vi.fn().mockResolvedValue(undefined),
    };
    const existingPlacement = {
      id: "existing-placement",
      Pool: existingPool,
      update: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(
      existingPlacement,
    );
    const poolCreate = vi.spyOn(Pool, "create");
    const placementCreate = vi.spyOn(CanvasPoolPlacement, "create");

    const champions = {
      top: [],
      jungle: ["Vi"],
      mid: [],
      adc: [],
      support: [],
    };
    const res = await importCanvasWith(
      {
        pools: [
          {
            id: "export-placement",
            name: "Renamed pool",
            champions,
            positionX: 42,
            positionY: 84,
          },
        ],
      },
      { dedupeStrategy: "overwrite" },
    );

    expect(res.status).toBe(200);
    expect(poolCreate).not.toHaveBeenCalled();
    expect(placementCreate).not.toHaveBeenCalled();
    expect(existingPool.update).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Renamed pool", champions, version: 4 }),
      expect.anything(),
    );
    expect(existingPlacement.update).toHaveBeenCalledWith(
      expect.objectContaining({ positionX: 42, positionY: 84 }),
      expect.anything(),
    );
    expect(res.body.summary.poolsUpdated).toBe(1);
  });

  it("creates an independent copy with null source_id under dedupeStrategy rename", async () => {
    const findOne = vi.spyOn(CanvasPoolPlacement, "findOne");
    const poolCreate = vi
      .spyOn(Pool, "create")
      .mockResolvedValue({ id: "new-pool-row" });
    const placementCreate = vi
      .spyOn(CanvasPoolPlacement, "create")
      .mockResolvedValue({ id: "new-placement" });

    const res = await importCanvasWith(
      {
        pools: [
          {
            id: "export-placement",
            name: "Copy me",
            champions: {
              top: [],
              jungle: [],
              mid: [],
              adc: [],
              support: [],
            },
            positionX: 5,
            positionY: 5,
          },
        ],
      },
      { dedupeStrategy: "rename" },
    );

    expect(res.status).toBe(200);
    expect(findOne).not.toHaveBeenCalled();
    expect(placementCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        canvas_id: "destination-canvas",
        pool_id: "new-pool-row",
        positionX: 5,
        positionY: 5,
      }),
      expect.anything(),
    );
    expect(placementCreate.mock.calls[0][0]).not.toHaveProperty("source_id");
    expect(res.body.summary.poolsCreated).toBe(1);
  });
});

describe("draft lane export and import", () => {
  const picks = [...Array(10).fill(""), "Ahri", ...Array(9).fill("")];
  beforeEach(() => {
    vi.spyOn(sequelize, "query").mockImplementation(() => {
      throw new Error("Unexpected SQL in database-free lane import test");
    });
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([]);
    vi.spyOn(Draft, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasGroup, "create").mockResolvedValue({ id: "new-group" });
    vi.spyOn(sequelize, "transaction").mockImplementation(async () => makeTransaction());
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ permissions: "admin" });
    vi.spyOn(Canvas, "findByPk").mockResolvedValue({
      id: "destination-canvas", changed: vi.fn(), save: vi.fn(),
    });
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([]);
    vi.spyOn(CanvasGroup, "findOne").mockResolvedValue(null);
    vi.spyOn(CanvasDraft, "findOne").mockResolvedValue(null);
    vi.spyOn(CanvasDraft, "create").mockResolvedValue({});
    vi.spyOn(Draft, "create").mockResolvedValue({ id: "new-draft" });
    vi.spyOn(VersusDraft, "findOne").mockResolvedValue(null);
    vi.spyOn(VersusDraft, "create").mockResolvedValue({ id: "new-series", Drafts: [] });
  });

  it("round-trips canvas and versus lanes through the actual export and import routes", async () => {
    mockOwnedCanvasWith({ drafts: [{
      Draft: { id: "d1", name: "Game", picks, lanes: { Ahri: "mid" } },
      positionX: 0, positionY: 0,
    }] });
    VersusDraft.findAll.mockResolvedValue([{
      id: "s1", name: "Series", length: 1, blueTeamName: "One", redTeamName: "Two",
    }]);
    // The export reads a series' games with their own query.
    Draft.findAll.mockResolvedValueOnce([
      { versus_draft_id: "s1", id: "d2", name: "Game 1", picks, lanes: { Ahri: "top" } },
    ]);
    const exported = (await request(buildApp()).get("/api/users/me/export").expect(200)).body;
    expect(exported.canvases[0].drafts[0].lanes).toEqual({ Ahri: "mid" });
    expect(exported.versusSeries[0].drafts[0].lanes).toEqual({ Ahri: "top" });
    await request(buildApp()).post("/api/users/me/import").send({
      exportData: exported,
      options: { canvasIds: ["source-canvas"], versusSeriesIds: ["s1"],
        dedupeStrategy: "skip", canvasImportMode: "target_canvas", targetCanvasId: "destination-canvas" },
    }).expect(200);
    expect(Draft.create.mock.calls.map(([values]) => [values.lanes, values.lanesEdited]))
      .toEqual([[{ Ahri: "mid" }, false], [{ Ahri: "top" }, false]]);
  });

  for (const format of ["account", "external"]) {
    for (const kind of ["canvas", "series"]) {
      for (const [label, lanes, expected] of [
        ["old", undefined, null], ["junk", { Ahri: "adc" }, null],
        ["partial with stale", { Ahri: "mid", Gnar: "top" }, { Ahri: "mid" }],
        ["one bad value among good", { Ahri: "mid", Gnar: "sideways" }, { Ahri: "mid" }],
      ]) {
        it(format + " " + kind + " imports " + label + " lanes", async () => {
          const draft = { id: "d1", name: "Game", picks, positionX: 0, positionY: 0, lanes };
          const series = { id: "s1", name: "Series", seriesLength: 1,
            blueTeamName: "One", redTeamName: "Two", drafts: [draft] };
          const response = format === "account"
            ? await request(buildApp()).post("/api/users/me/import").send({
              exportData: { exportedAt: "2026-11-24", canvases: kind === "canvas"
                ? [{ id: "c1", name: "Canvas", drafts: [draft] }] : [],
                versusSeries: kind === "series" ? [series] : [] },
              options: { canvasIds: ["c1"], versusSeriesIds: ["s1"], dedupeStrategy: "skip",
                canvasImportMode: "target_canvas", targetCanvasId: "destination-canvas" },
            })
            : await request(buildApp()).post("/api/users/me/import/canvas/destination-canvas")
              .send({ data: { drafts: kind === "canvas" ? [draft] : [],
                versusSeries: kind === "series" ? [series] : [] },
                options: { dedupeStrategy: "skip" } });
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          expect(Draft.create.mock.calls[0][0]).toMatchObject({ lanes: expected, lanesEdited: false });
        });
      }
    }
  }
});
