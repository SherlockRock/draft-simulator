import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";

const require = createRequire(import.meta.url);
const vsm = require("../../services/versusStateManager");
const Draft = require("../../models/Draft");
const VersusDraft = require("../../models/VersusDraft");
const auth = require("../../middleware/auth");
const { processPickLock } = require("../../socketHandlers/versusHandlers");
const timerService = require("../../services/versusTimerService");

const GRACE = vsm.EMPTY_ROOM_GRACE_MS;

// draftId -> number of sockets in draft:<id>
const occupancy = new Map();
const roomSize = (draftId) => occupancy.get(draftId) ?? 0;

function newDraft() {
  const id = randomUUID();
  vsm.initializeState(id, [], "blue");
  return id;
}

function fakeIo() {
  const rooms = new Map();
  const emit = vi.fn();
  return {
    rooms,
    emit,
    sockets: { adapter: { rooms } },
    to: vi.fn(() => ({ emit })),
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  occupancy.clear();
  for (const id of vsm.getActiveDraftIds()) vsm.removeState(id);
});

afterEach(() => {
  timerService.stopTimerService();
});

describe("sweepIdleStates", () => {
  it("keeps state while anyone is in the room", () => {
    const id = newDraft();
    occupancy.set(id, 1);
    vsm.sweepIdleStates(roomSize, 0);
    vsm.sweepIdleStates(roomSize, 10 * GRACE);
    expect(vsm.getState(id)).not.toBeNull();
  });

  it("frees an idle draft once its room has been empty for the grace period", () => {
    const id = newDraft();
    expect(vsm.sweepIdleStates(roomSize, 0)).toBe(0); // first seen empty
    expect(vsm.sweepIdleStates(roomSize, GRACE - 1)).toBe(0);
    expect(vsm.getState(id)).not.toBeNull();
    expect(vsm.sweepIdleStates(roomSize, GRACE)).toBe(1);
    expect(vsm.getState(id)).toBeNull();
    expect(vsm.getActiveDraftIds()).not.toContain(id);
  });

  it("a reconnect inside the grace period keeps the state and restarts the clock", () => {
    const id = newDraft();
    vsm.getState(id).readyStatus.blue = true;
    vsm.sweepIdleStates(roomSize, 0); // everyone dropped
    occupancy.set(id, 1); // reconnected before the grace ran out
    vsm.sweepIdleStates(roomSize, GRACE - 1000);
    occupancy.set(id, 0); // dropped again
    vsm.sweepIdleStates(roomSize, GRACE);
    vsm.sweepIdleStates(roomSize, GRACE + 1000);
    expect(vsm.getState(id)?.readyStatus.blue).toBe(true);
    vsm.sweepIdleStates(roomSize, 2 * GRACE);
    expect(vsm.getState(id)).toBeNull();
  });

  it.each([
    ["timer running", { timerStartedAt: 1 }],
    [
      "paused mid-draft",
      { timerStartedAt: 1, isPaused: true, pausedTimeRemaining: 12000 },
    ],
    ["resume countdown", { isCountingDown: true, countdownStartedAt: 1 }],
  ])(
    "never frees a started draft (%s) even with an empty room",
    (_label, fields) => {
      const id = newDraft();
      Object.assign(vsm.getState(id), fields);
      vsm.sweepIdleStates(roomSize, 0);
      vsm.sweepIdleStates(roomSize, 1000 * GRACE);
      expect(vsm.getState(id)).toMatchObject(fields);
    },
  );

  it("frees a completed draft once its room empties", () => {
    const id = newDraft();
    Object.assign(vsm.getState(id), {
      currentPickIndex: 20,
      timerStartedAt: null,
    });
    occupancy.set(id, 2);
    vsm.sweepIdleStates(roomSize, 0);
    occupancy.set(id, 0);
    vsm.sweepIdleStates(roomSize, 1);
    vsm.sweepIdleStates(roomSize, 1 + GRACE);
    expect(vsm.getState(id)).toBeNull();
  });

  it("keeps a pending pick-change request past the longest edit window", () => {
    const id = newDraft();
    vsm
      .getState(id)
      .pickChangeRequests.push({ requestId: "r1", status: "pending" });
    vsm.sweepIdleStates(roomSize, 0);
    vsm.sweepIdleStates(roomSize, 90 * 60 * 1000);
    expect(vsm.getState(id)).not.toBeNull();
    vsm.sweepIdleStates(roomSize, vsm.PENDING_REQUEST_GRACE_MS);
    expect(vsm.getState(id)).toBeNull();
  });

  it("a rejoin after the state was freed starts from the saved picks", () => {
    const id = newDraft();
    vsm.sweepIdleStates(roomSize, 0);
    vsm.sweepIdleStates(roomSize, GRACE);
    const picks = Array(20).fill("");
    picks[0] = "Ahri";
    picks[5] = "Zed";
    const state = vsm.initializeState(id, picks, "blue");
    expect(state.currentPickIndex).toBeGreaterThan(0);
    expect(state.timerStartedAt).toBeNull();
  });
});

