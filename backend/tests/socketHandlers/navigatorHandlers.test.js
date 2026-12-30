import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

// Load CJS modules via Node's resolver so we can spy on the models + service
// the handler module captured at require-time. The handlers consume the
// NavigatorSession / NavigatorDraft / NavigatorEvent models directly and the
// navigatorEngine module via star import, so we patch their exports in place.
const require = createRequire(import.meta.url);
const NavigatorSession = require("../../models/NavigatorSession");
const NavigatorDraft = require("../../models/NavigatorDraft");
const NavigatorEvent = require("../../models/NavigatorEvent");
const NavigatorSnapshot = require("../../models/NavigatorSnapshot");
const navigatorEngine = require("../../services/navigatorEngine");
const sequelize = require("../../config/database");
const { TURN_SEQUENCE } = require("../../utils/navigatorTurns");
const { setupNavigatorHandlers, loadAuthorizedContext } = require("../../socketHandlers/navigatorHandlers");

function buildFakeSocket(overrides = {}) {
  const handlers = new Map();
  const socket = {
    id: overrides.id || "socket-1",
    user: { id: overrides.userId || "user-1" },
    emit: vi.fn(),
    join: vi.fn(),
    on: vi.fn((event, fn) => {
      handlers.set(event, fn);
    }),
  };
  return { socket, handlers };
}

function buildIo() {
  const emit = vi.fn();
  const to = vi.fn().mockReturnValue({ emit });
  return { to, emit };
}

function wrapSocketHandler(socket, eventName, handler) {
  socket.on(eventName, handler);
}

function installHandlers({ socket }) {
  const io = buildIo();
  setupNavigatorHandlers(io, socket, wrapSocketHandler);
  return { io };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("toClientSnapshot", () => {
  const { toClientSnapshot } = require("../../socketHandlers/navigatorHandlers");

  it("returns null for null input", () => {
    expect(toClientSnapshot(null)).toBeNull();
  });

  it("passes through an already-wire-shaped snapshot (has source field)", () => {
    const wire = {
      source: "persisted",
      id: null,
      navigator_draft_id: "nd-1",
      after_event_id: "ev-1",
      tree: { championIds: [] },
      scenarios: [],
      meta: null,
      createdAt: null,
      updatedAt: null,
    };
    expect(toClientSnapshot(wire)).toBe(wire);
  });

  it("converts a Sequelize DB row to wire shape with source='persisted'", () => {
    const row = {
      id: "snap-1",
      navigator_draft_id: "nd-1",
      after_event_id: "ev-1",
      pruned_tree: { championIds: ["X"] },
      scenarios: [{ name: "Robust" }],
      compute_meta: { nodesEvaluated: 5 },
      createdAt: "2026-05-13T00:00:00Z",
      updatedAt: "2026-05-13T00:00:00Z",
    };
    expect(toClientSnapshot(row)).toEqual({
      source: "persisted",
      id: "snap-1",
      navigator_draft_id: "nd-1",
      after_event_id: "ev-1",
      tree: { championIds: ["X"] },
      scenarios: [{ name: "Robust" }],
      meta: { nodesEvaluated: 5 },
      createdAt: "2026-05-13T00:00:00Z",
      updatedAt: "2026-05-13T00:00:00Z",
    });
  });
});

// Shared model-layer mocks for the pick/ban recompute tests below. The αβ
// one-shot path is asserted via a spy on navigatorEngine.computeForDraft —
// the single chokepoint reached by recomputeAndBroadcast. The production
// handler accesses it via navigatorEngine.* (not destructured) so the spy is
// honoured.
function setupHappyMocks({ sessionId = "sess-1", draftId = "draft-1" } = {}) {
  vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue({
    id: sessionId,
    user_id: "user-1",
  });
  vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue({
    id: draftId,
    session_id: sessionId,
    status: "active",
    save: vi.fn().mockResolvedValue(undefined),
  });
  vi.spyOn(NavigatorEvent, "create").mockResolvedValue({ id: "ev-1" });
  vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue([]);
  vi.spyOn(NavigatorSnapshot, "destroy").mockResolvedValue(0);
  vi.spyOn(NavigatorSnapshot, "findOne").mockResolvedValue(null);
  stubTransaction();
}

// The pick and ban writes run inside sequelize.transaction(cb). With the model
// calls mocked there is nothing to lock, so the stub only hands the callback a
// transaction-shaped object.
function stubTransaction() {
  vi.spyOn(sequelize, "transaction").mockImplementation(async (cb) =>
    cb({ LOCK: { UPDATE: "UPDATE" } }),
  );
}

// Persisted history filling slots 0..count-1 with distinct champions, so a
// submission for slot `count` is the expected next turn.
function historyThrough(count, overrides = {}) {
  return Array.from({ length: count }, (_, slot) => ({
    id: `ev-${slot}`,
    navigator_draft_id: "draft-1",
    event_type: TURN_SEQUENCE[slot].type,
    slot,
    side: TURN_SEQUENCE[slot].side,
    champion_id: overrides[slot] || `Champ${slot}`,
    user_injected: false,
  }));
}

describe("navigatorPick recompute", () => {
  // TURN_SEQUENCE slot 6 = first pick1 (blue, solo).
  it("recomputes via computeForDraft on a solo pick", async () => {
    setupHappyMocks();
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue(historyThrough(6));
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockResolvedValue({ version: 1, snapshot: null });

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista"],
      firstSlot: 6,
    });

    expect(computeSpy).toHaveBeenCalled();
  });

  it("recomputes via computeForDraft on a pair pick", async () => {
    setupHappyMocks();
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue(historyThrough(7));
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockResolvedValue({ version: 1, snapshot: null });

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    // Slots 7+8 are both red pick1 → valid 2-slot pair window.
    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista", "Braum"],
      firstSlot: 7,
    });

    expect(computeSpy).toHaveBeenCalled();
  });
});

