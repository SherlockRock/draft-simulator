import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

// Lock progress across a restart, and pending saves racing a lock. Drives the
// real versus handlers against a one-row fake of the Drafts table: every
// findByPk returns a fresh instance read at call time, and save() writes back
// only the fields that instance changed, as Sequelize does.
const require = createRequire(import.meta.url);
const vsm = require("../../services/versusStateManager");
const VersusSessionManager = require("../../services/versusSessionManager");
const Draft = require("../../models/Draft");
const VersusDraft = require("../../models/VersusDraft");
const {
  setupVersusHandlers,
  processPickLock,
} = require("../../socketHandlers/versusHandlers");
const timerService = require("../../services/versusTimerService");
const { getEffectivePickOrder } = require("../../utils/versusPickOrder");

const SERIES = "series-1";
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

let io, sessions, db, series, team1, team2, readHolds, saveHolds, saveCalls;

const clone = (v) => JSON.parse(JSON.stringify(v ?? null));
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

// Holds the next findByPk (after its read) or save (before its write).
function hold(queue) {
  let release;
  queue.push(new Promise((r) => (release = r)));
  return release;
}

function instance() {
  const loaded = clone(db);
  const row = { ...clone(db) };
  row.save = async () => {
    saveCalls++;
    await saveHolds.shift();
    for (const key of PERSISTED) {
      if (JSON.stringify(row[key] ?? null) !== JSON.stringify(loaded[key] ?? null)) {
        db[key] = clone(row[key]);
      }
    }
  };
  row.update = async (fields) => {
    Object.assign(row, fields);
    await row.save();
  };
  return row;
}

function fakeIo() {
  const emits = [];
  return {
    emits,
    sockets: { adapter: { rooms: new Map() } },
    to: vi.fn((room) => ({
      emit: (event, payload) => emits.push({ room, event, payload: clone(payload) }),
    })),
  };
}

