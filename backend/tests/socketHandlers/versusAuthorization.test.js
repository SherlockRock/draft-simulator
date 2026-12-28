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
    emit: vi.fn(),
    on: (event, fn) => handlers.set(event, fn),
  };
}

const wrapSocketHandler = (socket, event, handler) => socket.on(event, handler);

let io, sessions, draft, otherDraft, series;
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
  vi.spyOn(Draft, "findByPk").mockImplementation(async (id) =>
    id === draft.id ? draft : id === otherDraft.id ? otherDraft : null,
  );
  vi.spyOn(VersusDraft, "findByPk").mockImplementation(async (id) =>
    id === SERIES ? series : null,
  );
  vsm.initializeState(draft.id, draft.picks, "blue");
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