describe("navigatorBan recompute", () => {
  // TURN_SEQUENCE slot 0 = blue ban1 (first ban).
  it("recomputes via computeForDraft on a ban", async () => {
    setupHappyMocks();
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockResolvedValue({ version: 1, snapshot: null });

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorBan")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championId: "Aatrox",
      slot: 0,
    });

    expect(computeSpy).toHaveBeenCalled();
  });
});

// Item 1: since engine-core 2c45cbd, a root state that lists the same
// champion twice returns EngineError::InvalidInput. Duplicate picks/bans must
// be rejected at the handler layer, before they are ever persisted.
describe("navigatorPick / navigatorBan reject already-taken champions", () => {
  function getNavigatorErrors(socket) {
    return socket.emit.mock.calls
      .filter(([event]) => event === "navigatorError")
      .map(([, payload]) => payload.error);
  }

  it("navigatorPick: rejects a champion already in a persisted PICK event", async () => {
    setupHappyMocks();
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue(historyThrough(7, { 6: "Ahri" }));
    const createSpy = vi.spyOn(NavigatorEvent, "create");
    const computeSpy = vi.spyOn(navigatorEngine, "computeForDraft");

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Ahri"],
      firstSlot: 7,
    });

    expect(getNavigatorErrors(socket)).toEqual(["Champion Ahri is already picked or banned"]);
    expect(createSpy).not.toHaveBeenCalled();
    expect(computeSpy).not.toHaveBeenCalled();
  });

  it("navigatorPick: rejects a champion already in a persisted BAN event", async () => {
    setupHappyMocks();
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue(historyThrough(6, { 0: "Ahri" }));
    const createSpy = vi.spyOn(NavigatorEvent, "create");
    const computeSpy = vi.spyOn(navigatorEngine, "computeForDraft");

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Ahri"],
      firstSlot: 6,
    });

    expect(getNavigatorErrors(socket)).toEqual(["Champion Ahri is already picked or banned"]);
    expect(createSpy).not.toHaveBeenCalled();
    expect(computeSpy).not.toHaveBeenCalled();
  });

  it("navigatorPick: rejects a pair pick of the same champion twice", async () => {
    setupHappyMocks();
    const createSpy = vi.spyOn(NavigatorEvent, "create");
    const computeSpy = vi.spyOn(navigatorEngine, "computeForDraft");

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    // Slots 7+8 are both red pick1 → valid 2-slot pair window.
    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista", "Kalista"],
      firstSlot: 7,
    });

    expect(getNavigatorErrors(socket)).toEqual(["A pair pick needs two different champions"]);
    expect(createSpy).not.toHaveBeenCalled();
    expect(computeSpy).not.toHaveBeenCalled();
  });

  it("navigatorPick: rejects a pair pick when only the second id is taken, with zero creates", async () => {
    setupHappyMocks();
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue(historyThrough(7, { 2: "Braum" }));
    const createSpy = vi.spyOn(NavigatorEvent, "create");
    const computeSpy = vi.spyOn(navigatorEngine, "computeForDraft");

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista", "Braum"],
      firstSlot: 7,
    });

    expect(getNavigatorErrors(socket)).toEqual(["Champion Braum is already picked or banned"]);
    expect(createSpy).not.toHaveBeenCalled();
    expect(computeSpy).not.toHaveBeenCalled();
  });

  it("navigatorBan: rejects a ban of an already-picked champion", async () => {
    setupHappyMocks();
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue(historyThrough(12, { 6: "Aatrox" }));
    const createSpy = vi.spyOn(NavigatorEvent, "create");
    const computeSpy = vi.spyOn(navigatorEngine, "computeForDraft");

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    // Slot 12 = red ban2, the next turn after 12 filled slots.
    await handlers.get("navigatorBan")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championId: "Aatrox",
      slot: 12,
    });

    expect(getNavigatorErrors(socket)).toEqual(["Champion Aatrox is already picked or banned"]);
    expect(createSpy).not.toHaveBeenCalled();
    expect(computeSpy).not.toHaveBeenCalled();
  });

  it("navigatorPick: a happy-path pick with a non-empty history of OTHER champions still creates and recomputes", async () => {
    setupHappyMocks();
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue(historyThrough(7, { 6: "Ahri", 0: "Zed" }));
    const createSpy = vi.spyOn(NavigatorEvent, "create").mockResolvedValue({ id: "ev-2" });
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockResolvedValue({ version: 1, snapshot: null });

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista"],
      firstSlot: 7,
    });

    expect(getNavigatorErrors(socket)).toEqual([]);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(computeSpy).toHaveBeenCalled();
  });
});