function fakeSocket(id) {
  const handlers = new Map();
  return {
    id,
    handlers,
    rooms: new Set(),
    emit: vi.fn(),
    join: vi.fn(),
    leave: vi.fn(),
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
const draftUpdates = () =>
  io.emits.filter((e) => e.event === "draftUpdate").map((e) => e.payload);

async function pick(socket, champion) {
  const ack = vi.fn();
  await send(socket, "versusPick", { draftId: db.id, champion }, ack);
  return ack.mock.calls.at(-1)?.[0];
}

async function join(socket) {
  await send(socket, "joinVersusDraft", {
    versusDraftId: SERIES,
    draftId: db.id,
  });
  return socket.emit.mock.calls.filter(([e]) => e === "draftStateSync").at(-1)?.[1];
}

async function bothReady() {
  await send(team1, "captainReady", { draftId: db.id });
  await send(team2, "captainReady", { draftId: db.id });
}

// A server restart: every in-memory versus state is gone; the DB row stays.
function restart() {
  for (const id of vsm.getActiveDraftIds()) vsm.removeState(id);
}

beforeEach(() => {
  vi.restoreAllMocks();
  restart();
  io = fakeIo();
  sessions = new VersusSessionManager();
  readHolds = [];
  saveHolds = [];
  saveCalls = 0;
  db = {
    id: randomUUID(),
    versus_draft_id: SERIES,
    seriesIndex: 0,
    blueSideTeam: 1,
    firstPick: "blue",
    picks: Array(20).fill(""),
    completed: false,
    completedAt: null,
    winner: null,
    lockedPickCount: 0,
  };
  series = {
    id: SERIES,
    owner_id: "owner",
    competitive: true,
    type: "standard",
    disabledChampions: [],
    Drafts: [],
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(),
    toJSON: () => ({ id: SERIES }),
  };
  vi.spyOn(Draft, "findByPk").mockImplementation(async (id) => {
    if (id !== db.id) return null;
    const row = instance(); // read now; a hold delays only the reply
    await readHolds.shift();
    return row;
  });
  vi.spyOn(VersusDraft, "findByPk").mockImplementation(async (id) =>
    id === SERIES ? series : null,
  );
  team1 = connect(fakeSocket("s-team1"), "team1_captain"); // blue
  team2 = connect(fakeSocket("s-team2"), "team2_captain"); // red
});

afterEach(() => timerService.stopTimerService());

describe("restart recovery rebuilds lock progress from the database", () => {
  it("restores the current pick and does not count a pending selection as locked", async () => {
    await join(team1);
    await bothReady();
    expect(await pick(team1, "Ahri")).toEqual({ success: true });
    await send(team1, "lockInPick", { draftId: db.id, pickIndex: 0 });
    expect(state().currentPickIndex).toBe(1);
    // Red's selection for pick 1 is saved but not locked.
    expect(await pick(team2, "Zed")).toEqual({ success: true });
    expect(db.picks[0]).toBe("Ahri");
    expect(db.picks[5]).toBe("Zed");
    expect(db.lockedPickCount).toBe(1);

    restart();
    const sync = await join(team1);

    expect(state().currentPickIndex).toBe(1);
    expect(sync.currentPickIndex).toBe(1);
    expect(sync.picks[5]).toBe("Zed"); // still shown, still pending
    expect(state().timerStartedAt).toBeNull();

    // Starting again resumes at the restored pick, not at pick 0.
    await bothReady();
    const started = io.emits.filter((e) => e.event === "draftStarted").at(-1);
    expect(started.payload.currentPickIndex).toBe(1);
    expect(state().currentPickIndex).toBe(1);

    // Red can still change the pending selection before locking it.
    expect(await pick(team2, "Ahri")).toEqual({
      success: false,
      message: "Champion already picked/banned",
    });
    expect(await pick(team2, "Lux")).toEqual({ success: true });
    await send(team2, "lockInPick", { draftId: db.id, pickIndex: 1 });
    expect(state().currentPickIndex).toBe(2);
    expect(db.lockedPickCount).toBe(2);
    expect(db.picks[5]).toBe("Lux");
  });

  it("a pending selection with nothing locked rebuilds at pick 0", async () => {
    await join(team1);
    await bothReady();
    expect(await pick(team1, "Ahri")).toEqual({ success: true });

    restart();
    const sync = await join(team1);

    expect(sync.currentPickIndex).toBe(0);
    expect(sync.picks[0]).toBe("Ahri");
  });

  it("records every lock, including the timer's, and the completing one", async () => {
    await join(team1);
    await bothReady();
    const order = getEffectivePickOrder("blue");
    for (let i = 0; i < 20; i++) {
      await processPickLock(io, db.id, order[i].team, i);
      expect(db.lockedPickCount).toBe(i + 1);
    }
    expect(db.completed).toBe(true);

    restart();
    const sync = await join(team1);
    expect(sync.currentPickIndex).toBe(20);

    // Readying a completed draft must not restart it from pick 0.
    await bothReady();
    expect(state().currentPickIndex).toBe(20);
    expect(state().timerStartedAt).toBeNull();
    expect(io.emits.filter((e) => e.event === "draftStarted")).toHaveLength(1);
  });
});

describe("pending saves and locks are serialized per draft", () => {
  it("a pending save still in flight when the pick locks does not change the locked slot afterwards", async () => {
    await join(team1);
    await bothReady();

    const releaseSave = hold(saveHolds);
    const ack = vi.fn();
    const pending = send(
      team1,
      "versusPick",
      { draftId: db.id, champion: "Ahri" },
      ack,
    );
    await flush();
    expect(saveCalls).toBe(1); // the pending save is in flight

    const lock = processPickLock(io, db.id, "blue", 0); // the timer fires
    await flush();
    releaseSave();
    await Promise.all([pending, lock]);

    expect(state().currentPickIndex).toBe(1);
    const lockUpdate = draftUpdates().find((u) => u.currentPickIndex === 1);
    // What was announced as locked is what is stored, and the last update
    // clients see agrees with both.
    expect(lockUpdate.picks[0]).toBe(db.picks[0]);
    expect(draftUpdates().at(-1).picks[0]).toBe(db.picks[0]);
    expect(draftUpdates().at(-1).currentPickIndex).toBe(1);
    expect(db.lockedPickCount).toBe(1);
  });

  it("a pending save that reaches the write after the lock read is refused", async () => {
    await join(team1);
    await bothReady();
    expect(await pick(team1, "Ahri")).toEqual({ success: true });

    const releaseRead = hold(readHolds); // the lock's draft lookup
    const lock = processPickLock(io, db.id, "blue", 0);
    await flush();

    // Team1 changes the selection while the lock is between read and advance.
    const ack = vi.fn();
    const change = send(
      team1,
      "versusPick",
      { draftId: db.id, champion: "Lux" },
      ack,
    );
    await flush();
    releaseRead();
    await Promise.all([lock, change]);

    expect(state().currentPickIndex).toBe(1);
    const lockUpdate = draftUpdates().find((u) => u.currentPickIndex === 1);
    expect(lockUpdate.picks[0]).toBe(db.picks[0]);
    expect(db.picks[0]).toBe("Ahri");
    expect(ack).toHaveBeenCalledWith({
      success: false,
      message: "Pick already locked",
    });
  });
});

describe("stalled drafts are freed and rebuilt on rejoin", () => {
  it("frees a paused draft after the long grace; a rejoin resumes at the locked pick", async () => {
    await join(team1);
    await bothReady();
    expect(await pick(team1, "Ahri")).toEqual({ success: true });
    await send(team1, "lockInPick", { draftId: db.id, pickIndex: 0 });
    expect(await pick(team2, "Zed")).toEqual({ success: true });
    Object.assign(state(), { isPaused: true, pausedTimeRemaining: 12000 });

    const empty = () => 0;
    vsm.sweepIdleStates(empty, 0);
    vsm.sweepIdleStates(empty, vsm.STALLED_STATE_GRACE_MS - 1);
    expect(state()).not.toBeNull();
    vsm.sweepIdleStates(empty, vsm.STALLED_STATE_GRACE_MS);
    expect(state()).toBeNull();

    const sync = await join(team2);
    expect(sync.currentPickIndex).toBe(1);
    expect(sync.isPaused).toBe(false);
    await bothReady();
    expect(state().currentPickIndex).toBe(1);
    expect(state().timerStartedAt).not.toBeNull();
  });
});