describe("timer service", () => {
  it("sweeps idle drafts with empty draft rooms every 30 ticks", async () => {
    const io = fakeIo();
    timerService.initializeTimerService(io);
    timerService.stopTimerService();
    vi.useFakeTimers();
    try {
      const idle = newDraft();
      const occupied = newDraft();
      io.rooms.set(`draft:${occupied}`, new Set(["s1"]));

      vi.setSystemTime(0);
      for (let i = 0; i < 30; i++) await timerService.checkTimers();
      vi.setSystemTime(GRACE);
      for (let i = 0; i < 30; i++) await timerService.checkTimers();

      expect(vsm.getState(idle)).toBeNull();
      expect(vsm.getState(occupied)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("processPickLock", () => {
  it("frees state for a deleted draft so the timer stops polling it", async () => {
    const id = newDraft();
    vsm.getState(id).timerStartedAt = Date.now() - 31000;
    const findByPk = vi.spyOn(Draft, "findByPk").mockResolvedValue(null);

    await processPickLock(fakeIo(), id, "blue", 0);

    expect(vsm.getState(id)).toBeNull();
    expect(findByPk).toHaveBeenCalledTimes(1);
  });

  it("stops the timer of a draft already completed in the database", async () => {
    const io = fakeIo();
    timerService.initializeTimerService(io);
    timerService.stopTimerService();
    const id = newDraft();
    vsm.getState(id).timerStartedAt = Date.now() - 31000;
    io.rooms.set(`draft:${id}`, new Set(["s1"]));
    const findByPk = vi
      .spyOn(Draft, "findByPk")
      .mockResolvedValue({ id, completed: true, picks: [] });

    await timerService.checkTimers();
    await timerService.checkTimers();
    await timerService.checkTimers();

    expect(findByPk).toHaveBeenCalledTimes(1);
    expect(vsm.getState(id)?.timerStartedAt).toBeNull();
  });
});

describe("DELETE /api/versus-drafts/:id", () => {
  it("frees the state of every game in the deleted series", async () => {
    vi.spyOn(auth, "authenticate").mockImplementation((req, _res, next) => {
      req.user = { id: "owner" };
      next();
    });
    const routePath = require.resolve("../../routes/versus");
    delete require.cache[routePath];
    const app = express();
    app.use(express.json());
    app.use("/api/versus-drafts", require("../../routes/versus"));

    const game1 = newDraft();
    const game2 = newDraft();
    const other = newDraft();
    const destroy = vi.fn(async () => {});
    vi.spyOn(VersusDraft, "findByPk").mockResolvedValue({
      id: "series-1",
      owner_id: "owner",
      destroy,
    });
    vi.spyOn(Draft, "findAll").mockResolvedValue([
      { id: game1 },
      { id: game2 },
    ]);

    const res = await request(app).delete("/api/versus-drafts/series-1");

    expect(res.status).toBe(200);
    expect(destroy).toHaveBeenCalled();
    expect(vsm.getState(game1)).toBeNull();
    expect(vsm.getState(game2)).toBeNull();
    expect(vsm.getState(other)).not.toBeNull();
  });
});