// Item 9 (small fixes 2026-12): the expected-next-turn and completed checks,
// the 1-2 event writes and the completion flip must be one atomic step, so a
// stale replay from a second tab or a concurrent duplicate cannot write.
//
// A deterministic fake of the three tables involved that models the database
// semantics the fix relies on: a `lock` read of the draft row inside a
// transaction waits for any other transaction holding that row; writes made
// inside a transaction become visible to others only when it commits, and are
// discarded if it throws. Every read yields to the event loop so concurrent
// handlers really interleave (as they would across pool connections).
// The real-Postgres version of these cases is
// tests/integration/navigatorTurnLock.pg.test.js.
function installFakeNavigatorDb({ events = [], status = "active" } = {}) {
  const store = {
    draft: { id: "draft-1", session_id: "sess-1", status, game_number: 1 },
    events: events.map((event) => ({ ...event })),
  };
  const lockedBy = { holder: null, waiters: [] };
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  function acquire(tx) {
    if (lockedBy.holder === tx) return Promise.resolve();
    if (!lockedBy.holder) {
      lockedBy.holder = tx;
      return Promise.resolve();
    }
    return new Promise((resolve) => lockedBy.waiters.push({ tx, resolve }));
  }
  function release(tx) {
    if (lockedBy.holder !== tx) return;
    const next = lockedBy.waiters.shift();
    lockedBy.holder = next ? next.tx : null;
    if (next) next.resolve();
  }
  function draftRow(tx) {
    const row = { ...store.draft, ...(tx?.draftChanges || {}) };
    row.save = vi.fn(async (options = {}) => {
      const changes = { status: row.status };
      if (options.transaction) options.transaction.draftChanges = changes;
      else Object.assign(store.draft, changes);
    });
    return row;
  }

  vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue({ id: "sess-1", user_id: "user-1" });
  vi.spyOn(NavigatorDraft, "findOne").mockImplementation(async (options = {}) => {
    await tick();
    if (options.lock && options.transaction) await acquire(options.transaction);
    return draftRow(options.transaction);
  });
  // What a reader sees: committed rows, plus its own transaction's inserts,
  // minus its own transaction's deletes.
  function visibleEvents(tx) {
    const own = tx?.pendingEvents || [];
    const deleted = tx?.pendingDeletes || [];
    return [...store.events, ...own].filter((event) => !deleted.includes(event.id));
  }
  function withDestroy(event) {
    return {
      ...event,
      destroy: vi.fn(async (options = {}) => {
        await tick();
        if (options.transaction) options.transaction.pendingDeletes.push(event.id);
        else store.events = store.events.filter((row) => row.id !== event.id);
      }),
    };
  }
  // Honors `order` ([[column, "ASC"|"DESC"], ...]) the way Postgres would.
  function compareBy(order) {
    return (a, b) => {
      for (const [column, direction] of order || []) {
        const x = a[column] instanceof Date ? a[column].getTime() : a[column];
        const y = b[column] instanceof Date ? b[column].getTime() : b[column];
        if (x === y) continue;
        const cmp = x < y ? -1 : 1;
        return direction === "DESC" ? -cmp : cmp;
      }
      return 0;
    };
  }
  vi.spyOn(NavigatorEvent, "findAll").mockImplementation(async (options = {}) => {
    await tick();
    return visibleEvents(options.transaction).sort((a, b) => a.slot - b.slot);
  });
  vi.spyOn(NavigatorEvent, "findOne").mockImplementation(async (options = {}) => {
    await tick();
    const rows = visibleEvents(options.transaction).sort(compareBy(options.order));
    return rows.length > 0 ? withDestroy(rows[0]) : null;
  });
  const createSpy = vi.spyOn(NavigatorEvent, "create").mockImplementation(async (row, options = {}) => {
    await tick();
    const event = { id: `ev-new-${store.events.length}-${row.champion_id}`, ...row };
    if (options.transaction) options.transaction.pendingEvents.push(event);
    else store.events.push(event);
    return event;
  });
  vi.spyOn(NavigatorSnapshot, "findOne").mockResolvedValue(null);
  vi.spyOn(sequelize, "transaction").mockImplementation(async (cb) => {
    const tx = { LOCK: { UPDATE: "UPDATE" }, pendingEvents: [], pendingDeletes: [], draftChanges: null };
    try {
      const result = await cb(tx);
      store.events.push(...tx.pendingEvents);
      store.events = store.events.filter((event) => !tx.pendingDeletes.includes(event.id));
      if (tx.draftChanges) Object.assign(store.draft, tx.draftChanges);
      return result;
    } finally {
      release(tx);
    }
  });
  vi.spyOn(navigatorEngine, "computeForDraft").mockImplementation(async (_d, _s, _e, version) => ({
    version,
    snapshot: null,
  }));

  return { store, createSpy };
}

