import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";

// Round 5 (Codex review of the queue rework, review-D-r4): every path into a
// versus draft goes through its one queue, under one spelling of its id.
// Drives the real handlers and routes against a fake Drafts table that, like
// Postgres, matches UUIDs case-insensitively.
const require = createRequire(import.meta.url);
const vsm = require("../../services/versusStateManager");
const VersusSessionManager = require("../../services/versusSessionManager");
const Draft = require("../../models/Draft");
const VersusDraft = require("../../models/VersusDraft");
const auth = require("../../middleware/auth");
const sequelize = require("../../config/database");
const { setupVersusHandlers } = require("../../socketHandlers/versusHandlers");
const timerService = require("../../services/versusTimerService");
const queue = require("../../services/versusDraftQueue");

// Series ids are UUIDs: the routes refuse any other id (utils/draftId).
const SERIES = "5e000000-0000-4000-8000-000000000001";
const PERSISTED = [
  "picks",
  "completed",
  "completedAt",
  "firstPick",
  "blueSideTeam",
  "lockedPickCount",
  "last_edited_at",
  "last_edited_by",
];

let io, sessions, rows, db, series, team1, team2, saveHolds, saveCalls;

const clone = (v) => JSON.parse(JSON.stringify(v ?? null));
// Postgres reads every spelling of a uuid (any case, braces, no hyphens) as
// the same value.
const pgUuid = (v) => String(v).toLowerCase().replace(/[{}-]/g, "");
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
function hold(list) {
  let release;
  list.push(new Promise((r) => (release = r)));
  return release;
}

function newRow(fields = {}) {
  const row = {
    id: randomUUID(),
    versus_draft_id: SERIES,
    seriesIndex: rows.size,
    blueSideTeam: 1,
    firstPick: "blue",
    picks: Array(20).fill(""),
    completed: false,
    completedAt: null,
    winner: null,
    lockedPickCount: 0,
    owner_id: "owner",
    type: "versus",
    ...fields,
  };
  rows.set(row.id, row);
  return row;
}

// A fresh instance of the row as stored now; save() writes back only the
// fields it changed, and nothing once the row is gone.
function instance(id) {
  const stored = rows.get(id);
  const loaded = clone(stored);
  const inst = { ...clone(stored) };
  inst.save = async () => {
    saveCalls++;
    await saveHolds.shift();
    const live = rows.get(id);
    if (!live) return;
    for (const key of PERSISTED) {
      if (
        JSON.stringify(inst[key] ?? null) !==
        JSON.stringify(loaded[key] ?? null)
      ) {
        live[key] = clone(inst[key]);
      }
    }
  };
  inst.update = async (fields) => {
    Object.assign(inst, fields);
    await inst.save();
  };
  inst.destroy = async () => {
    rows.delete(id);
  };
  return inst;
}

function fakeIo() {
  const emits = [];
  return {
    emits,
    sockets: { adapter: { rooms: new Map() } },
    to: vi.fn((room) => ({
      emit: (event, payload) =>
        emits.push({ room, event, payload: clone(payload) }),
    })),
  };
}

// Rooms are tracked on the socket and in the adapter, as Socket.IO does.
function fakeSocket(id) {
  const handlers = new Map();
  const rooms = new Set([id]);
  const adapterRooms = () => io.sockets.adapter.rooms;
  return {
    id,
    handlers,
    rooms,
    emit: vi.fn(),
    join: vi.fn((room) => {
      rooms.add(room);
      if (!adapterRooms().has(room)) adapterRooms().set(room, new Set());
      adapterRooms().get(room).add(id);
    }),
    leave: vi.fn((room) => {
      rooms.delete(room);
      adapterRooms().get(room)?.delete(id);
      if (adapterRooms().get(room)?.size === 0) adapterRooms().delete(room);
    }),
    on: (event, fn) => handlers.set(event, fn),
  };
}

function connect(socket, role) {
  sessions.addParticipant(SERIES, socket, `v-${socket.id}`, role);
  setupVersusHandlers(io, socket, sessions, (s, event, handler) =>
    s.on(event, handler),
  );
  return socket;
}

const send = (socket, event, payload, ack) =>
  socket.handlers.get(event)(payload, ack);
const state = () => vsm.getState(db.id);
const errorsTo = (socket) =>
  socket.emit.mock.calls
    .filter(([e]) => e === "error")
    .map(([, p]) => p.message);
const syncsTo = (socket) =>
  socket.emit.mock.calls
    .filter(([e]) => e === "draftStateSync")
    .map(([, p]) => p);
