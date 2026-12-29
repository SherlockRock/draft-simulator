import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

// Drives the real versus handlers with the real session and state managers;
// only the Draft / VersusDraft models are faked.
const require = createRequire(import.meta.url);
const vsm = require("../../services/versusStateManager");
const VersusSessionManager = require("../../services/versusSessionManager");
const Draft = require("../../models/Draft");
const VersusDraft = require("../../models/VersusDraft");
const VersusParticipant = require("../../models/VersusParticipant");
const { getEffectivePickOrder } = require("../../utils/versusPickOrder");
const { setupVersusHandlers } = require("../../socketHandlers/versusHandlers");
const timerService = require("../../services/versusTimerService");

const SERIES = "series-1";

function fakeIo() {
  const rooms = new Map();
  const emits = [];
  return {
    emits,
    sockets: { adapter: { rooms } },
    to: vi.fn((room) => ({
      emit: (event, payload) => emits.push({ room, event, payload }),
    })),
  };
}

function fakeSocket(id, user) {
  const handlers = new Map();
  return {
    id,
    user,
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

const wrapSocketHandler = (socket, event, handler) => socket.on(event, handler);

let io, sessions, draft, otherDraft, series, holds;

// Holds the next findByPk of `model` ("draft" or "series") until released,
// to let another handler run in the gap a real DB round trip leaves.
function holdNext(model) {
  let release;
  const promise = new Promise((r) => (release = r));
  holds[model].push({ promise });
  return release;
}
const flush = () => new Promise((r) => setImmediate(r));
let team1, team2, spectator, stranger;

function connect(socket, role) {
  if (role) sessions.addParticipant(SERIES, socket, `v-${socket.id}`, role);
  setupVersusHandlers(io, socket, sessions, wrapSocketHandler);
  return socket;
}

const send = (socket, event, payload, ack) =>
  socket.handlers.get(event)(payload, ack);
const errors = (socket) =>
  socket.emit.mock.calls
    .filter(([e]) => e === "error" || e === "versusError")
    .map(([, p]) => p.message ?? p.error);
const broadcasts = (event) => io.emits.filter((e) => e.event === event);

function draftRow(overrides = {}) {
  return {
    id: randomUUID(),
    versus_draft_id: SERIES,
    blueSideTeam: 1,
    firstPick: "blue",
    picks: Array(20).fill(""),
    seriesIndex: 0,
    completed: false,
    completedAt: null,
    save: vi.fn().mockResolvedValue(),
    update: vi.fn().mockResolvedValue(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  for (const id of vsm.getActiveDraftIds()) vsm.removeState(id);
  io = fakeIo();
  sessions = new VersusSessionManager();
  draft = draftRow();
  otherDraft = draftRow({ versus_draft_id: "someone-elses-series" });
  series = {
    id: SERIES,
    owner_id: "owner",
    competitive: true,
    type: "standard",
    disabledChampions: [],
    Drafts: [draft],
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(),
    toJSON: () => ({ id: SERIES }),
  };
  holds = { draft: [], series: [] };
  vi.spyOn(Draft, "findByPk").mockImplementation(async (id) => {
    await holds.draft.shift()?.promise;
    return id === draft.id ? draft : id === otherDraft.id ? otherDraft : null;
  });
  vi.spyOn(VersusDraft, "findByPk").mockImplementation(async (id) => {
    await holds.series.shift()?.promise;
    return id === SERIES ? series : null;
  });
  vsm.initializeState(draft.id, draft);
  team1 = connect(fakeSocket("s-team1"), "team1_captain");
  team2 = connect(fakeSocket("s-team2"), "team2_captain");
  spectator = connect(fakeSocket("s-spec"), "spectator");
  stranger = connect(fakeSocket("s-stranger"), null);
});

afterEach(() => timerService.stopTimerService());

const state = () => vsm.getState(draft.id);
const start = () => {
  state().readyStatus = { blue: true, red: true };
  state().timerStartedAt = Date.now();
  state().currentPickIndex = 0;
};

describe("captain actions use the server's role, not the payload's", () => {
  it("ignores a spectator claiming to be a captain", async () => {
    await send(spectator, "captainReady", {
      draftId: draft.id,
      role: "team1_captain",
    });
    await send(stranger, "captainReady", {
      draftId: draft.id,
      role: "team2_captain",
    });
    expect(state().readyStatus).toEqual({ blue: false, red: false });
    expect(errors(spectator)).toEqual([
      "Only a captain of this series can do that",
    ]);
  });

  it("readies the caller's own side whatever role the payload names", async () => {
    // team1 is blue (blueSideTeam 1); the payload lies.
    await send(team1, "captainReady", {
      draftId: draft.id,
      role: "team2_captain",
    });
    expect(state().readyStatus).toEqual({ blue: true, red: false });
  });

  it("refuses a spectator's pick and a captain's pick out of turn", async () => {
    start();
    const ack = vi.fn();
    await send(
      spectator,
      "versusPick",
      { draftId: draft.id, champion: "Ahri", role: "team1_captain" },
      ack,
    );
    expect(ack).toHaveBeenLastCalledWith({
      success: false,
      message: "Only a captain of this series can do that",
    });
    await send(
      team2,
      "versusPick",
      { draftId: draft.id, champion: "Ahri", role: "team1_captain" },
      ack,
    );
    expect(ack).toHaveBeenLastCalledWith({
      success: false,
      message: "Not your turn",
    });
    expect(draft.save).not.toHaveBeenCalled();
    await send(
      team1,
      "versusPick",
      { draftId: draft.id, champion: "Ahri" },
      ack,
    );
    expect(ack).toHaveBeenLastCalledWith({ success: true });
  });

  it("refuses pause requests and pick changes from non-captains", async () => {
    start();
    await send(spectator, "requestPause", {
      draftId: draft.id,
      role: "team1_captain",
    });
    await send(stranger, "requestPickChange", {
      draftId: draft.id,
      pickIndex: 0,
      newChampion: "Ahri",
      role: "team1_captain",
    });
    expect(state().pauseRequestedBy).toBeNull();
    expect(state().pickChangeRequests).toEqual([]);
  });
});

describe("lockInPick", () => {
  it("does nothing before the draft starts", async () => {
    await send(team1, "lockInPick", { draftId: draft.id });
    expect(state().currentPickIndex).toBe(0);
    expect(errors(team1)).toEqual(["The draft has not started"]);
  });

  it("cannot advance the opponent's turn", async () => {
    start(); // pick 0 is blue = team1
    await send(team2, "lockInPick", {
      draftId: draft.id,
      role: "team1_captain",
    });
    expect(state().currentPickIndex).toBe(0);
    expect(errors(team2)).toEqual(["Not your turn"]);
  });

  it("cannot advance while paused", async () => {
    start();
    state().isPaused = true;
    await send(team1, "lockInPick", {
      draftId: draft.id,
      role: "team1_captain",
    });
    expect(state().currentPickIndex).toBe(0);
  });

  it("advances once on a double click", async () => {
    start();
    await Promise.all([
      send(team1, "lockInPick", { draftId: draft.id }),
      send(team1, "lockInPick", { draftId: draft.id }),
    ]);
    expect(state().currentPickIndex).toBe(1);
  });
});

describe("pause and resume approvals need a pending request", () => {
  it("approvePause with nothing pending does not pause", async () => {
    start();
    await send(team2, "approvePause", { draftId: draft.id });
    expect(state().isPaused).toBe(false);
    expect(errors(team2)).toEqual(["No pause request is pending"]);
  });

  it("approvePause works for the other side's request only", async () => {
    start();
    await send(team1, "requestPause", { draftId: draft.id });
    expect(state().pauseRequestedBy).toBe("blue");
    await send(team1, "approvePause", { draftId: draft.id });
    expect(state().isPaused).toBe(false);
    await send(team2, "approvePause", { draftId: draft.id });
    expect(state().isPaused).toBe(true);
  });

  it("approveResume with nothing pending starts no countdown", async () => {
    start();
    state().isPaused = true;
    // The client sends its role; main trusted it and ran the countdown.
    await send(team1, "approveResume", {
      draftId: draft.id,
      role: "team1_captain",
    });
    expect(state().isCountingDown).toBe(false);
    expect(broadcasts("resumeCountdownStarted")).toEqual([]);
    await send(team1, "rejectResume", {
      draftId: draft.id,
      role: "team1_captain",
    });
    expect(broadcasts("resumeRejected")).toEqual([]);
  });
});

describe("series membership", () => {
  it("versusSetGameSettings refuses a draft from another series", async () => {
    await send(team1, "versusSetGameSettings", {
      versusDraftId: SERIES,
      draftId: otherDraft.id,
      firstPick: "red",
    });
    expect(otherDraft.save).not.toHaveBeenCalled();
    expect(errors(team1)).toEqual(["Draft not found"]);
  });

  it("versusReportWinner refuses a draft from another series", async () => {
    otherDraft.completed = true;
    otherDraft.completedAt = new Date();
    const ack = vi.fn();
    await send(
      team1,
      "versusReportWinner",
      { versusDraftId: SERIES, draftId: otherDraft.id, winner: "blue" },
      ack,
    );
    expect(otherDraft.update).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledWith({ error: "Draft not found" });
  });
});

describe("sendVersusMessage", () => {
  it("takes name and role from the server and drops non-members", async () => {
    const named = connect(
      fakeSocket("s-named", { id: "u1", display_name: "Real Name" }),
      "spectator",
    );
    await send(named, "sendVersusMessage", {
      versusDraftId: SERIES,
      message: " hi ",
      role: "team1_captain",
      username: "The Owner",
    });
    await send(stranger, "sendVersusMessage", {
      versusDraftId: SERIES,
      message: "spam",
    });
    const sent = broadcasts("newVersusMessage").map((e) => e.payload);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      username: "Real Name",
      role: "spectator",
      message: "hi",
    });
  });

  it("caps a message at the input's 500 characters", async () => {
    await send(team1, "sendVersusMessage", {
      versusDraftId: SERIES,
      message: "x".repeat(2000),
    });
    expect(broadcasts("newVersusMessage")[0].payload.message).toHaveLength(500);
  });
});

// Guards the new team check in processPickLock: the timer must pass the side
// from the effective order (main passed the base order's, which processPickLock
// ignored).
describe("timer auto-lock", () => {
  it("locks for the side actually on the clock when red picks first", async () => {
    state().firstPick = "red";
    state().readyStatus = { blue: true, red: true };
    state().currentPickIndex = 0;
    state().timerStartedAt = Date.now() - 31000;
    timerService.initializeTimerService(io);
    timerService.stopTimerService();
    await timerService.checkTimers();
    expect(state().currentPickIndex).toBe(1);
  });
});

describe("races across an await", () => {
  // Two consecutive picks for red (team2, since team1 is on blue).
  const order = getEffectivePickOrder("blue");
  const redPair = order.findIndex(
    (p, i) => p.team === "red" && order[i + 1]?.team === "red",
  );

  it("a second click whose lookup lags locks nothing on red's next pick", async () => {
    start();
    state().currentPickIndex = redPair;
    const release = holdNext("draft");
    const first = send(team2, "lockInPick", { draftId: draft.id });
    await flush();
    // The second click arrives while the first's lookup lags, and queues.
    const second = send(team2, "lockInPick", { draftId: draft.id });
    await flush();
    release();
    await Promise.all([first, second]);
    expect(state().currentPickIndex).toBe(redPair + 1);
  });

  it("refuses a lock for a pick index the client no longer sees", async () => {
    start();
    state().currentPickIndex = redPair + 1;
    await send(team2, "lockInPick", { draftId: draft.id, pickIndex: redPair });
    expect(state().currentPickIndex).toBe(redPair + 1);
  });

  it("a pause that lands during a lock applies after it, to the next pick", async () => {
    start();
    state().pauseRequestedBy = "red";
    holds.draft.push({ promise: Promise.resolve() }); // loadCaptain's lookup
    const release = holdNext("draft"); // the lock's draft read
    const lock = send(team1, "lockInPick", { draftId: draft.id });
    await flush();
    const pause = send(team1, "approvePause", { draftId: draft.id });
    await flush();
    expect(state().isPaused).toBe(false); // queued behind the lock
    release();
    await Promise.all([lock, pause]);
    expect(state().currentPickIndex).toBe(1);
    expect(state().isPaused).toBe(true);
    // Timed against pick 1's fresh timer, not pick 0's.
    expect(state().pausedTimeRemaining).toBeGreaterThan(25000);
  });

  it("a pick that arrives during a lock does not land on the next pick", async () => {
    start();
    const release = holdNext("draft"); // the lock's captain lookup
    const lock = send(team1, "lockInPick", { draftId: draft.id });
    await flush();
    const ack = vi.fn();
    const pick = send(
      team1,
      "versusPick",
      { draftId: draft.id, champion: "Ahri" },
      ack,
    );
    await flush();
    release();
    await Promise.all([lock, pick]);
    expect(state().currentPickIndex).toBe(1);
    expect(ack).toHaveBeenCalledWith({
      success: false,
      message: "Pick already locked",
    });
    expect(draft.save).toHaveBeenCalledTimes(1); // the lock's only
    expect(draft.picks.every((p) => p === "")).toBe(true);
  });

  it("a pick whose series lookup is slow lands before a lock that arrives meanwhile", async () => {
    start();
    const release = holdNext("series");
    const ack = vi.fn();
    const pick = send(
      team1,
      "versusPick",
      { draftId: draft.id, champion: "Ahri" },
      ack,
    );
    await flush();
    const lock = send(team1, "lockInPick", { draftId: draft.id, pickIndex: 0 });
    await flush();
    expect(state().currentPickIndex).toBe(0); // the lock waits
    release();
    await Promise.all([pick, lock]);
    expect(ack).toHaveBeenCalledWith({ success: true });
    expect(state().currentPickIndex).toBe(1);
    // What was announced as locked is what was selected.
    const locked = broadcasts("draftUpdate").find(
      (e) => e.payload.currentPickIndex === 1,
    );
    expect(locked.payload.picks[0]).toBe("Ahri");
  });
});

describe("ready state once the draft is running", () => {
  it("a repeat ready does not restart the draft", async () => {
    start();
    state().currentPickIndex = 5;
    const startedAt = state().timerStartedAt;
    await send(team1, "captainReady", { draftId: draft.id });
    expect(state().currentPickIndex).toBe(5);
    expect(state().timerStartedAt).toBe(startedAt);
    expect(broadcasts("draftStarted")).toHaveLength(0);
  });

  it("an unready whose lookup lags applies before a later ready, so the draft does not start", async () => {
    state().readyStatus.blue = true;
    const release = holdNext("draft");
    const unready = send(team1, "captainUnready", { draftId: draft.id });
    await flush();
    const ready = send(team2, "captainReady", { draftId: draft.id });
    await flush();
    release();
    await Promise.all([unready, ready]);
    expect(state().readyStatus).toEqual({ blue: false, red: true });
    expect(state().timerStartedAt).toBeNull();
    expect(broadcasts("draftStarted")).toHaveLength(0);
  });

  it("cannot unready during the first pick", async () => {
    start();
    await send(team1, "captainUnready", { draftId: draft.id });
    expect(state().readyStatus.blue).toBe(true);
    expect(errors(team1)).toContain("Cannot unready after draft has started");
  });
});

describe("respondPickChange", () => {
  it("cannot replay a request that was already resolved", async () => {
    state().pickChangeRequests = [
      {
        requestId: "r1",
        team: "blue",
        pickIndex: 0,
        newChampion: "Ahri",
        status: "rejected",
      },
    ];
    await send(team2, "respondPickChange", {
      draftId: draft.id,
      requestId: "r1",
      approved: true,
    });
    expect(errors(team2)).toContain("Request not found");
    expect(draft.save).not.toHaveBeenCalled();
  });

  it("a reject during an approve's save finds nothing pending", async () => {
    state().pickChangeRequests = [
      {
        requestId: "r1",
        team: "blue",
        pickIndex: 0,
        newChampion: "Ahri",
        status: "pending",
      },
    ];
    let finishSave;
    draft.save.mockImplementationOnce(
      () => new Promise((r) => (finishSave = r)),
    );
    const approve = send(team2, "respondPickChange", {
      draftId: draft.id,
      requestId: "r1",
      approved: true,
    });
    await flush();
    const reject = send(team2, "respondPickChange", {
      draftId: draft.id,
      requestId: "r1",
      approved: false,
    });
    await flush();
    finishSave();
    await Promise.all([approve, reject]);
    expect(errors(team2)).toContain("Request not found");
    expect(broadcasts("pickChangeRejected")).toHaveLength(0);
    expect(broadcasts("pickChangeApproved")).toHaveLength(1);
  });

  it("loads the series' games in order for the newer-game lock", async () => {
    await send(team2, "respondPickChange", {
      draftId: draft.id,
      requestId: "none",
      approved: true,
    });
    expect(VersusDraft.findByPk).toHaveBeenCalledWith(
      SERIES,
      expect.objectContaining({
        include: expect.any(Array),
        order: [[expect.anything(), "seriesIndex", "ASC"]],
      }),
    );
  });
});

describe("reclaim when the old socket has not dropped yet", () => {
  const reclaim = (socket, reclaimToken) =>
    send(socket, "versusRequestSync", {
      versusDraftId: SERIES,
      storedRole: { reclaimToken },
    });

  it("the reconnected socket takes the seat with the current token", async () => {
    const seat = sessions.getParticipantBySocket(SERIES, team1.id);
    const row = {
      id: seat.participantId,
      role: "team1_captain",
      update: vi.fn(),
    };
    vi.spyOn(VersusParticipant, "findOne").mockResolvedValue(row);
    const fresh = connect(fakeSocket("s-team1-new"), null);

    await reclaim(fresh, seat.reclaimToken);

    expect(sessions.getParticipantBySocket(SERIES, fresh.id)?.role).toBe(
      "team1_captain",
    );
    expect(sessions.getParticipantBySocket(SERIES, team1.id)).toBeFalsy();
    await send(fresh, "captainReady", { draftId: draft.id });
    expect(state().readyStatus.blue).toBe(true);
    await send(team1, "captainUnready", { draftId: draft.id });
    expect(state().readyStatus.blue).toBe(true);
  });

  it("a token for a different participant does not unseat the captain", async () => {
    const row = { id: "someone-else", role: "team1_captain", update: vi.fn() };
    vi.spyOn(VersusParticipant, "findOne").mockResolvedValue(row);
    const fresh = connect(fakeSocket("s-intruder"), null);
    const seat = sessions.getParticipantBySocket(SERIES, team1.id);

    await reclaim(fresh, seat.reclaimToken);

    expect(sessions.getParticipantBySocket(SERIES, team1.id)?.role).toBe(
      "team1_captain",
    );
    expect(sessions.getParticipantBySocket(SERIES, fresh.id)).toBeFalsy();
  });

  it("a second tab racing with the same old token cannot take the seat back", async () => {
    const seat = sessions.getParticipantBySocket(SERIES, team1.id);
    const oldToken = seat.reclaimToken;
    const row = {
      id: seat.participantId,
      role: "team1_captain",
      update: vi.fn(),
    };
    // Both tabs' token lookups match: the DB has not rotated yet.
    vi.spyOn(VersusParticipant, "findOne").mockResolvedValue(row);
    const tabA = connect(fakeSocket("s-tab-a"), null);
    const tabB = connect(fakeSocket("s-tab-b"), null);

    await reclaim(tabA, oldToken);
    await reclaim(tabB, oldToken);

    expect(sessions.getParticipantBySocket(SERIES, tabA.id)?.role).toBe(
      "team1_captain",
    );
    expect(sessions.getParticipantBySocket(SERIES, tabB.id)).toBeFalsy();
  });
});