describe("navigatorPick / navigatorBan atomic next-turn check (item 9)", () => {
  function getNavigatorErrors(socket) {
    return socket.emit.mock.calls
      .filter(([event]) => event === "navigatorError")
      .map(([, payload]) => payload.error);
  }
  function getResyncs(socket) {
    return socket.emit.mock.calls
      .filter(([event]) => event === "navigatorDraftUpdate")
      .map(([, payload]) => payload);
  }

  it("rejects a stale replay for an already-filled slot, writes nothing, and resyncs the client", async () => {
    // Slots 0-6 are filled; a second tab still on slot 6 submits a different,
    // otherwise legal champion for it.
    const { store, createSpy } = installFakeNavigatorDb({ events: historyThrough(7, { 6: "Ahri" }) });
    const { socket, handlers } = buildFakeSocket();
    const { io } = installHandlers({ socket });

    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista"],
      firstSlot: 6,
    });

    expect(createSpy).not.toHaveBeenCalled();
    expect(store.events).toHaveLength(7);
    expect(store.events[6].champion_id).toBe("Ahri");
    const errors = getNavigatorErrors(socket);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/not the next turn/);
    // The submitting socket alone gets the authoritative state back.
    const resyncs = getResyncs(socket);
    expect(resyncs).toHaveLength(1);
    expect(resyncs[0].events.map((event) => event.slot)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(resyncs[0].draft.id).toBe("draft-1");
    expect(io.to).not.toHaveBeenCalled();
    expect(navigatorEngine.computeForDraft).not.toHaveBeenCalled();
  });

  it("rejects a replayed ban for an already-filled slot and writes nothing", async () => {
    const { store, createSpy } = installFakeNavigatorDb({ events: historyThrough(2) });
    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorBan")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championId: "Zed",
      slot: 0,
    });

    expect(createSpy).not.toHaveBeenCalled();
    expect(store.events).toHaveLength(2);
    expect(getNavigatorErrors(socket)[0]).toMatch(/not the next turn/);
    expect(getResyncs(socket)).toHaveLength(1);
  });

  it("two concurrent submissions for the same next slot produce exactly one write", async () => {
    const { store } = installFakeNavigatorDb({ events: historyThrough(6) });
    const tabA = buildFakeSocket({ id: "socket-a" });
    const tabB = buildFakeSocket({ id: "socket-b" });
    installHandlers({ socket: tabA.socket });
    installHandlers({ socket: tabB.socket });

    await Promise.all([
      tabA.handlers.get("navigatorPick")({
        sessionId: "sess-1",
        draftId: "draft-1",
        championIds: ["Kalista"],
        firstSlot: 6,
      }),
      tabB.handlers.get("navigatorPick")({
        sessionId: "sess-1",
        draftId: "draft-1",
        championIds: ["Braum"],
        firstSlot: 6,
      }),
    ]);

    expect(store.events.filter((event) => event.slot === 6)).toHaveLength(1);
    expect(store.events).toHaveLength(7);
    const errors = [...getNavigatorErrors(tabA.socket), ...getNavigatorErrors(tabB.socket)];
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/not the next turn/);
  });

  it("two concurrent pair picks for the same window write exactly one pair", async () => {
    const { store } = installFakeNavigatorDb({ events: historyThrough(7) });
    const tabA = buildFakeSocket({ id: "socket-a" });
    const tabB = buildFakeSocket({ id: "socket-b" });
    installHandlers({ socket: tabA.socket });
    installHandlers({ socket: tabB.socket });

    await Promise.all([
      tabA.handlers.get("navigatorPick")({
        sessionId: "sess-1",
        draftId: "draft-1",
        championIds: ["Kalista", "Braum"],
        firstSlot: 7,
      }),
      tabB.handlers.get("navigatorPick")({
        sessionId: "sess-1",
        draftId: "draft-1",
        championIds: ["Xayah", "Rakan"],
        firstSlot: 7,
      }),
    ]);

    expect(store.events).toHaveLength(9);
    expect(store.events.slice(7).map((event) => event.slot)).toEqual([7, 8]);
    const pair = store.events.slice(7).map((event) => event.champion_id);
    expect([["Kalista", "Braum"], ["Xayah", "Rakan"]]).toContainEqual(pair);
  });

  it("rejects a submission after the draft is completed and writes nothing", async () => {
    const { store, createSpy } = installFakeNavigatorDb({
      events: historyThrough(20),
      status: "completed",
    });
    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    // Slot 19 is a legal pick slot and the champion is free: only the
    // completed check can stop it.
    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista"],
      firstSlot: 19,
    });

    expect(createSpy).not.toHaveBeenCalled();
    expect(store.events).toHaveLength(20);
    expect(getNavigatorErrors(socket)[0]).toMatch(/already complete/);
    expect(getResyncs(socket)).toHaveLength(1);
  });

  it("the last turn writes its event and marks the draft completed in the same transaction", async () => {
    const { store } = installFakeNavigatorDb({ events: historyThrough(19) });
    const { socket, handlers } = buildFakeSocket();
    const { io } = installHandlers({ socket });

    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista"],
      firstSlot: 19,
    });

    expect(getNavigatorErrors(socket)).toEqual([]);
    expect(store.events).toHaveLength(20);
    expect(store.draft.status).toBe("completed");
    const broadcast = io.emit.mock.calls.find(([name]) => name === "navigatorDraftUpdate");
    expect(broadcast[1].draft.status).toBe("completed");
    expect(broadcast[1].events).toHaveLength(20);
  });
});