const roomSize = (draftId) =>
  io.sockets.adapter.rooms.get(`draft:${draftId}`)?.size ?? 0;

async function pick(socket, champion, pickIndex, draftId = db.id) {
  const ack = vi.fn();
  await send(socket, "versusPick", { draftId, champion, pickIndex }, ack);
  return ack.mock.calls.at(-1)?.[0];
}
async function join(socket, draftId = db.id) {
  await send(socket, "joinVersusDraft", { versusDraftId: SERIES, draftId });
  return syncsTo(socket).at(-1);
}
async function bothReady() {
  await send(team1, "captainReady", { draftId: db.id });
  await send(team2, "captainReady", { draftId: db.id });
}
const settingsChange = (socket, change) =>
  send(socket, "versusSetGameSettings", {
    versusDraftId: SERIES,
    draftId: db.id,
    ...change,
  });
function restart() {
  for (const id of vsm.getActiveDraftIds()) vsm.removeState(id);
}

function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (key === "id") {
      const ids = Array.isArray(cond) ? cond : [cond];
      return ids.map(pgUuid).includes(pgUuid(row.id));
    }
    if (key === "versus_draft_id" && typeof cond === "string") {
      return pgUuid(row[key]) === pgUuid(cond);
    }
    if (cond && typeof cond === "object") {
      const [op] = Object.getOwnPropertySymbols(cond);
      return op ? row[key] >= cond[op] : false; // only Op.gte is used
    }
    return row[key] === cond;
  });
}

function routeApp(path, routeModule) {
  vi.spyOn(auth, "authenticate").mockImplementation((req, _res, next) => {
    req.user = { id: "owner" };
    next();
  });
  vi.spyOn(auth, "protect").mockImplementation((req, _res, next) => {
    req.user = { id: "owner" };
    next();
  });
  const routePath = require.resolve(routeModule);
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use(path, require(routeModule));
  return app;
}
const versusApp = () => routeApp("/api/versus-drafts", "../../routes/versus");
const draftsApp = () => routeApp("/api/drafts", "../../routes/drafts");

function fakeTransaction() {
  const tx = {
    finished: undefined,
    commit: vi.fn(async () => (tx.finished = "commit")),
    rollback: vi.fn(async () => (tx.finished = "rollback")),
  };
  return tx;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  restart();
  io = fakeIo();
  sessions = new VersusSessionManager();
  rows = new Map();
  saveHolds = [];
  saveCalls = 0;
  db = newRow({ seriesIndex: 0 });
  series = {
    id: SERIES,
    owner_id: "owner",
    competitive: true,
    type: "standard",
    name: "Series",
    length: 1,
    disabledChampions: [],
    Drafts: [],
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(),
    update: vi.fn().mockResolvedValue(),
    destroy: vi.fn(async () => {
      for (const row of [...rows.values()]) {
        if (row.versus_draft_id === SERIES) rows.delete(row.id);
      }
    }),
    getDrafts: vi.fn(async () =>
      [...rows.values()]
        .filter((r) => r.versus_draft_id === SERIES)
        .sort((a, b) => a.seriesIndex - b.seriesIndex)
        .map((r) => instance(r.id)),
    ),
    toJSON: () => ({ id: SERIES }),
  };
  // Postgres compares uuid values, so any letter case finds the row.
  vi.spyOn(Draft, "findByPk").mockImplementation(async (id) => {
    const key = String(id).toLowerCase();
    return rows.has(key) ? instance(key) : null;
  });
  vi.spyOn(Draft, "findAll").mockImplementation(async ({ where } = {}) =>
    [...rows.values()]
      .filter((r) => matches(r, where))
      .map((r) => instance(r.id)),
  );
  vi.spyOn(Draft, "destroy").mockImplementation(async ({ where } = {}) => {
    const doomed = [...rows.values()].filter((r) => matches(r, where));
    for (const r of doomed) rows.delete(r.id);
    return doomed.length;
  });
  vi.spyOn(VersusDraft, "findByPk").mockImplementation(async (id) =>
    pgUuid(id) === pgUuid(SERIES) ? series : null,
  );
  vi.spyOn(sequelize, "transaction").mockImplementation(async () =>
    fakeTransaction(),
  );
  team1 = connect(fakeSocket("s-team1"), "team1_captain"); // blue
  team2 = connect(fakeSocket("s-team2"), "team2_captain"); // red
});

afterEach(() => timerService.stopTimerService());

