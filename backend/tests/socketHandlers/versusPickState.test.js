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
const queue = require("../../services/versusDraftQueue");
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
let saveFailures, readsUntilFailure;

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
    if (saveFailures.shift()) throw new Error("database unavailable");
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
    rooms: new Set([id]),
    emit: vi.fn(),
    // Rooms are tracked, as Socket.IO does: a join's sync goes only to a
    // socket still in the draft's room.
    join: vi.fn(function (room) {
      this.rooms.add(room);
    }),
    leave: vi.fn(function (room) {
      this.rooms.delete(room);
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
const draftUpdates = () =>
  io.emits.filter((e) => e.event === "draftUpdate").map((e) => e.payload);

// The next save (in call order) rejects without writing.
const failNextSave = () => saveFailures.push(true);
// The draft read after the next `skip` reads (in call order) rejects.
const failReadAfter = (skip) => (readsUntilFailure = skip);

async function pick(socket, champion, pickIndex) {
  const ack = vi.fn();
  await send(socket, "versusPick", { draftId: db.id, champion, pickIndex }, ack);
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
  saveFailures = [];
  readsUntilFailure = null;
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
    if (readsUntilFailure !== null && readsUntilFailure-- === 0) {
      readsUntilFailure = null;
      throw new Error("database unavailable");
    }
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
    await vsm.sweepIdleStates(empty, 0);
    await vsm.sweepIdleStates(empty, vsm.STALLED_STATE_GRACE_MS - 1);
    expect(state()).not.toBeNull();
    await vsm.sweepIdleStates(empty, vsm.STALLED_STATE_GRACE_MS);
    expect(state()).toBeNull();

    const sync = await join(team2);
    expect(sync.currentPickIndex).toBe(1);
    expect(sync.isPaused).toBe(false);
    await bothReady();
    expect(state().currentPickIndex).toBe(1);
    expect(state().timerStartedAt).not.toBeNull();
  });
});

const errorsTo = (socket) =>
  socket.emit.mock.calls.filter(([e]) => e === "error").map(([, p]) => p.message);

// Locks every pick before `upTo` with the timer path.
async function lockThrough(upTo) {
  const order = getEffectivePickOrder("blue");
  for (let i = 0; i < upTo; i++) {
    await processPickLock(io, db.id, order[i].team, i);
  }
}

describe("a failed lock save leaves live state where the database is", () => {
  it("a failed manual lock does not advance, and a retry locks the same pick", async () => {
    await join(team1);
    await bothReady();
    expect(await pick(team1, "Ahri", 0)).toEqual({ success: true });

    failNextSave();
    await send(team1, "lockInPick", { draftId: db.id, pickIndex: 0 });
    expect(errorsTo(team1)).toContain("Failed to lock in pick");
    expect(db.lockedPickCount).toBe(0);
    expect(state().currentPickIndex).toBe(0);
    expect(draftUpdates().some((u) => u.currentPickIndex === 1)).toBe(false);

    await send(team1, "lockInPick", { draftId: db.id, pickIndex: 0 });
    expect(state().currentPickIndex).toBe(1);
    expect(db.lockedPickCount).toBe(1);
  });

  it("a failed completing lock leaves the draft running at the last pick", async () => {
    await join(team1);
    await bothReady();
    await lockThrough(19);
    expect(db.lockedPickCount).toBe(19);

    failNextSave();
    await expect(processPickLock(io, db.id, "red", 19)).rejects.toThrow();
    expect(db.completed).toBe(false);
    expect(state().currentPickIndex).toBe(19);
    expect(state().timerStartedAt).not.toBeNull();

    await processPickLock(io, db.id, "red", 19);
    expect(db.completed).toBe(true);
    expect(db.lockedPickCount).toBe(20);
    expect(state().currentPickIndex).toBe(20);
  });

  it("a failed save from the timer is handled, and the next tick retries", async () => {
    await join(team1);
    await bothReady();
    timerService.initializeTimerService(io);
    timerService.stopTimerService(); // keep io; tick by hand
    state().timerStartedAt = Date.now() - 31000;

    failNextSave();
    await expect(timerService.checkTimers()).resolves.toBeUndefined();
    expect(state().currentPickIndex).toBe(0);
    expect(db.lockedPickCount).toBe(0);

    await timerService.checkTimers();
    expect(state().currentPickIndex).toBe(1);
    expect(db.lockedPickCount).toBe(1);
  });
});

