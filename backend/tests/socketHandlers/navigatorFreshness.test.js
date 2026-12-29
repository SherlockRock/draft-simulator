import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

// PR #45 round 2 (Codex review M r1): one version rule decides whether an
// engine job, a Start Draft or a pool edit may still change shared state.
// These tests drive the handlers against a small in-memory event store, so
// a turn can commit while another handler is suspended on a DB read.
const require = createRequire(import.meta.url);
const NavigatorSession = require("../../models/NavigatorSession");
const NavigatorDraft = require("../../models/NavigatorDraft");
const NavigatorEvent = require("../../models/NavigatorEvent");
const NavigatorSnapshot = require("../../models/NavigatorSnapshot");
const sequelize = require("../../config/database");
const navigatorEngine = require("../../services/navigatorEngine");
const { Engine } = require("@draft-sim/engine-node");
const { TURN_SEQUENCE } = require("../../utils/navigatorTurns");
const { setupNavigatorHandlers } = require("../../socketHandlers/navigatorHandlers");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Lets every pending promise chain run until it blocks on an unsettled one.
async function flush() {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function install() {
  const socket = {
    id: "socket-1",
    user: { id: "user-1" },
    emit: vi.fn(),
    join: vi.fn(),
    handlers: new Map(),
  };
  socket.on = (event, fn) => socket.handlers.set(event, fn);
  const emit = vi.fn();
  const io = { to: vi.fn().mockReturnValue({ emit }), emit };
  setupNavigatorHandlers(io, socket, (s, eventName, handler) => s.on(eventName, handler));
  return { socket, io, handlers: socket.handlers };
}

function roomUpdates(io) {
  return io.emit.mock.calls
    .filter(([event]) => event === "navigatorDraftUpdate")
    .map(([, payload]) => payload);
}

function history(draftId, count) {
  return Array.from({ length: count }, (_, slot) => ({
    id: `seed-${slot}`,
    navigator_draft_id: draftId,
    event_type: TURN_SEQUENCE[slot].type,
    slot,
    side: TURN_SEQUENCE[slot].side,
    champion_id: `Champ${slot}`,
    user_injected: false,
    createdAt: new Date(1_000 + slot),
  }));
}

// Models backed by one draft's in-memory event list. Every read sees the
// events committed so far; NavigatorEvent.create commits immediately.
function fakeStore({ session, draft, seed = [] }) {
  const events = [...seed];
  let n = 0;
  vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
  vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(draft);
  vi.spyOn(NavigatorDraft, "findAll").mockResolvedValue([]);
  vi.spyOn(NavigatorEvent, "findAll").mockImplementation(async () => [...events]);
  vi.spyOn(NavigatorEvent, "count").mockImplementation(async () => events.length);
  vi.spyOn(NavigatorEvent, "create").mockImplementation(async (attrs) => {
    n += 1;
    const row = { id: `ev-${attrs.slot}`, createdAt: new Date(10_000 + n), ...attrs };
    events.push(row);
    return row;
  });
  vi.spyOn(NavigatorSnapshot, "findOne").mockResolvedValue(null);
  vi.spyOn(sequelize, "transaction").mockImplementation(async (cb) =>
    cb({ LOCK: { UPDATE: "UPDATE" } }),
  );
  return events;
}

function makeSession(id, extra = {}) {
  return { id, user_id: "user-1", status: "active", series_length: 3, save: vi.fn(), ...extra };
}

function makeDraft(id, sessionId, extra = {}) {
  return { id, session_id: sessionId, status: "active", game_number: 1, save: vi.fn(), ...extra };
}

function snapshotFor(events, tag = "") {
  return {
    source: "persisted",
    id: `snap-${events.length}${tag}`,
    after_event_id: events.length ? events[events.length - 1].id : null,
    tree: {},
    scenarios: [],
    meta: {},
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Start Draft freshness (review finding 1)", () => {
  it("a Start Draft that read the empty draft before a ban committed broadcasts no stale history and leaves the ban's compute current", async () => {
    const session = makeSession("fr1-s");
    const draft = makeDraft("fr1-d", "fr1-s");
    fakeStore({ session, draft });
    // Start suspends on its snapshot lookup; the ban commits meanwhile.
    const snapshotRead = deferred();
    NavigatorSnapshot.findOne.mockImplementationOnce(() => snapshotRead.promise);
    const banCompute = deferred();
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockImplementation(async (_d, _s, events, version) => {
        await banCompute.promise;
        return { version, snapshot: snapshotFor(events) };
      });

    const { io, handlers } = install();
    const start = handlers.get("navigatorStartDraft")({ sessionId: "fr1-s" });
    await flush();
    const ban = handlers.get("navigatorBan")({
      sessionId: "fr1-s",
      draftId: "fr1-d",
      championId: "Aatrox",
      slot: 0,
    });
    await flush();
    snapshotRead.resolve(null);
    await flush();
    banCompute.resolve();
    await Promise.all([start, ban]);

    // Only the ban computes, for the 1-event state.
    expect(computeSpy).toHaveBeenCalledTimes(1);
    expect(computeSpy.mock.calls[0][2]).toHaveLength(1);

    const updates = roomUpdates(io);
    const banBroadcast = updates.findIndex((p) => p.events && p.events.length === 1);
    expect(banBroadcast).toBeGreaterThanOrEqual(0);
    // Nothing after the ban's broadcast rolls the room back to an empty history.
    expect(updates.slice(banBroadcast).some((p) => p.events && p.events.length === 0)).toBe(false);
    // The ban's result is still current and reaches the room.
    expect(updates.some((p) => p.snapshot && p.snapshot.id === "snap-1")).toBe(true);
  });
});

describe("late engine failure after completion (review finding 3)", () => {
  it("a compute for the previous state that fails or streams after the final pick broadcasts nothing and logs nothing", async () => {
    const session = makeSession("fr3-s");
    const draft = makeDraft("fr3-d", "fr3-s");
    fakeStore({ session, draft, seed: history("fr3-d", 18) });
    const slot18Compute = deferred();
    let onProgress = null;
    vi.spyOn(navigatorEngine, "computeForDraft").mockImplementation(
      async (_d, _s, _e, _version, _io, options) => {
        onProgress = options.onProgress;
        return slot18Compute.promise;
      },
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { io, handlers } = install();
    const slot18 = handlers.get("navigatorPick")({
      sessionId: "fr3-s",
      draftId: "fr3-d",
      championIds: ["Pick18"],
      firstSlot: 18,
    });
    await flush();
    await handlers.get("navigatorPick")({
      sessionId: "fr3-s",
      draftId: "fr3-d",
      championIds: ["Pick19"],
      firstSlot: 19,
    });
    const afterCompletion = roomUpdates(io).length;
    expect(roomUpdates(io)[afterCompletion - 1].draft.status).toBe("completed");

    // The superseded job streams a partial and a heartbeat, then times out.
    onProgress({
      kind: "partial",
      response: { tree: {}, scenarios: [], meta: { depthReached: 1, inProgress: true } },
    });
    onProgress({ kind: "heartbeat", depthInProgress: 2, nodes: 10, elapsedMs: 100 });
    const timeout = new Error("engine timed out");
    timeout.code = "engine.timeout";
    slot18Compute.reject(timeout);
    await slot18;

    expect(roomUpdates(io).length).toBe(afterCompletion);
    expect(io.emit.mock.calls.filter(([e]) => e === "navigatorEngineHeartbeat")).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("concurrent Start Draft (review finding 4)", () => {
  it("two tabs starting the same empty draft at once dispatch one compute", async () => {
    const session = makeSession("fr4a-s");
    const draft = makeDraft("fr4a-d", "fr4a-s");
    fakeStore({ session, draft });
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockImplementation(async (_d, _s, events, version) => ({ version, snapshot: snapshotFor(events) }));

    const tabA = install();
    const tabB = install();
    await Promise.all([
      tabA.handlers.get("navigatorStartDraft")({ sessionId: "fr4a-s" }),
      tabB.handlers.get("navigatorStartDraft")({ sessionId: "fr4a-s" }),
    ]);

    expect(computeSpy).toHaveBeenCalledTimes(1);
  });

  it("a second Start Draft while the slot-0 compute is still running dispatches no second compute", async () => {
    const session = makeSession("fr4b-s");
    const draft = makeDraft("fr4b-d", "fr4b-s");
    fakeStore({ session, draft });
    const running = deferred();
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockImplementation(async (_d, _s, events, version) => {
        await running.promise;
        return { version, snapshot: snapshotFor(events) };
      });

    const tabA = install();
    const tabB = install();
    const first = tabA.handlers.get("navigatorStartDraft")({ sessionId: "fr4b-s" });
    await flush();
    const second = tabB.handlers.get("navigatorStartDraft")({ sessionId: "fr4b-s" });
    await flush();
    running.resolve();
    await Promise.all([first, second]);

    expect(computeSpy).toHaveBeenCalledTimes(1);
    // The one result is still current and reaches the room.
    expect(roomUpdates(tabA.io).some((p) => p.snapshot && p.snapshot.id === "snap-0")).toBe(true);
  });
});

describe("pool edits on an empty started draft (review finding 6)", () => {
  it("recompute slot 0 with the new pools and drop the older slot-0 result", async () => {
    const session = makeSession("fr6-s", { blue_pool: { tag: "old" } });
    const draft = makeDraft("fr6-d", "fr6-s");
    fakeStore({ session, draft });
    const jobs = [];
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockImplementation(async (_d, s, events, version) => {
        const gate = deferred();
        jobs.push({ pool: s.blue_pool.tag, gate });
        await gate.promise;
        return { version, snapshot: snapshotFor(events, `-${s.blue_pool.tag}`) };
      });

    const { io, handlers } = install();
    const start = handlers.get("navigatorStartDraft")({ sessionId: "fr6-s" });
    await flush();
    // The pool edit replaces the session's pool before the compute it starts.
    const edit = handlers.get("navigatorUpdatePools")({
      sessionId: "fr6-s",
      blue_pool: { tag: "new" },
    });
    await flush();

    expect(computeSpy).toHaveBeenCalledTimes(2);
    expect(jobs[1].pool).toBe("new");

    jobs[0].gate.resolve();
    jobs[1].gate.resolve();
    await Promise.all([start, edit]);

    const snapshots = roomUpdates(io)
      .filter((p) => p.snapshot)
      .map((p) => p.snapshot.id);
    expect(snapshots).toEqual(["snap-0-new"]);
  });

  it("do not compute during setup or between games", async () => {
    const setupSession = makeSession("fr6b-s", { status: "setup" });
    fakeStore({ session: setupSession, draft: makeDraft("fr6b-d", "fr6b-s") });
    const computeSpy = vi.spyOn(navigatorEngine, "computeForDraft");
    const { handlers } = install();
    await handlers.get("navigatorUpdatePools")({ sessionId: "fr6b-s", blue_pool: { tag: "x" } });
    expect(computeSpy).not.toHaveBeenCalled();

    const betweenGames = makeSession("fr6c-s");
    fakeStore({
      session: betweenGames,
      draft: makeDraft("fr6c-d", "fr6c-s", { status: "completed" }),
      seed: history("fr6c-d", 20),
    });
    await handlers.get("navigatorUpdatePools")({ sessionId: "fr6c-s", blue_pool: { tag: "x" } });
    expect(computeSpy).not.toHaveBeenCalled();
  });
});

// The real engine service with only the native compute mocked: each call
// waits until the test settles it, and a cancelled token rejects the way the
// engine does.
describe("engine jobs against the real service", () => {
  let pending;
  let snapshotCreate;

  beforeEach(() => {
    pending = [];
    vi.spyOn(Engine.prototype, "compute").mockImplementation(
      (requestJson, token) =>
        new Promise((resolve, reject) => {
          pending.push({ request: JSON.parse(requestJson), token, resolve, reject });
        }),
    );
    let n = 0;
    snapshotCreate = vi.spyOn(NavigatorSnapshot, "create").mockImplementation(async (attrs) => {
      n += 1;
      return { id: `row-${n}`, createdAt: new Date(), updatedAt: new Date(), ...attrs };
    });
  });

  function settle(job) {
    if (job.token.isCancelled()) {
      job.reject(new Error(JSON.stringify({ code: "engine.cancelled", message: "cancelled", path: [] })));
      return;
    }
    job.resolve(
      JSON.stringify({
        protocolVersion: "1.2.0",
        tree: { slot: job.request.draftState.currentSlot },
        scenarios: [],
        meta: { depthReached: 1, cancelled: false, inProgress: false, computeTimeMs: 1 },
      }),
    );
  }

  it("a slot-0 compute still loading exclusions when the first ban lands neither cancels the ban's compute nor persists (review finding 2)", async () => {
    const session = makeSession("fr2-s", { draft_mode: "fearless" });
    const draft = makeDraft("fr2-d", "fr2-s", { game_number: 2 });
    fakeStore({ session, draft });
    const slot0Exclusions = deferred();
    NavigatorDraft.findAll.mockImplementationOnce(() => slot0Exclusions.promise);

    const { io, handlers } = install();
    const start = handlers.get("navigatorStartDraft")({ sessionId: "fr2-s" });
    await flush();
    const ban = handlers.get("navigatorBan")({
      sessionId: "fr2-s",
      draftId: "fr2-d",
      championId: "Aatrox",
      slot: 0,
    });
    await flush();
    expect(pending).toHaveLength(1);
    const banJob = pending[0];
    expect(banJob.request.draftState.currentSlot).toBe(1);

    slot0Exclusions.resolve([]);
    await flush();
    expect(banJob.token.isCancelled()).toBe(false);
    pending.forEach(settle);
    await Promise.all([start, ban]);

    expect(snapshotCreate).toHaveBeenCalledTimes(1);
    expect(snapshotCreate.mock.calls[0][0].after_event_id).toBe("ev-0");
    const results = roomUpdates(io).filter((p) => p.snapshot);
    expect(results.map((p) => p.snapshot.after_event_id)).toEqual(["ev-0"]);
  });

  it("completing the draft cancels the compute still running for the previous state (completion invalidates outstanding work)", async () => {
    const session = makeSession("frc-s", { draft_mode: "standard" });
    const draft = makeDraft("frc-d", "frc-s");
    fakeStore({ session, draft, seed: history("frc-d", 18) });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { io, handlers } = install();
    const slot18 = handlers.get("navigatorPick")({
      sessionId: "frc-s",
      draftId: "frc-d",
      championIds: ["Pick18"],
      firstSlot: 18,
    });
    await flush();
    expect(pending).toHaveLength(1);
    await handlers.get("navigatorPick")({
      sessionId: "frc-s",
      draftId: "frc-d",
      championIds: ["Pick19"],
      firstSlot: 19,
    });

    expect(pending[0].token.isCancelled()).toBe(true);
    pending.forEach(settle);
    await slot18;

    expect(snapshotCreate).not.toHaveBeenCalled();
    expect(roomUpdates(io).some((p) => p.snapshot !== undefined)).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