// HIGH 1: Postgres treats spellings of a UUID as one row, but rooms, the
// queue and the state map compared strings.
describe("draft ids are canonical at every entry point", () => {
  it("a mixed-case spelling shares the draft's state, queue and room", async () => {
    const upper = db.id.toUpperCase();
    await join(team1);
    await join(team2, upper);
    expect(vsm.getActiveDraftIds()).toEqual([db.id]);
    expect(team2.rooms.has(`draft:${db.id}`)).toBe(true);
    expect(roomSize(db.id)).toBe(2);

    await send(team1, "captainReady", { draftId: db.id });
    await send(team2, "captainReady", { draftId: upper });
    const started = io.emits.filter((e) => e.event === "draftStarted");
    expect(started).toHaveLength(1);
    expect(started[0].payload.draftId).toBe(db.id);

    // A lock sent under another spelling waits behind the selection's save.
    const releaseSave = hold(saveHolds);
    const selection = pick(team1, "Ahri", 0);
    await flush();
    const lock = send(team1, "lockInPick", { draftId: upper, pickIndex: 0 });
    await flush();
    expect(db.lockedPickCount).toBe(0);
    releaseSave();
    expect(await selection).toEqual({ success: true });
    await lock;
    expect(db.lockedPickCount).toBe(1);
    expect(db.picks[0]).toBe("Ahri");
    expect(vsm.getActiveDraftIds()).toEqual([db.id]);
    // One state, so one timer.
    expect(state().currentPickIndex).toBe(1);
  });

  it("a timer check never sees a second state for one draft", async () => {
    await join(team1, db.id.toUpperCase());
    await join(team2, `${db.id.slice(0, 9)}${db.id.slice(9).toUpperCase()}`);
    await bothReady();
    expect(vsm.getActiveDraftIds()).toEqual([db.id]);
  });

  it("an invalid id is refused before any room, queue or state", async () => {
    const braced = `{${db.id}}`; // Postgres would accept this spelling
    await send(team1, "joinVersusDraft", {
      versusDraftId: SERIES,
      draftId: braced,
    });
    expect([...team1.rooms].some((r) => r.startsWith("draft:"))).toBe(false);
    expect(vsm.getActiveDraftIds()).toEqual([]);
    expect(errorsTo(team1)).toContain("Invalid draft id");

    await send(team1, "captainReady", { draftId: "not-a-uuid" });
    expect(errorsTo(team1).at(-1)).toBe("Invalid draft id");
    expect(await pick(team1, "Ahri", 0, 42)).toEqual({
      success: false,
      message: "Invalid draft id",
    });
    expect(queue.size()).toBe(0);
  });
});