describe("pick changes are serialized with pending saves and locks", () => {
  async function blueLocksAhri() {
    await join(team1);
    await bothReady();
    expect(await pick(team1, "Ahri", 0)).toEqual({ success: true });
    await send(team1, "lockInPick", { draftId: db.id, pickIndex: 0 });
    expect(state().currentPickIndex).toBe(1);
  }

  // Red selects and locks Zed at pick 1 (picks[5]) while `held` is between
  // its read and its write.
  async function redLocksZedDuring(held, release) {
    const zed = vi.fn();
    const selecting = send(
      team2,
      "versusPick",
      { draftId: db.id, champion: "Zed", pickIndex: 1 },
      zed,
    );
    await flush(10);
    const locking = send(team2, "lockInPick", { draftId: db.id, pickIndex: 1 });
    await flush(10);
    release();
    await Promise.all([held, selecting, locking]);
    expect(zed).toHaveBeenCalledWith({ success: true });
  }

  it("an approval saved after another slot locks does not erase it", async () => {
    await blueLocksAhri();
    await send(team1, "requestPickChange", {
      draftId: db.id,
      pickIndex: 0,
      newChampion: "Lux",
    });
    const { requestId } = io.emits.find(
      (e) => e.event === "pickChangeRequested",
    ).payload;

    const release = hold(saveHolds); // the approval's save
    const approving = send(team2, "respondPickChange", {
      draftId: db.id,
      requestId,
      approved: true,
    });
    await flush(10);
    await redLocksZedDuring(approving, release);

    expect(db.picks[0]).toBe("Lux");
    expect(db.picks[5]).toBe("Zed");
    expect(db.lockedPickCount).toBe(2);
    expect(state().currentPickIndex).toBe(2);
    expect(draftUpdates().at(-1).picks[5]).toBe("Zed");
  });

  it("a scrim pick change saved after another slot locks does not erase it", async () => {
    series.competitive = false;
    await blueLocksAhri();

    const release = hold(saveHolds); // the change's save
    const changing = send(team1, "requestPickChange", {
      draftId: db.id,
      pickIndex: 0,
      newChampion: "Lux",
    });
    await flush(10);
    await redLocksZedDuring(changing, release);

    expect(db.picks[0]).toBe("Lux");
    expect(db.picks[5]).toBe("Zed");
    expect(db.lockedPickCount).toBe(2);
    expect(draftUpdates().at(-1).picks[5]).toBe("Zed");
  });

  it("an approval is refused if its champion was taken after the request", async () => {
    await blueLocksAhri();
    await send(team1, "requestPickChange", {
      draftId: db.id,
      pickIndex: 0,
      newChampion: "Lux",
    });
    const { requestId } = io.emits.find(
      (e) => e.event === "pickChangeRequested",
    ).payload;
    expect(await pick(team2, "Lux", 1)).toEqual({ success: true });

    await send(team2, "respondPickChange", {
      draftId: db.id,
      requestId,
      approved: true,
    });

    expect(db.picks[0]).toBe("Ahri");
    expect(db.picks[5]).toBe("Lux");
    expect(io.emits.some((e) => e.event === "pickChangeRejected")).toBe(true);
  });
});

describe("a selection names the pick it is for", () => {
  it("a selection for a pick that locked is refused, not written to the next pick", async () => {
    await join(team1);
    await bothReady();
    await lockThrough(7); // red is on the clock for picks 7 and 8
    expect(await pick(team2, "Zed", 7)).toEqual({ success: true });
    const before = clone(db.picks);

    const release = hold(saveHolds); // the lock of pick 7
    const lock = processPickLock(io, db.id, "red", 7);
    await flush(10);
    const ack = vi.fn();
    const late = send(
      team2,
      "versusPick",
      { draftId: db.id, champion: "Lux", pickIndex: 7 },
      ack,
    );
    await flush(10);
    release();
    await Promise.all([lock, late]);

    expect(state().currentPickIndex).toBe(8);
    expect(ack).toHaveBeenCalledWith({
      success: false,
      message: "Pick already locked",
    });
    expect(db.picks).toEqual(before);
  });
});

