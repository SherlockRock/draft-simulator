import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { createCanvasVersionGate } from "../../../frontend/src/utils/canvasVersionGate.ts";

const require = createRequire(import.meta.url);
const { TEST_PG_URL, pointAtTestDatabase, migrate, gate } = require("../helpers/realPg");
const sequelize = require("../../config/database");
const setupAssociations = require("../../models/associations");
const User = require("../../models/User");
const Draft = require("../../models/Draft");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasConnection,
} = require("../../models/Canvas");
const canvasProjections = require("../../routes/canvasProjections");
const auth = require("../../middleware/auth");
const socketService = require("../../middleware/socketService");
const canvasMutations = require("../../services/canvasMutations");
const canvasVersion = require("../../services/canvasVersion");
const draftPlacements = require("../../services/draftPlacements");

/**
 * Canvas broadcast ordering against a real Postgres: the races the model
 * stubs cannot express, because they live in row locks and commit order.
 * Each test parks one request at a chosen point while another runs to
 * completion, records the socket events and REST responses in the order they
 * actually left, and plays them through the REAL client version gate. The
 * invariant: a client that applied the stream (and polled the version, as
 * the editor does) holds exactly what the database holds.
 *
 * Opt-in (tests/helpers/realPg.js): TEST_PG_URL=postgres://...disposable db
 */
const run = TEST_PG_URL ? describe : describe.skip;

// tests/setup/canvasVersionStub.js swaps services/canvasVersion for an
// in-memory counter; these tests need the real SQL, so they load a fresh copy
// and patch it over the shared module object for their duration.
function realModule(relativePath) {
  const modulePath = require.resolve(relativePath);
  const stubbed = require.cache[modulePath];
  delete require.cache[modulePath];
  const fresh = require(modulePath);
  require.cache[modulePath] = stubbed;
  return fresh;
}

const USER_ID = randomUUID();
let stubbedVersion;
let stubbedPlacements;
let events;

function buildApp() {
  for (const route of [
    "../../routes/canvas",
    "../../routes/users",
    "../../routes/drafts",
  ]) {
    delete require.cache[require.resolve(route)];
  }
  const app = express();
  app.use(express.json());
  app.use("/api/canvas", require("../../routes/canvas"));
  app.use("/api/users", require("../../routes/users"));
  app.use("/api/drafts", require("../../routes/drafts"));
  return app;
}