describe("navigatorUndo under the draft lock (PR #41 review round 1)", () => {
  function getNavigatorErrors(socket) {
    return socket.emit.mock.calls
      .filter(([event]) => event === "navigatorError")
      .map(([, payload]) => payload.error);
  }
  function getResyncs(socket) {
    return socket.emit.mock.calls
      .filter(([event]) => event === "navigatorDraftUpdate")
      .map(([, payload]) => payload);
  }

  it("removes the highest slot when a pair's two rows share a timestamp", async () => {
    // A pair pick writes slots 7 and 8 in one transaction, so both rows can
    // carry the same createdAt. The ids are chosen so that a timestamp-then-id
    // order would pick slot 7.
    const sameInstant = new Date("2026-12-01T00:00:10.000Z");
    const history = historyThrough(9).map((event, slot) => ({
      ...event,
      createdAt: slot >= 7 ? sameInstant : new Date(Date.UTC(2026, 11, 1, 0, 0, slot)),
    }));
    history[7].id = "ev-zz-slot7";
    history[8].id = "ev-aa-slot8";
    const { store } = installFakeNavigatorDb({ events: history });
    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorUndo")({ sessionId: "sess-1", draftId: "draft-1" });

    expect(getNavigatorErrors(socket)).toEqual([]);
    expect(store.events.map((event) => event.slot).sort((a, b) => a - b)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  it("undo takes the draft lock and deletes inside the transaction", async () => {
    installFakeNavigatorDb({ events: historyThrough(3) });
    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorUndo")({ sessionId: "sess-1", draftId: "draft-1" });

    const lockedRead = NavigatorDraft.findOne.mock.calls.find(([options]) => options?.lock);
    expect(lockedRead).toBeDefined();
    expect(lockedRead[0].where).toEqual({ id: "draft-1", session_id: "sess-1" });
    const lastRead = NavigatorEvent.findOne.mock.calls.at(-1)[0];
    expect(lastRead.transaction).toBeDefined();
    expect(lastRead.order[0]).toEqual(["slot", "DESC"]);
  });

  it("rejects undo on a completed draft, keeps every event and resyncs the client", async () => {
    const { store } = installFakeNavigatorDb({ events: historyThrough(20), status: "completed" });
    const { socket, handlers } = buildFakeSocket();
    const { io } = installHandlers({ socket });

    await handlers.get("navigatorUndo")({ sessionId: "sess-1", draftId: "draft-1" });

    expect(store.events).toHaveLength(20);
    expect(store.draft.status).toBe("completed");
    expect(getNavigatorErrors(socket)[0]).toMatch(/already complete/);
    const resyncs = getResyncs(socket);
    expect(resyncs).toHaveLength(1);
    expect(resyncs[0].resync).toBe(true);
    expect(resyncs[0].events).toHaveLength(20);
    expect(io.to).not.toHaveBeenCalled();
    expect(navigatorEngine.computeForDraft).not.toHaveBeenCalled();
  });

  it("an undo with nothing left to undo resyncs the client", async () => {
    installFakeNavigatorDb({ events: [] });
    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorUndo")({ sessionId: "sess-1", draftId: "draft-1" });

    expect(getNavigatorErrors(socket)[0]).toMatch(/No navigator events to undo/);
    const resyncs = getResyncs(socket);
    expect(resyncs).toHaveLength(1);
    expect(resyncs[0]).toMatchObject({ resync: true, events: [] });
  });

  it("a stale pick's rejection resync is flagged authoritative", async () => {
    installFakeNavigatorDb({ events: historyThrough(7) });
    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });

    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista"],
      firstSlot: 6,
    });

    const resyncs = getResyncs(socket);
    expect(resyncs).toHaveLength(1);
    expect(resyncs[0].resync).toBe(true);
  });
});

describe("rejection resync ordering (item 9, Codex re-check of #41)", () => {
  // The stale submission's resync must describe the history as of its locked
  // read, and must reach the client before any later turn's broadcast. If
  // the resync's snapshot lookup runs after the lock is released, another
  // turn can commit and broadcast in that gap, and the late `resync: true`
  // update then rolls the client back to the older, shorter history.
  it("a delayed resync never lands after a newer turn's broadcast", async () => {
    installFakeNavigatorDb({ events: historyThrough(7) });
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    // What socket A receives, in order: its own emits and room broadcasts.
    const seenByA = [];
    const roomEmit = vi.fn((event, payload) => {
      if (event === "navigatorDraftUpdate") seenByA.push(payload.events.length);
    });
    const io = { to: vi.fn().mockReturnValue({ emit: roomEmit }), emit: vi.fn() };
    const a = buildFakeSocket({ id: "socket-a" });
    a.socket.emit.mockImplementation((event, payload) => {
      if (event === "navigatorDraftUpdate") seenByA.push(payload.events.length);
    });
    const b = buildFakeSocket({ id: "socket-b" });
    setupNavigatorHandlers(io, a.socket, wrapSocketHandler);
    setupNavigatorHandlers(io, b.socket, wrapSocketHandler);

    // Hold the first snapshot lookup (the rejection's) until released.
    let releaseSnapshot;
    const held = new Promise((resolve) => {
      releaseSnapshot = () => resolve(null);
    });
    let lookups = 0;
    NavigatorSnapshot.findOne.mockImplementation(() => (++lookups === 1 ? held : Promise.resolve(null)));

    // A: a stale replay of slot 6. B: the valid pair at slots 7-8.
    const stale = a.handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Kalista"],
      firstSlot: 6,
    });
    while (lookups === 0) await tick();
    const pair = b.handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["Xayah", "Rakan"],
      firstSlot: 7,
    });
    for (let i = 0; i < 20; i++) await tick();
    releaseSnapshot();
    await Promise.all([stale, pair]);

    expect(seenByA).toContain(9);
    // The last history A was given must be the newest one.
    expect(seenByA[seenByA.length - 1]).toBe(9);
  });
});