describe("a completed draft cannot be paused", () => {
  it("pause and resume on a completed scrim are refused and the state stays sweepable", async () => {
    series.competitive = false;
    await join(team1);
    await bothReady();
    await lockThrough(20);
    expect(db.completed).toBe(true);

    await send(team1, "requestPause", { draftId: db.id });
    await send(team1, "requestPause", { draftId: db.id });
    expect(state().isPaused).toBe(false);
    expect(state().timerStartedAt).toBeNull();
    expect(errorsTo(team1)).toContain("The draft is complete");

    const empty = () => 0;
    await vsm.sweepIdleStates(empty, 0);
    await vsm.sweepIdleStates(empty, vsm.EMPTY_ROOM_GRACE_MS);
    expect(state()).toBeNull();
  });

  it("competitive pause requests on a completed draft are refused", async () => {
    await join(team1);
    await bothReady();
    await lockThrough(20);

    await send(team1, "requestPause", { draftId: db.id });
    expect(state().pauseRequestedBy).toBeNull();
    expect(errorsTo(team1)).toContain("The draft is complete");
  });

  it("a timer left at the terminal index does not keep the state alive", async () => {
    await join(team1);
    Object.assign(state(), { currentPickIndex: 20, timerStartedAt: 1 });
    const empty = () => 0;
    await vsm.sweepIdleStates(empty, 0);
    await vsm.sweepIdleStates(empty, vsm.EMPTY_ROOM_GRACE_MS);
    expect(state()).toBeNull();
  });
});

describe("a rejected settings change restores the stored settings", () => {
  it("after a restart with a locked pick, the requester gets the stored settings back", async () => {
    await join(team1);
    await bothReady();
    await lockThrough(1);
    restart();
    await join(team1);
    expect(state().timerStartedAt).toBeNull();

    await send(team1, "versusSetGameSettings", {
      versusDraftId: SERIES,
      draftId: db.id,
      blueSideTeam: 2,
      firstPick: "red",
    });

    expect(db.blueSideTeam).toBe(1);
    expect(db.firstPick).toBe("blue");
    expect(errorsTo(team1)).toContain(
      "Cannot change settings after draft has started",
    );
    const restored = team1.emit.mock.calls
      .filter(([e]) => e === "gameSettingsUpdate")
      .at(-1)?.[1];
    expect(restored).toEqual({
      draftId: db.id,
      firstPick: "blue",
      blueSideTeam: 1,
    });
    expect(
      team1.emit.mock.calls.some(([e]) => e === "versusSeriesUpdate"),
    ).toBe(true);
  });
});

const settingsChange = (socket, change) =>
  send(socket, "versusSetGameSettings", {
    versusDraftId: SERIES,
    draftId: db.id,
    ...change,
  });
const roomSettingsUpdates = () =>
  io.emits.filter((e) => e.event === "gameSettingsUpdate");

// Round 3, finding 1: settings writes are ordered with locks (draft queue).
describe("settings changes are serialized with locks", () => {
  it("a first-pick change during a pending lock cannot overwrite the locked ban", async () => {
    await join(team1);
    await bothReady();
    expect(await pick(team1, "Ahri", 0)).toEqual({ success: true });

    const releaseSave = hold(saveHolds); // the lock's save
    const lock = send(team1, "lockInPick", { draftId: db.id, pickIndex: 0 });
    await flush();
    const change = settingsChange(team2, { firstPick: "red" });
    await flush();
    releaseSave();
    await Promise.all([lock, change]);

    expect(db.firstPick).toBe("blue");
    expect(state().firstPick).toBe("blue");
    expect(errorsTo(team2)).toContain(
      "Cannot change settings after draft has started",
    );
    // Blue's next selection does not land on the locked ban.
    await pick(team1, "Lux", 1);
    expect(db.picks[0]).toBe("Ahri");
    expect(db.lockedPickCount).toBe(1);
  });

  it("a change once the timer has started is refused, even before any lock", async () => {
    await join(team1);
    await bothReady();
    await settingsChange(team1, { firstPick: "red", blueSideTeam: 2 });
    expect(db.firstPick).toBe("blue");
    expect(db.blueSideTeam).toBe(1);
    expect(state().firstPick).toBe("blue");
    expect(roomSettingsUpdates()).toHaveLength(0);
  });

  it("publishes the new settings only after a successful save, and a failed save leaves the queue running", async () => {
    await join(team1);
    failNextSave();
    await settingsChange(team1, { firstPick: "red" });
    expect(db.firstPick).toBe("blue");
    expect(state().firstPick).toBe("blue");
    expect(roomSettingsUpdates()).toHaveLength(0);
    expect(errorsTo(team1)).toContain("Failed to update game settings");

    // The queue keeps running: a pick write still goes through.
    await bothReady();
    expect(await pick(team1, "Ahri", 0)).toEqual({ success: true });
    await settingsChange(team1, { firstPick: "red" }); // timer running now
    expect(db.firstPick).toBe("blue");
  });

  it("an unstarted draft still takes a settings change", async () => {
    await join(team1);
    await settingsChange(team1, { firstPick: "red", blueSideTeam: 2 });
    expect(db.firstPick).toBe("red");
    expect(db.blueSideTeam).toBe(2);
    expect(state().firstPick).toBe("red");
    expect(roomSettingsUpdates().at(-1).payload).toEqual({
      draftId: db.id,
      firstPick: "red",
      blueSideTeam: 2,
    });
  });
});