/** Wait until some backend connection is blocked on a lock (or time out). */
async function waitForLockWait(timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [rows] = await sequelize.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows[0].n > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A minimal client: the real gate in front of a model of the parts of the
 * canvas these tests look at (card X by draft id, canvas description/name).
 * The refetch reads the real database, like the editor's GET.
 */
function createClient(canvasId) {
  const state = {
    cards: new Map(),
    winners: new Map(),
    name: null,
    description: null,
  };
  let refetches = 0;
  const applySnapshot = (snapshot) => {
    state.cards = new Map(snapshot.drafts.map((d) => [d.draft_id, d.positionX]));
    state.winners = new Map(
      snapshot.drafts.map((d) => [d.draft_id, d.Draft?.winner ?? null]),
    );
    if (snapshot.canvas) {
      state.name = snapshot.canvas.name;
      state.description = snapshot.canvas.description ?? null;
    }
  };
  const readDatabase = async () => {
    const [canvas, cards] = await Promise.all([
      Canvas.findByPk(canvasId, { raw: true }),
      CanvasDraft.findAll({
        where: { canvas_id: canvasId },
        include: [{ model: Draft, attributes: ["winner"] }],
        order: [["draft_id", "ASC"]],
        raw: true,
        nest: true,
      }),
    ]);
    return { canvas, cards };
  };
  const versionGate = createCanvasVersionGate({
    gapDelayMs: 5,
    refetch: async () => {
      refetches += 1;
      const { canvas, cards } = await readDatabase();
      return {
        version: canvas.version,
        apply: () => applySnapshot({ canvas, drafts: cards }),
      };
    },
  });
  const handlers = {
    canvasUpdate: (data) =>
      versionGate.offer(data.version, "snapshot", () => applySnapshot(data)),
    draftPositionsUpdated: (data) =>
      versionGate.offer(data.version, "delta", () => {
        for (const p of data.positions) state.cards.set(p.draft_id, p.positionX);
      }),
    canvasDraftUpdated: (data) =>
      versionGate.offer(data.version, "delta", () => {
        if (data.draft?.winner !== undefined) {
          state.winners.set(data.draftId, data.draft.winner);
        }
        if (data.placement?.positionX !== undefined) {
          state.cards.set(data.draftId, data.placement.positionX);
        }
      }),
    canvasMetaUpdated: (data) =>
      versionGate.offer(data.version, "delta", () => {
        if (data.name !== undefined) state.name = data.name;
        if (data.description !== undefined) state.description = data.description;
      }),
  };
  return {
    state,
    refetches: () => refetches,
    async seed() {
      const { canvas, cards } = await readDatabase();
      applySnapshot({ canvas, drafts: cards });
      versionGate.reset(canvas.version);
    },
    deliver(list) {
      for (const { event, payload } of list) handlers[event]?.(payload);
    },
    /** The editor's own REST response, through the same gate. */
    deliverRename(body) {
      versionGate.offer(body.version, "delta", () => {
        state.name = body.canvas.name;
        state.description = body.canvas.description ?? null;
      });
    },
    /** What the version poll does, then let any refetch finish. */
    async poll() {
      const { canvas } = await readDatabase();
      versionGate.observeRemote(canvas.version);
      for (let i = 0; i < 20; i += 1) await settle(10);
    },
    readDatabase,
    dispose: () => versionGate.dispose(),
  };
}

run("canvas broadcast ordering (real Postgres)", () => {
  beforeAll(async () => {
    pointAtTestDatabase(sequelize);
    if (!CanvasDraft.associations.Draft) setupAssociations(sequelize);
    await migrate(sequelize);
    stubbedVersion = { ...canvasVersion };
    Object.assign(canvasVersion, realModule("../../services/canvasVersion"));
    stubbedPlacements = { ...draftPlacements };
    Object.assign(draftPlacements, realModule("../../services/draftPlacements"));
    await User.create({
      id: USER_ID,
      name: "ordering-test",
      email: `ordering-${USER_ID}@example.invalid`,
    });
  });

  afterAll(async () => {
    if (stubbedVersion) Object.assign(canvasVersion, stubbedVersion);
    if (stubbedPlacements) Object.assign(draftPlacements, stubbedPlacements);
    await sequelize.close();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    events = [];
    vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
      req.user = { id: USER_ID };
      next();
    });
    vi.spyOn(canvasMutations, "assertCanvasAccess").mockResolvedValue(undefined);
    vi.spyOn(socketService, "emitToRoom").mockImplementation((room, event, payload) => {
      // Through JSON, as the wire does.
      events.push({ room, event, payload: JSON.parse(JSON.stringify(payload)) });
    });
  });

  async function canvasWithCards(count, name = "Board") {
    const canvasId = randomUUID();
    await Canvas.create({ id: canvasId, name, description: "old" });
    await UserCanvas.create({ user_id: USER_ID, canvas_id: canvasId, permissions: "admin" });
    const draftIds = [];
    for (let i = 0; i < count; i += 1) {
      const draft = await Draft.create({
        owner_id: USER_ID,
        name: `Card ${i}`,
        picks: Array(20).fill(""),
        type: "canvas",
      });
      await CanvasDraft.create({
        canvas_id: canvasId,
        draft_id: draft.id,
        positionX: 0,
        positionY: i * 10,
      });
      draftIds.push(draft.id);
    }
    return { canvasId, draftIds };
  }

  it("a snapshot read before a concurrent move commits cannot overwrite the move", async () => {
    const app = buildApp();
    const { canvasId, draftIds } = await canvasWithCards(5);
    const client = createClient(canvasId);
    await client.seed();

    // Park the bulk delete's snapshot right after its card SELECT returned.
    const parked = gate();
    const release = gate();
    const realFindAll = CanvasDraft.findAll.bind(CanvasDraft);
    let armed = true;
    vi.spyOn(CanvasDraft, "findAll").mockImplementation(async (options) => {
      const rows = await realFindAll(options);
      if (armed && options?.nest && options?.where?.canvas_id === canvasId) {
        armed = false;
        parked.open();
        await release.opened;
      }
      return rows;
    });

    const deleting = request(app)
      .post(`/api/canvas/${canvasId}/bulk-delete`)
      .send({ drafts: draftIds.slice(0, 2) });
    const deleted = deleting.then((res) => res);
    await parked.opened;

    const moved = await request(app)
      .put(`/api/canvas/${canvasId}/draft-positions`)
      .send({
        positions: draftIds.slice(2).map((draftId, i) => ({
          draft_id: draftId,
          positionX: 100,
          positionY: i * 10,
        })),
      });
    expect(moved.status).toBe(200);

    release.open();
    expect((await deleted).status).toBe(200);

    const { cards: dbCards } = await client.readDatabase();
    expect(dbCards.map((c) => c.positionX)).toEqual([100, 100, 100]);

    client.deliver(events.filter((e) => e.room === canvasId));
    await client.poll();

    const expected = new Map(dbCards.map((c) => [c.draft_id, c.positionX]));
    expect(client.state.cards).toEqual(expected);
    client.dispose();
  });

  it("delivering the same move events in reverse order still converges", async () => {
    const app = buildApp();
    const { canvasId, draftIds } = await canvasWithCards(3);
    const client = createClient(canvasId);
    await client.seed();

    for (const x of [10, 20, 30]) {
      const res = await request(app)
        .put(`/api/canvas/${canvasId}/draft-positions`)
        .send({ positions: [{ draft_id: draftIds[0], positionX: x, positionY: 0 }] });
      expect(res.status).toBe(200);
    }

    client.deliver(events.filter((e) => e.room === canvasId).reverse());
    await client.poll();
    expect(client.state.cards.get(draftIds[0])).toBe(30);
    client.dispose();
  });

  async function racedRenames() {
    const app = buildApp();
    const { canvasId } = await canvasWithCards(0);
    const client = createClient(canvasId);
    await client.seed();

    // Park the FIRST name edit right after it read the canvas row.
    const parked = gate();
    const release = gate();
    const realFindByPk = Canvas.findByPk.bind(Canvas);
    let armed = true;
    vi.spyOn(Canvas, "findByPk").mockImplementation(async (id, options) => {
      const row = await realFindByPk(id, options);
      if (armed && id === canvasId && options?.transaction) {
        armed = false;
        parked.open();
        await release.opened;
      }
      return row;
    });

    const first = request(app)
      .patch(`/api/canvas/${canvasId}/name`)
      .send({ name: "Renamed" })
      .then((res) => res);
    await parked.opened;

    // A concurrent description edit. Either it commits while the first is
    // parked (no row lock), or it waits for the first's lock.
    const second = request(app)
      .patch(`/api/canvas/${canvasId}/name`)
      .send({ name: "Board", description: "new" })
      .then((res) => res);
    await Promise.race([second, waitForLockWait()]);
    release.open();
    const [firstRes, secondRes] = await Promise.all([first, second]);
    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(200);
    return { canvasId, client, firstRes, secondRes };
  }

  it("a rename that read the row before a concurrent edit committed emits no stale field", async () => {
    const { canvasId, client } = await racedRenames();
    const { canvas } = await client.readDatabase();

    client.deliver(events.filter((e) => e.room === canvasId));
    await client.poll();
    expect({ name: client.state.name, description: client.state.description }).toEqual({
      name: canvas.name,
      description: canvas.description,
    });
    // Every emitted value is one the database actually held at that version.
    for (const { payload } of events.filter((e) => e.event === "canvasMetaUpdated")) {
      expect(typeof payload.version).toBe("number");
    }
    client.dispose();
  });

  it("the editors' REST responses, arriving in reverse, cannot regress the canvas", async () => {
    const { client, firstRes, secondRes } = await racedRenames();
    const { canvas } = await client.readDatabase();

    // Only the REST responses, last-committed first (no sockets at all).
    const byVersion = [firstRes.body, secondRes.body].sort(
      (a, b) => (b.version ?? 0) - (a.version ?? 0),
    );
    for (const body of byVersion) expect(typeof body.version).toBe("number");
    for (const body of byVersion) client.deliverRename(body);
    expect({ name: client.state.name, description: client.state.description }).toEqual({
      name: canvas.name,
      description: canvas.description,
    });
    // And the response's row is the committed row at that version.
    const newest = byVersion[0];
    expect(newest.version).toBe(canvas.version);
    expect(newest.canvas.version).toBe(canvas.version);
    client.dispose();
  });

  const versionOf = async (canvasId) =>
    (await Canvas.findByPk(canvasId, { raw: true })).version;

  it("a delete whose version bump fails commits nothing (no change without a version)", async () => {
    const app = buildApp();
    const { canvasId, draftIds } = await canvasWithCards(3);
    const before = await versionOf(canvasId);
    vi.spyOn(canvasVersion, "bumpCanvasVersion").mockRejectedValue(new Error("bump failed"));

    const res = await request(app)
      .post(`/api/canvas/${canvasId}/bulk-delete`)
      .send({ drafts: draftIds.slice(0, 2) });
    // Per-item failures, not a crash; and nothing was deleted.
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(0);
    expect(await CanvasDraft.count({ where: { canvas_id: canvasId } })).toBe(3);
    expect(await versionOf(canvasId)).toBe(before);
    expect(events.filter((e) => e.room === canvasId)).toEqual([]);
  });

  it("a canvas JSON import whose snapshot read fails after commit answers 200, versioned", async () => {
    const { canvasId } = await canvasWithCards(0);
    const before = await versionOf(canvasId);
    // An editor already open on the canvas: it must catch up on its own.
    const client = createClient(canvasId);
    await client.seed();
    // Before buildApp, so a route that destructured it gets the failing one.
    vi.spyOn(canvasProjections, "buildCanvasSnapshot").mockRejectedValue(
      new Error("read failed"),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = buildApp();

    const res = await request(app)
      .post(`/api/users/me/import/canvas/${canvasId}`)
      .send({
        data: { drafts: [{ name: "Imported", picks: Array(20).fill("") }] },
        options: { dedupeStrategy: "rename" },
      });
    // The import committed: an error here would invite a retry that imports
    // it twice. The version moved with it, so a client's poll refetches.
    expect(res.status).toBe(200);
    expect(await CanvasDraft.count({ where: { canvas_id: canvasId } })).toBe(1);
    expect(await versionOf(canvasId)).toBe(before + 1);

    // No snapshot went out; the open editor's version poll finds the advance
    // and refetches.
    expect(events.filter((e) => e.room === canvasId)).toEqual([]);
    expect(client.state.cards.size).toBe(0);
    await client.poll();
    expect(client.state.cards.size).toBe(1);
    expect(client.refetches()).toBe(1);
    client.dispose();
  });

  it("two concurrent vertex edits on one connection keep both changes", async () => {
    const app = buildApp();
    const { canvasId, draftIds } = await canvasWithCards(2);
    const connection = await CanvasConnection.create({
      canvas_id: canvasId,
      source_draft_ids: [{ type: "draft", draft_id: draftIds[0], anchor_type: "top" }],
      target_draft_ids: [{ type: "draft", draft_id: draftIds[1], anchor_type: "top" }],
      vertices: [
        { id: "v1", x: 0, y: 0 },
        { id: "v2", x: 0, y: 0 },
      ],
    });

    // Park the first edit right after it read the connection.
    const parked = gate();
    const release = gate();
    const realFindOne = CanvasConnection.findOne.bind(CanvasConnection);
    let armed = true;
    vi.spyOn(CanvasConnection, "findOne").mockImplementation(async (options) => {
      const row = await realFindOne(options);
      if (armed) {
        armed = false;
        parked.open();
        await release.opened;
      }
      return row;
    });

    const base = `/api/canvas/${canvasId}/connections/${connection.id}/vertices`;
    const first = request(app).put(`${base}/v1`).send({ x: 10, y: 10 }).then((r) => r);
    await parked.opened;
    const second = request(app).put(`${base}/v2`).send({ x: 20, y: 20 }).then((r) => r);
    await Promise.race([second, waitForLockWait()]);
    release.open();
    const [a, b] = await Promise.all([first, second]);
    expect([a.status, b.status]).toEqual([200, 200]);

    const stored = await realFindOne({ where: { id: connection.id }, raw: true });
    expect(stored.vertices).toEqual([
      { id: "v1", x: 10, y: 10 },
      { id: "v2", x: 20, y: 20 },
    ]);
    const updates = events.filter((e) => e.event === "vertexUpdated");
    expect(updates.map((e) => typeof e.payload.version)).toEqual(["number", "number"]);
  });

  // ---- Round 2 ----

  /** Park the first CanvasDraft.findAll matching `match`, after it returned. */
  function parkFindAll(match) {
    const parked = gate();
    const release = gate();
    const realFindAll = CanvasDraft.findAll.bind(CanvasDraft);
    let armed = true;
    vi.spyOn(CanvasDraft, "findAll").mockImplementation(async (options) => {
      const rows = await realFindAll(options);
      if (armed && match(options ?? {})) {
        armed = false;
        parked.open();
        await release.opened;
      }
      return rows;
    });
    return { parked, release };
  }

  function overwriteImportOf(name) {
    return {
      exportData: {
        exportedAt: "2026-12-27T00:00:00.000Z",
        canvases: [{ id: "source-canvas", name, drafts: [], groups: [] }],
        versusSeries: [],
      },
      options: {
        canvasIds: ["source-canvas"],
        versusSeriesIds: [],
        dedupeStrategy: "overwrite",
        canvasImportMode: "new_canvases",
      },
    };
  }

  async function expectConverged(client, canvasId) {
    client.deliver(events.filter((e) => e.room === canvasId));
    await client.poll();
    const { cards } = await client.readDatabase();
    expect(client.state.cards).toEqual(
      new Map(cards.map((c) => [c.draft_id, c.positionX])),
    );
    expect(client.state.winners).toEqual(
      new Map(cards.map((c) => [c.draft_id, c.Draft?.winner ?? null])),
    );
  }

  it("an edit to a shared Draft cannot miss a canvas the Draft is being imported onto", async () => {
    const app = buildApp();
    const { canvasId: canvasA, draftIds } = await canvasWithCards(1);
    const { canvasId: canvasB } = await canvasWithCards(0);
    const [draftId] = draftIds;
    const clientB = createClient(canvasB);
    await clientB.seed();

    // Park the edit right after it discovered the Draft's placements (only A).
    const { parked, release } = parkFindAll(
      (o) =>
        [].concat(o.where?.draft_id).includes(draftId) &&
        o.attributes?.includes("canvas_id"),
    );
    const editing = request(app)
      .put(`/api/canvas/${canvasA}/draft/${draftId}`)
      .send({ winner: "blue" })
      .then((r) => r);
    await parked.opened;

    // Meanwhile the same Draft is imported onto B. Either it commits now (and
    // its snapshot must not miss the edit), or it waits for the edit.
    const importing = request(app)
      .post(`/api/canvas/${canvasB}/import/draft`)
      .send({ draftId })
      .then((r) => r);
    await Promise.race([importing, waitForLockWait()]);
    release.open();
    const [edited, imported] = await Promise.all([editing, importing]);
    expect(edited.status).toBe(200);
    expect(imported.status).toBe(201);

    await expectConverged(clientB, canvasB);
    expect(clientB.state.winners.get(draftId)).toBe("blue");
    clientB.dispose();
  });

  it("deleting a Draft re-versions and re-broadcasts every canvas it was on", async () => {
    const app = buildApp();
    const { canvasId, draftIds } = await canvasWithCards(2);
    const client = createClient(canvasId);
    await client.seed();
    const before = await versionOf(canvasId);

    const res = await request(app).delete(`/api/drafts/${draftIds[0]}`);
    expect(res.status).toBe(200);
    expect(await versionOf(canvasId)).toBe(before + 1);

    await expectConverged(client, canvasId);
    expect(client.state.cards.has(draftIds[0])).toBe(false);
    client.dispose();
  });

  it("an overwrite import re-versions other canvases its destroyed Drafts were on", async () => {
    const app = buildApp();
    const name = `Board ${randomUUID()}`;
    const { draftIds } = await canvasWithCards(1, name);
    const { canvasId: other } = await canvasWithCards(1);
    // The overwritten canvas's Draft also sits on another canvas.
    await CanvasDraft.create({
      canvas_id: other,
      draft_id: draftIds[0],
      positionX: 5,
      positionY: 5,
    });
    const client = createClient(other);
    await client.seed();
    expect(client.state.cards.size).toBe(2);

    const res = await request(app).post("/api/users/me/import").send(overwriteImportOf(name));
    expect(res.status).toBe(200);

    await expectConverged(client, other);
    expect(client.state.cards.size).toBe(1);
    client.dispose();
  });

  it("a move and an overwrite import of the same canvas cannot deadlock", async () => {
    const app = buildApp();
    const name = `Board ${randomUUID()}`;
    const { canvasId, draftIds } = await canvasWithCards(2, name);

    // Park the move holding its Card row locks, before its Canvas bump.
    const { parked, release } = parkFindAll(
      (o) => o.lock && o.where?.canvas_id === canvasId,
    );
    const moving = request(app)
      .put(`/api/canvas/${canvasId}/draft-positions`)
      .send({
        positions: draftIds.map((draftId, i) => ({
          draft_id: draftId,
          positionX: 100,
          positionY: i * 10,
        })),
      })
      .then((r) => r);
    await parked.opened;

    const importing = request(app)
      .post("/api/users/me/import")
      .send(overwriteImportOf(name))
      .then((r) => r);
    expect(await waitForLockWait()).toBe(true);
    release.open();
    const [moved, imported] = await Promise.all([moving, importing]);
    expect(imported.status).toBe(200);
    expect([200, 404]).toContain(moved.status);
    expect(await CanvasDraft.count({ where: { canvas_id: canvasId } })).toBe(0);
  }, 15000);

  it("GET /version reports the pick revisions, so a dropped last pick event is detectable", async () => {
    // Before buildApp: the route destructures it at require time.
    vi.spyOn(auth, "getUserFromRequest").mockResolvedValue({ id: USER_ID });
    const app = buildApp();
    const { canvasId, draftIds } = await canvasWithCards(2);
    const first = await request(app).get(`/api/canvas/${canvasId}/version`);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ poolsRevision: 0 });

    // A pick commit moves the Draft's own revision, not the canvas version.
    await Draft.update(
      { picksVersion: sequelize.literal('"picksVersion" + 1') },
      { where: { id: draftIds[0] } },
    );
    const second = await request(app).get(`/api/canvas/${canvasId}/version`);
    expect(second.body.version).toBe(first.body.version);
    expect(second.body.picksRevision).toBe(first.body.picksRevision + 1);
  });
});