describe("loadAuthorizedContext", () => {
  let socket;
  let emittedErrors;

  beforeEach(() => {
    emittedErrors = [];
    socket = {
      emit: vi.fn((event, payload) => {
        if (event === "navigatorError") emittedErrors.push(payload.error);
      }),
      user: { id: "user-1" },
    };
  });

  it("emits 'sessionId is required' and returns null when sessionId missing", async () => {
    const ctx = await loadAuthorizedContext(socket, {});
    expect(ctx).toBeNull();
    expect(emittedErrors).toEqual(["sessionId is required"]);
  });

  it("returns null when session not found (findOwnedSession emits the error)", async () => {
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(null);
    const ctx = await loadAuthorizedContext(socket, { sessionId: "s-1" });
    expect(ctx).toBeNull();
    expect(emittedErrors).toEqual(["Navigator session not found"]);
  });

  it("returns { session, draft, events } when called with requireDraftId=false and a current draft exists", async () => {
    const session = { id: "s-1", user_id: "user-1" };
    const draft = { id: "d-1", session_id: "s-1", status: "active", game_number: 1 };
    const events = [{ id: "e-1" }];
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(draft);
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue(events);

    const ctx = await loadAuthorizedContext(socket, { sessionId: "s-1" });
    expect(ctx).toEqual({ session, draft, events });
    expect(emittedErrors).toEqual([]);
  });

  it("returns { session, draft: null, events: [] } when no current draft", async () => {
    const session = { id: "s-1", user_id: "user-1" };
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(null);

    const ctx = await loadAuthorizedContext(socket, { sessionId: "s-1" });
    expect(ctx).toEqual({ session, draft: null, events: [] });
  });

  it("emits 'draftId is required' when requireDraftId=true and draftId missing", async () => {
    const session = { id: "s-1", user_id: "user-1" };
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
    const ctx = await loadAuthorizedContext(socket, { sessionId: "s-1" }, { requireDraftId: true });
    expect(ctx).toBeNull();
    expect(emittedErrors).toEqual(["draftId is required"]);
  });

  it("emits 'Navigator draft not found' when requireDraftId=true and the draft does not belong to the session", async () => {
    const session = { id: "s-1", user_id: "user-1" };
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(null);

    const ctx = await loadAuthorizedContext(
      socket,
      { sessionId: "s-1", draftId: "d-missing" },
      { requireDraftId: true }
    );
    expect(ctx).toBeNull();
    expect(emittedErrors).toEqual(["Navigator draft not found"]);
  });

  it("skips listDraftEvents when fetchEvents=false", async () => {
    const session = { id: "s-1", user_id: "user-1" };
    const draft = { id: "d-1", session_id: "s-1", status: "active", game_number: 1 };
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(draft);
    const eventsSpy = vi.spyOn(NavigatorEvent, "findAll");

    const ctx = await loadAuthorizedContext(
      socket,
      { sessionId: "s-1", draftId: "d-1" },
      { requireDraftId: true, fetchEvents: false }
    );
    expect(ctx).toEqual({ session, draft, events: null });
    expect(eventsSpy).not.toHaveBeenCalled();
  });
});

describe("streaming progress from recomputeAndBroadcast", () => {
  it("broadcasts a partial as a non-persisted snapshot and a heartbeat as navigatorEngineHeartbeat", async () => {
    setupHappyMocks();
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue(historyThrough(6));
    const persistSpy = vi.spyOn(NavigatorSnapshot, "create");
    let capturedOnProgress = null;
    vi.spyOn(navigatorEngine, "computeForDraft").mockImplementation(async (_draft, _session, _events, version, _io, options) => {
      capturedOnProgress = options.onProgress;
      return { version, snapshot: null, cancelled: true };
    });

    const { socket, handlers } = buildFakeSocket();
    const { io } = installHandlers({ socket });
    await handlers.get("navigatorPick")({ sessionId: "sess-1", draftId: "draft-1", championIds: ["Ahri"], firstSlot: 6 });

    expect(typeof capturedOnProgress).toBe("function");
    io.emit.mockClear();

    const response = {
      protocolVersion: "1.2.0",
      tree: { championIds: [], children: [{ championIds: ["Ahri"], children: [] }] },
      scenarios: [],
      meta: { nodesEvaluated: 3, computeTimeMs: 700, pruningRate: 0, depthReached: 1, transpositionsFound: 0, forcedBranchesDropped: 0, cancelled: false, inProgress: true, depthInProgress: 2, budgetHit: false },
    };
    capturedOnProgress({ kind: "partial", response });
    await Promise.resolve();

    const draftUpdates = io.emit.mock.calls.filter(([name]) => name === "navigatorDraftUpdate");
    expect(draftUpdates).toHaveLength(1);
    const [, payload] = draftUpdates[0];
    expect(payload.snapshot.source).toBe("partial");
    expect(payload.snapshot.id).toBeNull();
    expect(payload.snapshot.after_event_id).toBe("ev-5");
    expect(payload.snapshot.meta.inProgress).toBe(true);
    expect(payload.snapshot.tree).toEqual(response.tree);
    expect(persistSpy).not.toHaveBeenCalled();

    capturedOnProgress({ kind: "heartbeat", depthInProgress: 2, nodes: 1840, elapsedMs: 4200 });
    const heartbeats = io.emit.mock.calls.filter(([name]) => name === "navigatorEngineHeartbeat");
    expect(heartbeats).toHaveLength(1);
    expect(heartbeats[0][1]).toEqual({
      draftId: "draft-1",
      afterEventId: "ev-5",
      depthPainted: 1,
      depthInProgress: 2,
      nodes: 1840,
      elapsedMs: 4200,
    });
  });

  it("a heartbeat before any partial reports depthPainted 0", async () => {
    setupHappyMocks();
    let capturedOnProgress = null;
    vi.spyOn(navigatorEngine, "computeForDraft").mockImplementation(async (_d, _s, _e, version, _io, options) => {
      capturedOnProgress = options.onProgress;
      return { version, snapshot: null, cancelled: true };
    });
    const { socket, handlers } = buildFakeSocket();
    const { io } = installHandlers({ socket });
    // First turn of an empty draft (the mocked event list stays empty).
    await handlers.get("navigatorBan")({ sessionId: "sess-1", draftId: "draft-1", championId: "Ahri", slot: 0 });
    io.emit.mockClear();
    capturedOnProgress({ kind: "heartbeat", depthInProgress: 1, nodes: 12, elapsedMs: 260 });
    const [, hb] = io.emit.mock.calls.find(([name]) => name === "navigatorEngineHeartbeat");
    expect(hb.depthPainted).toBe(0);
    expect(hb.afterEventId).toBeNull();
  });
});

// Start Draft reads the draft under a row lock (sequelize.transaction). With
// the models mocked there is nothing to lock, so the stub only hands the
// callback a transaction-shaped object.
function stubStartTransaction() {
  vi.spyOn(require("../../config/database"), "transaction").mockImplementation(async (cb) =>
    cb({ LOCK: { UPDATE: "UPDATE" } }),
  );
}