// Round 3, finding 2: pause and resume are ordered with locks (draft queue).
describe("pause and resume are serialized with locks", () => {
  async function expiredLockHeld() {
    await join(team1);
    await bothReady();
    timerService.initializeTimerService(io);
    timerService.stopTimerService(); // keep io; tick by hand
    state().timerStartedAt = Date.now() - 31000; // pick 0 expired
    const releaseSave = hold(saveHolds);
    const tick = timerService.checkTimers();
    await flush();
    expect(saveCalls).toBe(1); // the auto-lock save is in flight
    return { releaseSave, tick };
  }

  it("a scrim pause during an expired lock save does not skip the next turn", async () => {
    series.competitive = false;
    const { releaseSave, tick } = await expiredLockHeld();

    const pause = send(team1, "requestPause", { draftId: db.id });
    await flush();
    releaseSave();
    await Promise.all([tick, pause]);

    expect(state().currentPickIndex).toBe(1);
    expect(state().isPaused).toBe(true);
    // Timed against pick 1, which owns the timer now, not expired pick 0.
    expect(state().pausedTimeRemaining).toBeGreaterThan(25000);

    await send(team1, "requestPause", { draftId: db.id }); // resume
    expect(state().isPaused).toBe(false);
    await timerService.checkTimers();
    expect(state().currentPickIndex).toBe(1);
    expect(db.lockedPickCount).toBe(1);
  });

  it("a competitive approval during an expired lock save times the new pick", async () => {
    const { releaseSave, tick } = await expiredLockHeld();
    // Both queue behind the held auto-lock.
    const request = send(team1, "requestPause", { draftId: db.id });
    const approve = send(team2, "approvePause", { draftId: db.id });
    await flush();
    expect(state().isPaused).toBe(false);
    releaseSave();
    await Promise.all([tick, request, approve]);

    expect(state().currentPickIndex).toBe(1);
    expect(state().isPaused).toBe(true);
    expect(state().pausedTimeRemaining).toBeGreaterThan(25000);
  });

  describe("the resume countdown", () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout"] }));
    afterEach(() => vi.useRealTimers());

    async function pauseAndApproveResume() {
      await send(team1, "requestPause", { draftId: db.id });
      await send(team2, "approvePause", { draftId: db.id });
      expect(state().isPaused).toBe(true);
      await send(team1, "requestPause", { draftId: db.id }); // resume request
      await send(team2, "approveResume", { draftId: db.id });
      expect(state().isCountingDown).toBe(true);
    }

    it("resumes the paused pick after the countdown", async () => {
      await join(team1);
      await bothReady();
      await pauseAndApproveResume();
      vi.advanceTimersByTime(3000);
      await flush(10);
      expect(state().isCountingDown).toBe(false);
      expect(state().isPaused).toBe(false);
      expect(state().timerStartedAt).not.toBeNull();
    });

    it("a countdown for a freed state does not resume its replacement early", async () => {
      await join(team1);
      await bothReady();
      await pauseAndApproveResume(); // countdown A, on this state

      restart(); // freed and rebuilt within the countdown
      await join(team1);
      await bothReady();
      vi.advanceTimersByTime(1000);
      await pauseAndApproveResume(); // countdown B, 1 s later

      vi.advanceTimersByTime(2000); // A fires, B has 1 s left
      await flush(10);
      expect(state().isCountingDown).toBe(true);
      expect(state().isPaused).toBe(true);

      vi.advanceTimersByTime(1000); // B fires
      await flush(10);
      expect(state().isCountingDown).toBe(false);
      expect(state().isPaused).toBe(false);
    });

    // Round 3 re-check, High 1: a failed countdown read stranded the draft
    // paused and counting down, with nothing left to finish the countdown.
    it("a failed countdown read clears the countdown so the captains can resume again", async () => {
      await join(team1);
      await bothReady();
      await pauseAndApproveResume();
      vi.spyOn(console, "error").mockImplementation(() => {});
      failReadAfter(0); // the countdown's draft read
      vi.advanceTimersByTime(3000);
      await flush(10);
      expect(state().isPaused).toBe(true); // not resumed
      expect(state().isCountingDown).toBe(false);
      expect(state().countdownStartedAt).toBeNull();
      expect(io.emits.some((e) => e.event === "resumeRejected")).toBe(true);

      // The captains can ask again, and this time it resumes.
      await send(team1, "requestPause", { draftId: db.id }); // resume request
      expect(state().resumeRequestedBy).toBe("blue");
      await send(team2, "approveResume", { draftId: db.id });
      expect(errorsTo(team2)).not.toContain("No resume request is pending");
      expect(state().isCountingDown).toBe(true);
      vi.advanceTimersByTime(3000);
      await flush(10);
      expect(state().isCountingDown).toBe(false);
      expect(state().isPaused).toBe(false);
    });
  });

  it("a throw inside each pause path leaves the queue running", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    series.competitive = false;
    await join(team1);
    await bothReady();

    // Scrim pause: the task's draft read fails.
    failReadAfter(0);
    await send(team1, "requestPause", { draftId: db.id });
    expect(errorsTo(team1)).toContain("Failed to request pause");
    expect(state().isPaused).toBe(false);
    expect(await pick(team1, "Ahri", 0)).toEqual({ success: true });

    // Competitive approvals.
    series.competitive = true;
    await send(team1, "requestPause", { draftId: db.id });
    failReadAfter(0);
    await send(team2, "approvePause", { draftId: db.id });
    expect(errorsTo(team2)).toContain("Failed to approve pause");
    expect(state().isPaused).toBe(false);
    expect(await pick(team1, "Lux", 0)).toEqual({ success: true });

    await send(team2, "approvePause", { draftId: db.id });
    expect(state().isPaused).toBe(true);
    await send(team1, "requestPause", { draftId: db.id }); // resume request
    failReadAfter(0);
    await send(team2, "approveResume", { draftId: db.id });
    expect(errorsTo(team2)).toContain("Failed to approve resume");
    expect(state().isCountingDown).toBe(false);
    await expect(queue.enqueue(db.id, async () => "ran")).resolves.toBe("ran");
  });
});