// HIGH 3: series edits and deletes destroyed games outside their queues.
describe("destructive series changes run inside each game's queue", () => {
  it("a series shrink refuses a game with locked picks, even with no champion shown", async () => {
    const game2 = newRow({ seriesIndex: 1, lockedPickCount: 2 }); // two empty timer locks
    series.length = 2; // a shrink is decided against the stored length
    const res = await request(versusApp())
      .put(`/api/versus-drafts/${SERIES}`)
      .send({ length: 1 });
    expect(res.status).toBe(400);
    expect(rows.has(game2.id)).toBe(true);
  });

  it("a series shrink refuses a game whose timer is running with nothing locked", async () => {
    const game2 = newRow({ seriesIndex: 1 });
    series.length = 2; // a shrink is decided against the stored length
    vsm.initializeState(game2.id, {}).timerStartedAt = Date.now();
    const res = await request(versusApp())
      .put(`/api/versus-drafts/${SERIES}`)
      .send({ length: 1 });
    expect(res.status).toBe(400);
    expect(rows.has(game2.id)).toBe(true);
  });

  it("a series shrink waits for the game's running task, re-checks, then frees its state", async () => {
    const game2 = newRow({ seriesIndex: 1 });
    series.length = 2; // a shrink is decided against the stored length
    vsm.initializeState(game2.id, {});
    let release;
    const running = queue.enqueue(
      game2.id,
      () => new Promise((r) => (release = r)),
    );
    const put = request(versusApp())
      .put(`/api/versus-drafts/${SERIES}`)
      .send({ length: 1 })
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    expect(rows.has(game2.id)).toBe(true); // not destroyed under a running task
    release();
    await running;
    const res = await put;
    expect(res.status).toBe(200);
    expect(rows.has(game2.id)).toBe(false);
    expect(vsm.getState(game2.id)).toBeNull();
  });

  it("a shrink re-checks inside the queue: a lock that lands first blocks it", async () => {
    const game2 = newRow({ seriesIndex: 1 });
    series.length = 2; // a shrink is decided against the stored length
    let release;
    const running = queue.enqueue(game2.id, async () => {
      await new Promise((r) => (release = r));
      rows.get(game2.id).lockedPickCount = 1; // the running task locked a pick
    });
    const put = request(versusApp())
      .put(`/api/versus-drafts/${SERIES}`)
      .send({ length: 1 })
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    release();
    await running;
    const res = await put;
    expect(res.status).toBe(400);
    expect(rows.has(game2.id)).toBe(true);
  });

  it("a series delete waits for running game tasks and frees every game's state", async () => {
    await join(team1);
    const game2 = newRow({ seriesIndex: 1 });
    vsm.initializeState(game2.id, {});
    let release;
    const running = queue.enqueue(
      db.id,
      () => new Promise((r) => (release = r)),
    );
    const del = request(versusApp())
      .delete(`/api/versus-drafts/${SERIES}`)
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    expect(series.destroy).not.toHaveBeenCalled();
    release();
    await running;
    expect((await del).status).toBe(200);
    expect(series.destroy).toHaveBeenCalledTimes(1);
    expect(vsm.getState(db.id)).toBeNull();
    expect(vsm.getState(game2.id)).toBeNull();
  });

  it("tasks queued behind a delete find no row and change nothing", async () => {
    await join(team1);
    await join(team2);
    await bothReady();
    expect(await pick(team1, "Ahri", 0)).toEqual({ success: true });
    const releaseSave = hold(saveHolds);
    const selection = pick(team1, "Lux", 0); // running when the delete arrives
    await flush();
    const del = request(versusApp())
      .delete(`/api/versus-drafts/${SERIES}`)
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    const lock = send(team1, "lockInPick", { draftId: db.id, pickIndex: 0 });
    const rejoin = join(team2);
    releaseSave();
    await Promise.all([selection, del, lock, rejoin]);
    const saves = saveCalls;

    expect(rows.has(db.id)).toBe(false);
    expect(vsm.getState(db.id)).toBeNull();
    await send(team1, "captainReady", { draftId: db.id });
    await timerService.checkTimers();
    expect(vsm.getActiveDraftIds()).toEqual([]);
    expect(saveCalls).toBe(saves);
  });

  it("deleting one versus game waits for its queue and frees its state", async () => {
    await join(team1);
    let release;
    const running = queue.enqueue(
      db.id,
      () => new Promise((r) => (release = r)),
    );
    const del = request(draftsApp())
      .delete(`/api/drafts/${db.id.toUpperCase()}`)
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    expect(rows.has(db.id)).toBe(true);
    release();
    await running;
    expect((await del).status).toBe(200);
    expect(rows.has(db.id)).toBe(false);
    expect(vsm.getState(db.id)).toBeNull();
  });

  it("deleting a draft by an invalid id answers 404", async () => {
    const res = await request(draftsApp()).delete("/api/drafts/not-a-uuid");
    expect(res.status).toBe(404);
  });
});

// MEDIUM 4: a selection made before the start stays in the old side's slot
// when the order changes, and blocks the side that now picks first.
describe("a settings change reconciles the pending selection", () => {
  async function recoveredWithBlueSelection() {
    await join(team1);
    await bothReady();
    expect(await pick(team1, "Ahri", 0)).toEqual({ success: true });
    restart();
    await join(team1);
    await join(team2);
    expect(db.picks[0]).toBe("Ahri");
    expect(state().currentPickIndex).toBe(0);
  }

  it("after a restart, a first-pick change clears it so red can select", async () => {
    await recoveredWithBlueSelection();
    await settingsChange(team1, { firstPick: "red" });
    expect(db.firstPick).toBe("red");
    expect(db.picks[0]).toBe("");
    const update = io.emits.filter((e) => e.event === "draftUpdate").at(-1);
    expect(update.payload.picks[0]).toBe("");

    await bothReady();
    expect(await pick(team2, "Ahri", 0)).toEqual({ success: true });
    expect(db.picks[5]).toBe("Ahri");
  });

  it("a side swap (as automatic alternation sends) clears it too", async () => {
    await recoveredWithBlueSelection();
    await settingsChange(team2, { blueSideTeam: 2, firstPick: "blue" });
    expect(db.blueSideTeam).toBe(2);
    expect(db.picks[0]).toBe("");
  });

  it("re-sending the stored settings keeps it", async () => {
    await recoveredWithBlueSelection();
    await settingsChange(team1, { blueSideTeam: 1, firstPick: "blue" });
    expect(db.picks[0]).toBe("Ahri");
  });
});