describe("navigatorStartDraft", () => {
  it("broadcasts the draft update to the session room instead of throwing", async () => {
    const { socket, handlers } = buildFakeSocket();
    const { io } = installHandlers({ socket });

    const session = { id: "s-1", user_id: "user-1", status: "setup", save: vi.fn() };
    const draft = { id: "d-1", session_id: "s-1", status: "active", game_number: 1 };
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(draft);
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue([]);
    vi.spyOn(NavigatorSnapshot, "findOne").mockResolvedValue(null);
    stubStartTransaction();
    // Start Draft computes slot 0 for this empty draft: stub the compute so
    // the test reaches neither PostgreSQL (exclusions) nor the engine.
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockImplementation(async (_d, _s, _e, version) => ({ version, snapshot: null, cancelled: true }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await handlers.get("navigatorStartDraft")({ sessionId: "s-1" });

    // Regression: the handler used a `sessionId` binding that no longer existed
    // after the loadAuthorizedContext refactor, so every start threw a
    // ReferenceError and the client only ever saw "Failed to start navigator
    // draft". Nothing must be emitted on the error channel.
    const errorEmits = socket.emit.mock.calls.filter(([event]) => event === "navigatorError");
    expect(errorEmits).toEqual([]);
    expect(io.to).toHaveBeenCalledWith("navigator:s-1");
    expect(session.status).toBe("active");
    expect(session.save).toHaveBeenCalled();
    // The slot-0 compute runs, but must not reach PostgreSQL or the engine
    // here, and no compute failure is logged.
    expect(computeSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

// Small-fixes item 19 (a): the final turn completes the draft. There is no
// next turn, so the engine has nothing to compute; calling it anyway threw
// "Cannot compute navigator snapshot: draft is complete", logged a stack trace
// and broadcast the explicit `snapshot: null` the client reads as "compute
// failed".
describe("completing the final turn", () => {
  function twentyEvents() {
    // 19 prior events + the final pick at slot 19.
    return Array.from({ length: 20 }, (_, slot) => ({
      id: `ev-${slot}`,
      navigator_draft_id: "draft-1",
      event_type: slot < 6 || (slot >= 12 && slot < 16) ? "ban" : "pick",
      slot,
      side: slot % 2 === 0 ? "blue" : "red",
      champion_id: `Champ${slot}`,
      user_injected: false,
      createdAt: new Date(1_000 + slot),
    }));
  }

  it("calls no compute, logs no error and broadcasts no 'compute failed' null snapshot", async () => {
    setupHappyMocks();
    const all = twentyEvents();
    vi.spyOn(NavigatorEvent, "findAll")
      .mockResolvedValueOnce(all.slice(0, 19))
      .mockResolvedValue(all);
    // Real computeForDraft is NOT mocked out: on unmodified code it reaches
    // buildEngineRequest and throws. Stub only its DB read.
    const computeSpy = vi.spyOn(navigatorEngine, "computeForDraft");
    vi.spyOn(NavigatorDraft, "findAll").mockResolvedValue([]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { socket, handlers } = buildFakeSocket();
    const { io } = installHandlers({ socket });

    await handlers.get("navigatorPick")({
      sessionId: "sess-1",
      draftId: "draft-1",
      championIds: ["FinalPick"],
      firstSlot: 19,
    });

    expect(computeSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(socket.emit.mock.calls.filter(([e]) => e === "navigatorError")).toEqual([]);

    const updates = io.emit.mock.calls.filter(([e]) => e === "navigatorDraftUpdate");
    // The final state still reaches the room: the completed draft and all 20 events.
    expect(updates.length).toBeGreaterThan(0);
    const last = updates[updates.length - 1][1];
    expect(last.draft.status).toBe("completed");
    expect(last.events).toHaveLength(20);
    // No explicit null snapshot (the client's "compute failed" signal).
    for (const [, payload] of updates) {
      expect(payload.snapshot).not.toBeNull();
    }
  });
});

// Small-fixes item 19 (b): slot 0 was never computed, so the UI said
// "Waiting for engine output" from Start Draft until the first ban.
describe("initial slot-0 compute", () => {
  it("navigatorStartDraft computes slot 0 (empty events) when no snapshot exists", async () => {
    // Its own session: the engine version map is module-wide.
    const session = { id: "s-0", user_id: "user-1", status: "setup", save: vi.fn() };
    const draft = { id: "d-0", session_id: "s-0", status: "active", game_number: 1 };
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(draft);
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue([]);
    vi.spyOn(NavigatorSnapshot, "findOne").mockResolvedValue(null);
    stubStartTransaction();
    const snapshot = { source: "persisted", id: "snap-0", after_event_id: null, tree: {}, scenarios: [], meta: {} };
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockImplementation(async (_d, _s, _e, version) => ({ version, snapshot }));

    const { socket, handlers } = buildFakeSocket();
    const { io } = installHandlers({ socket });
    await handlers.get("navigatorStartDraft")({ sessionId: "s-0" });

    expect(computeSpy).toHaveBeenCalledTimes(1);
    const [calledDraft, calledSession, calledEvents, calledVersion] = computeSpy.mock.calls[0];
    expect(calledDraft).toBe(draft);
    expect(calledSession).toBe(session);
    expect(calledEvents).toEqual([]);
    expect(typeof calledVersion).toBe("number");
    // The result passes the version gate and is broadcast.
    const withSnapshot = io.emit.mock.calls.filter(
      ([e, p]) => e === "navigatorDraftUpdate" && p.snapshot === snapshot,
    );
    expect(withSnapshot).toHaveLength(1);
  });

  it("navigatorStartDraft does not recompute when slot 0 already has a snapshot", async () => {
    const session = { id: "s-2", user_id: "user-1", status: "active", save: vi.fn() };
    const draft = { id: "d-2", session_id: "s-2", status: "active", game_number: 1 };
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(draft);
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue([]);
    vi.spyOn(NavigatorSnapshot, "findOne").mockResolvedValue({
      id: "snap-0", navigator_draft_id: "d-2", after_event_id: null, pruned_tree: {}, scenarios: [], compute_meta: {},
    });
    stubStartTransaction();
    const computeSpy = vi.spyOn(navigatorEngine, "computeForDraft");

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });
    await handlers.get("navigatorStartDraft")({ sessionId: "s-2" });

    expect(computeSpy).not.toHaveBeenCalled();
  });

  it("navigatorJoin does not compute", async () => {
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue({ id: "s-3", user_id: "user-1", status: "active" });
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue({ id: "d-3", session_id: "s-3", status: "active", game_number: 1 });
    vi.spyOn(NavigatorDraft, "findAll").mockResolvedValue([]);
    vi.spyOn(NavigatorEvent, "findAll").mockResolvedValue([]);
    vi.spyOn(NavigatorSnapshot, "findOne").mockResolvedValue(null);
    const computeSpy = vi.spyOn(navigatorEngine, "computeForDraft");

    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });
    await handlers.get("navigatorJoin")({ sessionId: "s-3" });

    expect(computeSpy).not.toHaveBeenCalled();
  });

  it("navigatorNextGame computes slot 0 for the new draft", async () => {
    const session = { id: "s-4", user_id: "user-1", status: "active", series_length: 3, side_swap_mode: "auto", our_side: "blue" };
    const completed = { id: "d-4a", session_id: "s-4", status: "completed", game_number: 1 };
    const newDraft = { id: "d-4b", session_id: "s-4", status: "active", game_number: 2, our_side_override: null };
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(session);
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(completed);
    vi.spyOn(NavigatorDraft, "create").mockResolvedValue(newDraft);
    const snapshot = { source: "persisted", id: "snap-g2", after_event_id: null, tree: {}, scenarios: [], meta: {} };
    const computeSpy = vi
      .spyOn(navigatorEngine, "computeForDraft")
      .mockImplementation(async (_d, _s, _e, version) => ({ version, snapshot }));

    const { socket, handlers } = buildFakeSocket();
    const { io } = installHandlers({ socket });
    await handlers.get("navigatorNextGame")({ sessionId: "s-4" });

    expect(socket.emit.mock.calls.filter(([e]) => e === "navigatorError")).toEqual([]);
    expect(computeSpy).toHaveBeenCalledTimes(1);
    const [calledDraft, calledSession, calledEvents] = computeSpy.mock.calls[0];
    expect(calledDraft).toBe(newDraft);
    expect(calledSession).toBe(session);
    expect(calledEvents).toEqual([]);
    const withSnapshot = io.emit.mock.calls.filter(
      ([e, p]) => e === "navigatorDraftUpdate" && p.snapshot === snapshot && p.draft === newDraft,
    );
    expect(withSnapshot).toHaveLength(1);
  });
});

// PR #38 round 2 (Codex review, findings 3 and 4): a join's answer names the
// join it answers, and a refusal says whether retrying can help.
describe("navigatorJoin correlation and error codes", () => {
  const sent = (socket, event) =>
    socket.emit.mock.calls.filter(([e]) => e === event).map(([, payload]) => payload);
  const join = async (socket, handlers, data) => {
    await handlers.get("navigatorJoin")(data);
  };

  it("echoes sessionId and joinId on a successful join", async () => {
    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue({ id: "s-1", user_id: "user-1" });
    vi.spyOn(NavigatorDraft, "findOne").mockResolvedValue(null);
    vi.spyOn(NavigatorDraft, "findAll").mockResolvedValue([]);

    await join(socket, handlers, { sessionId: "s-1", joinId: "j-7" });

    const [response] = sent(socket, "navigatorJoinResponse");
    expect(response).toMatchObject({ success: true, sessionId: "s-1", joinId: "j-7" });
  });

  it.each([
    ["not found", () => vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(null), "Navigator session not found", "not_found"],
    [
      "owned by someone else",
      () => vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue({ id: "s-1", user_id: "other" }),
      "Not authorized",
      "not_authorized",
    ],
    [
      "a database failure",
      () => vi.spyOn(NavigatorSession, "findByPk").mockRejectedValue(new Error("db down")),
      "Failed to join navigator session",
      "transient",
    ],
  ])("a join refused for %s names the join and carries its code", async (_label, arrange, error, code) => {
    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });
    arrange();
    vi.spyOn(console, "error").mockImplementation(() => {});

    await join(socket, handlers, { sessionId: "s-1", joinId: "j-7" });

    expect(sent(socket, "navigatorError")).toEqual([
      { error, code, event: "navigatorJoin", sessionId: "s-1", joinId: "j-7" },
    ]);
    expect(socket.join).not.toHaveBeenCalled();
  });

  it("errors from other handlers keep their plain shape", async () => {
    const { socket, handlers } = buildFakeSocket();
    installHandlers({ socket });
    vi.spyOn(NavigatorSession, "findByPk").mockResolvedValue(null);

    await handlers.get("navigatorStartDraft")({ sessionId: "s-1" });

    expect(sent(socket, "navigatorError")).toEqual([{ error: "Navigator session not found" }]);
  });
});