// Round 3 re-check, High 2: Ready started the timer outside the lock, and
// versusPick worked out side and slot before taking it.
describe("a settings save racing Ready", () => {
  it("cannot put a selection in the wrong slot", async () => {
    await join(team1);
    const releaseSave = hold(saveHolds); // the settings save
    const change = settingsChange(team1, { firstPick: "red" });
    await flush();
    expect(saveCalls).toBe(1);

    const ready1 = send(team1, "captainReady", { draftId: db.id });
    await flush();
    const ready2 = send(team2, "captainReady", { draftId: db.id });
    await flush();
    const ack = vi.fn();
    const blue = send(
      team1,
      "versusPick",
      { draftId: db.id, champion: "Ahri", pickIndex: 0 },
      ack,
    );
    await flush();
    releaseSave();
    await Promise.all([change, ready1, ready2, blue]);

    expect(db.firstPick).toBe("red");
    const started = io.emits.filter((e) => e.event === "draftStarted");
    expect(started).toHaveLength(1);
    // The draft starts with the order that is stored.
    expect(started[0].payload.firstPick).toBe(db.firstPick);
    expect(state().firstPick).toBe("red");
    // Red is on the clock for pick 0: Blue's selection is refused and lands
    // nowhere.
    expect(ack).toHaveBeenCalledWith({ success: false, message: "Not your turn" });
    expect(db.picks.every((p) => p === "")).toBe(true);
  });
});

describe("timers act only through the draft's queue", () => {
  it("an expiry queued behind a manual lock of the same pick does not lock the next one", async () => {
    await join(team1);
    await bothReady();
    timerService.initializeTimerService(io);
    timerService.stopTimerService(); // keep io; tick by hand
    expect(await pick(team1, "Ahri", 0)).toEqual({ success: true });

    const releaseRead = hold(readHolds); // the manual lock's captain lookup
    const lock = send(team1, "lockInPick", { draftId: db.id, pickIndex: 0 });
    await flush();
    state().timerStartedAt = Date.now() - 31000; // pick 0 has also expired
    const tick = timerService.checkTimers(); // queues an expiry for pick 0
    await flush();
    releaseRead();
    await Promise.all([lock, tick]);

    expect(state().currentPickIndex).toBe(1);
    expect(db.lockedPickCount).toBe(1);
    expect(state().timerStartedAt).toBeGreaterThan(Date.now() - 1000);
  });
});