// MEDIUM 6 (backend) and MEDIUM 8.
describe("draft room membership", () => {
  it("a join task that runs after the socket moved on sends no sync", async () => {
    let release;
    const running = queue.enqueue(
      db.id,
      () => new Promise((r) => (release = r)),
    );
    const joining = join(team1); // queued behind the running task
    await flush();
    const other = newRow({ seriesIndex: 1 });
    await join(team1, other.id); // navigated to game 2
    release();
    await Promise.all([running, joining]);
    expect(syncsTo(team1).map((s) => s.draftId)).toEqual([other.id]);
  });

  it("leaveVersusDraft leaves the joined draft's room, and the sweep frees it", async () => {
    await join(team1);
    expect(roomSize(db.id)).toBe(1);
    await send(team1, "leaveVersusDraft", { versusDraftId: SERIES });
    expect(team1.rooms.has(`draft:${db.id}`)).toBe(false);
    expect(team1.rooms.has(`versus:${SERIES}`)).toBe(true); // still on the overview
    expect(roomSize(db.id)).toBe(0);

    await vsm.sweepIdleStates(roomSize, 0);
    await vsm.sweepIdleStates(roomSize, vsm.EMPTY_ROOM_GRACE_MS);
    expect(vsm.getState(db.id)).toBeNull();
  });
});

// MEDIUM 7 (only the coalescing): a stalled queue must not collect one
// expiry task per tick.
describe("timer checks are coalesced", () => {
  it("at most one expiry per draft and timer run waits in the queue", async () => {
    await join(team1);
    await bothReady();
    timerService.initializeTimerService(io);
    timerService.stopTimerService(); // keep io; tick by hand
    state().timerStartedAt = Date.now() - 31000;

    let release;
    const running = queue.enqueue(
      db.id,
      () => new Promise((r) => (release = r)),
    );
    const ticks = [];
    const settled = [];
    for (let i = 0; i < 5; i++) {
      const tick = timerService.checkTimers();
      tick.then(() => (settled[i] = true));
      ticks.push(tick);
    }
    await flush();
    // Only the first tick queued an expiry; the rest had nothing to wait on.
    expect([1, 2, 3, 4].map((i) => settled[i] === true)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(settled[0]).toBeUndefined();

    release();
    await running;
    await Promise.all(ticks);
    expect(db.lockedPickCount).toBe(1);
    expect(state().currentPickIndex).toBe(1);

    // A new timer run is a new epoch: its expiry queues again.
    state().timerStartedAt = Date.now() - 31000;
    await timerService.checkTimers();
    expect(db.lockedPickCount).toBe(2);
  });
});

// Round 6 (Codex review of round 5, review-D-r5). HIGH 1 and HIGH 2: a
// series' membership (growth, shrink, delete) changes one request at a time,
// so a request never acts on a list of games another one has changed.
describe("series membership changes run one at a time", () => {
  let listHolds, destroyHolds;
  const wait = (ms = 50) => new Promise((r) => setTimeout(r, ms));
  const seriesGames = () =>
    [...rows.values()]
      .filter((r) => r.versus_draft_id === SERIES)
      .sort((a, b) => a.seriesIndex - b.seriesIndex);
  const put = (body) =>
    request(versusApp())
      .put(`/api/versus-drafts/${SERIES}`)
      .send(body)
      .then((r) => r);
  const del = () =>
    request(versusApp())
      .delete(`/api/versus-drafts/${SERIES}`)
      .then((r) => r);

  beforeEach(() => {
    listHolds = [];
    destroyHolds = [];
    let seriesGone = false;
    // The list is read when the call starts and returned after any hold:
    // a request that holds here acts on what it read.
    series.getDrafts = vi.fn(async () => {
      const snapshot = seriesGames().map((r) => instance(r.id));
      await listHolds.shift();
      return snapshot;
    });
    series.update = vi.fn(async (fields) => Object.assign(series, fields));
    series.destroy = vi.fn(async () => {
      await destroyHolds.shift();
      seriesGone = true;
      for (const row of seriesGames()) rows.delete(row.id);
    });
    VersusDraft.findByPk.mockImplementation(async (id) =>
      pgUuid(id) === pgUuid(SERIES) && !seriesGone ? series : null,
    );
    vi.spyOn(Draft, "create").mockImplementation(async (fields) =>
      newRow({ ...fields }),
    );
  });

  // Every game the series lists exists, numbered 0..length-1.
  function expectConsistent() {
    expect(seriesGames().map((g) => g.seriesIndex)).toEqual(
      Array.from({ length: series.length }, (_, i) => i),
    );
  }

  it("a growth that arrives while a shrink is saving cannot leave a game past the new length", async () => {
    newRow({ seriesIndex: 1 });
    newRow({ seriesIndex: 2 });
    series.length = 3;
    const releaseList = hold(listHolds);
    const shrink = put({ length: 1 }); // has read games 0..2, holds there
    await wait();
    const growth = put({ length: 4 });
    await wait();
    releaseList();
    const [shrunk, grown] = await Promise.all([shrink, growth]);
    expect(shrunk.status).toBe(200);
    expect(grown.status).toBe(200);
    expectConsistent();
    expect(series.length).toBe(4); // the growth ran on the shrunk series
  });

  it("a growth that arrives while a delete waits for a game's task finds no series", async () => {
    let release;
    const running = queue.enqueue(
      db.id,
      () => new Promise((r) => (release = r)),
    );
    const deleting = del();
    await wait();
    const growth = put({ length: 2 });
    await wait();
    // The growth waits for the delete: no game was added under it.
    const added = seriesGames().find((g) => g.seriesIndex === 1);
    let releaseAdded, addedTask;
    if (added) {
      // (Before the fix) a task now runs on the added game.
      addedTask = queue.enqueue(added.id, async () => {
        await new Promise((r) => (releaseAdded = r));
        return rows.has(added.id);
      });
    }
    release();
    await running;
    await wait();
    if (added) {
      releaseAdded();
      expect(await addedTask).toBe(true); // not deleted under its running task
    }
    expect(added).toBeUndefined();
    expect((await deleting).status).toBe(200);
    expect((await growth).status).toBe(404);
    expect(rows.size).toBe(0);
  });

  it("a game added while a delete is destroying the series cannot keep its state", async () => {
    await join(team1);
    const releaseDestroy = hold(destroyHolds);
    const deleting = del();
    await wait();
    const growth = put({ length: 2 });
    await wait();
    const added = seriesGames().find((g) => g.seriesIndex === 1);
    if (added) await join(team1, added.id); // (before the fix) state for it
    releaseDestroy();
    expect((await deleting).status).toBe(200);
    expect((await growth).status).toBe(404);
    expect(rows.size).toBe(0);
    expect(vsm.getActiveDraftIds()).toEqual([]);
  });

  it("deleting one game of a series waits for a series update in progress", async () => {
    const game2 = newRow({ seriesIndex: 1 });
    newRow({ seriesIndex: 2 });
    series.length = 3;
    const releaseList = hold(listHolds);
    const shrink = put({ length: 2 });
    await wait();
    const deleting = request(draftsApp())
      .delete(`/api/drafts/${game2.id}`)
      .then((r) => r);
    await wait();
    expect(rows.has(game2.id)).toBe(true); // waits for the series update
    releaseList();
    expect((await shrink).status).toBe(200);
    expect((await deleting).status).toBe(200);
    expect(rows.has(game2.id)).toBe(false);
  });

  // MEDIUM 4: a length change the server refuses must not answer 200.
  it("a length change after Game 1 started (an empty timer lock) answers 400", async () => {
    db.lockedPickCount = 1;
    const res = await put({ name: "Renamed", length: 2 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/length/i);
    expect(seriesGames()).toHaveLength(1);
    expect(series.update).not.toHaveBeenCalled();
  });

  it("a metadata update that resends the unchanged length still succeeds after the start", async () => {
    db.lockedPickCount = 1;
    const res = await put({ name: "Renamed", length: 1 });
    expect(res.status).toBe(200);
    expect(series.name).toBe("Renamed");
  });
});

// Round 7 (Codex review of round 6, review-D-r6).
describe("round 7: series ids, creation and stored length", () => {
  let listHolds, createHolds;
  const wait = (ms = 50) => new Promise((r) => setTimeout(r, ms));
  const gamesOf = (id) =>
    [...rows.values()]
      .filter((r) => r.versus_draft_id === id)
      .sort((a, b) => a.seriesIndex - b.seriesIndex);
  const seriesGames = () => gamesOf(SERIES);
  const put = (body, id = SERIES) =>
    request(versusApp())
      .put(`/api/versus-drafts/${id}`)
      .send(body)
      .then((r) => r);

  beforeEach(() => {
    listHolds = [];
    createHolds = [];
    let seriesGone = false;
    series.getDrafts = vi.fn(async () => {
      const snapshot = seriesGames().map((r) => instance(r.id));
      await listHolds.shift();
      return snapshot;
    });
    series.update = vi.fn(async (fields) => Object.assign(series, fields));
    series.destroy = vi.fn(async () => {
      seriesGone = true;
      for (const row of seriesGames()) rows.delete(row.id);
    });
    VersusDraft.findByPk.mockImplementation(async (id) =>
      pgUuid(id) === pgUuid(SERIES) && !seriesGone ? series : null,
    );
    vi.spyOn(Draft, "create").mockImplementation(async (fields) => {
      await createHolds.shift();
      return newRow({ ...fields });
    });
  });

  // HIGH 1: another spelling of the series id took another series key.
  describe("a series id in any spelling but the canonical one is refused", () => {
    const hyphenless = SERIES.replace(/-/g, "");
    const braced = `{${SERIES}}`;

    it("a hyphenless delete racing a canonical growth is refused, and the growth's game survives", async () => {
      vsm.initializeState(db.id, {});
      const releaseList = hold(listHolds);
      const growth = put({ length: 2 }); // holds the series key and Game 1
      await wait();
      const deleting = request(versusApp())
        .delete(`/api/versus-drafts/${hyphenless}`)
        .then((r) => r);
      await wait();
      releaseList();
      const [grown, deleted] = await Promise.all([growth, deleting]);
      expect(grown.status).toBe(200);
      expect(deleted.status).toBe(404);
      expect(series.destroy).not.toHaveBeenCalled();
      expect(seriesGames().map((g) => g.seriesIndex)).toEqual([0, 1]);
      expect(vsm.getState(db.id)).not.toBeNull();
    });

    it("a braced shrink racing a canonical growth is refused before any queue", async () => {
      const releaseList = hold(listHolds);
      const growth = put({ length: 3 });
      await wait();
      const shrink = put({ length: 1 }, braced);
      await wait();
      releaseList();
      const [grown, shrunk] = await Promise.all([growth, shrink]);
      expect(grown.status).toBe(200);
      expect(shrunk.status).toBe(404);
      expect(series.length).toBe(3);
      expect(seriesGames().map((g) => g.seriesIndex)).toEqual([0, 1, 2]);
    });

    it("every series route refuses the other spellings without touching the database or a queue", async () => {
      const findAll = Draft.findAll;
      findAll.mockClear();
      VersusDraft.findByPk.mockClear();
      for (const id of [hyphenless, braced, "not-a-uuid"]) {
        const app = versusApp();
        const enc = encodeURIComponent(id);
        expect(
          (await request(app).get(`/api/versus-drafts/${enc}`)).status,
        ).toBe(404);
        expect(
          (await request(app).get(`/api/versus-drafts/${enc}/drafts`)).status,
        ).toBe(404);
        expect(
          (
            await request(app)
              .put(`/api/versus-drafts/${enc}`)
              .send({ name: "X" })
          ).status,
        ).toBe(404);
        expect(
          (await request(app).delete(`/api/versus-drafts/${enc}`)).status,
        ).toBe(404);
      }
      expect(findAll).not.toHaveBeenCalled();
      expect(VersusDraft.findByPk).not.toHaveBeenCalled();
      expect(queue.size()).toBe(0);
    });

    it("an upper-case spelling is the same series: it shares the series key", async () => {
      const releaseList = hold(listHolds);
      const growth = put({ length: 2 });
      await wait();
      const deleting = request(versusApp())
        .delete(`/api/versus-drafts/${SERIES.toUpperCase()}`)
        .then((r) => r);
      await wait();
      expect(series.destroy).not.toHaveBeenCalled();
      releaseList();
      expect((await growth).status).toBe(200);
      expect((await deleting).status).toBe(200);
      expect(rows.size).toBe(0);
    });
  });

  // HIGH 2: series POST committed the series before creating its games.
  describe("creating a series", () => {
    let visible, txs;
    beforeEach(() => {
      visible = new Map();
      txs = [];
      // Rows written in a transaction show only once it commits.
      sequelize.transaction.mockImplementation(async () => {
        const tx = fakeTransaction();
        tx.writes = [];
        tx.commit = vi.fn(async () => {
          tx.finished = "commit";
          for (const write of tx.writes) write();
        });
        txs.push(tx);
        return tx;
      });
      const write = (options, fn) =>
        options?.transaction ? options.transaction.writes.push(fn) : fn();
      vi.spyOn(VersusDraft, "create").mockImplementation(
        async (fields, options) => {
          const created = {
            id: randomUUID(),
            ...fields,
            getDrafts: vi.fn(async () =>
              gamesOf(created.id).map((r) => instance(r.id)),
            ),
            update: vi.fn(async (f) => Object.assign(created, f)),
            toJSON() {
              return {
                id: created.id,
                length: created.length,
                Drafts: created.Drafts,
              };
            },
          };
          write(options, () => visible.set(created.id, created));
          return created;
        },
      );
      Draft.create.mockImplementation(async (fields, options) => {
        await createHolds.shift();
        const row = { id: randomUUID(), picks: Array(20).fill(""), ...fields };
        write(options, () => rows.set(row.id, row));
        return row;
      });
      VersusDraft.findByPk.mockImplementation(async (id) => {
        const found = [...visible.values()].find(
          (s) => pgUuid(s.id) === pgUuid(id),
        );
        if (!found) return null;
        return Object.assign(found, {
          Drafts: gamesOf(found.id).map((r) => clone(r)),
        });
      });
      vi.spyOn(auth, "optionalAuth").mockImplementation((req, _res, next) => {
        req.user = { id: "owner" };
        next();
      });
    });

    it("a series whose games are still being created cannot be seen or edited", async () => {
      const app = versusApp();
      const releaseCreate = hold(createHolds);
      const posting = request(app)
        .post("/api/versus-drafts")
        .send({ name: "New", length: 3 })
        .then((r) => r);
      await wait();
      const id = (await VersusDraft.create.mock.results[0].value).id;

      expect((await request(app).get(`/api/versus-drafts/${id}`)).status).toBe(
        404,
      );
      expect((await put({ length: 1 }, id)).status).toBe(404);

      releaseCreate();
      const res = await posting;
      expect(res.status).toBe(201);
      expect(res.body.id).toBe(id);
      expect(txs[0].commit).toHaveBeenCalledTimes(1); // the POST's
      const got = await request(app).get(`/api/versus-drafts/${id}`);
      expect(got.status).toBe(200);
      expect(got.body.length).toBe(3);
      expect(got.body.Drafts.map((g) => g.seriesIndex)).toEqual([0, 1, 2]);
    });

    it("a failed game creation leaves no series behind", async () => {
      Draft.create.mockImplementationOnce(async () => {
        throw new Error("db down");
      });
      const res = await request(versusApp())
        .post("/api/versus-drafts")
        .send({ name: "New", length: 2 });
      expect(res.status).toBe(500);
      expect(visible.size).toBe(0);
      expect(txs[0].rollback).toHaveBeenCalledTimes(1);
    });
  });

  // MEDIUM 4: "length changed" compared the request with the surviving games.
  describe("a length change is decided against the stored length", () => {
    async function seriesOfThreeLessOne() {
      const game2 = newRow({ seriesIndex: 1 });
      const game3 = newRow({ seriesIndex: 2 });
      series.length = 3;
      const res = await request(draftsApp()).delete(`/api/drafts/${game2.id}`);
      expect(res.status).toBe(200);
      return [db.id, game3.id];
    }

    it("a metadata edit after deleting one game keeps the games as they are", async () => {
      const left = await seriesOfThreeLessOne();
      const res = await put({ name: "Renamed", length: 3 });
      expect(res.status).toBe(200);
      expect(series.name).toBe("Renamed");
      expect(series.length).toBe(3);
      expect(Draft.create).not.toHaveBeenCalled();
      expect(seriesGames().map((g) => g.id)).toEqual(left);
    });

    it("the same edit succeeds after Game 1 has started", async () => {
      const left = await seriesOfThreeLessOne();
      db.lockedPickCount = 1;
      const res = await put({ name: "Renamed", length: 3 });
      expect(res.status).toBe(200);
      expect(series.name).toBe("Renamed");
      expect(seriesGames().map((g) => g.id)).toEqual(left);
    });
  });
});

// LOW 5: navigation during the join task's draft lookup.
describe("the join task re-checks the room after its lookup", () => {
  it("a join whose draft lookup outlasts the socket's stay sends no sync and builds no state", async () => {
    const lookup = Draft.findByPk.getMockImplementation();
    let release;
    Draft.findByPk.mockImplementationOnce(async (id) => {
      await new Promise((r) => (release = r));
      return lookup(id);
    });
    const joining = join(team1);
    await flush();
    const other = newRow({ seriesIndex: 1 });
    await join(team1, other.id); // navigated to game 2 during the lookup
    release();
    await joining;
    expect(syncsTo(team1).map((s) => s.draftId)).toEqual([other.id]);
    expect(vsm.getState(db.id)).toBeNull();
  });
});
