import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

const require = createRequire(import.meta.url);
const { TEST_PG_URL, pointAtTestDatabase, migrate, waitForLockWait } = require("../helpers/realPg");
const sequelize = require("../../config/database");
const User = require("../../models/User");
const NavigatorSession = require("../../models/NavigatorSession");
const NavigatorDraft = require("../../models/NavigatorDraft");
const NavigatorEvent = require("../../models/NavigatorEvent");
const navigatorEngine = require("../../services/navigatorEngine");
const { TURN_SEQUENCE } = require("../../utils/navigatorTurns");
const { setupNavigatorHandlers } = require("../../socketHandlers/navigatorHandlers");

/**
 * Item 9 (small fixes 2026-12) against a real Postgres: the pick/ban turn
 * check holds the draft row lock, so a stale replay, a concurrent duplicate
 * and a post-completion submission write nothing. The unit-level version with
 * a lock-modelling fake is in tests/socketHandlers/navigatorHandlers.test.js.
 *
 * Opt-in (tests/helpers/realPg.js): TEST_PG_URL=postgres://...disposable db
 */
const run = TEST_PG_URL ? describe : describe.skip;

const USER_ID = randomUUID();
let sessionId;
let draftId;

function buildTab(id) {
  const handlers = new Map();
  const socket = {
    id,
    user: { id: USER_ID },
    emit: vi.fn(),
    join: vi.fn(),
    on: (event, fn) => handlers.set(event, fn),
  };
  const io = { to: vi.fn().mockReturnValue({ emit: vi.fn() }) };
  setupNavigatorHandlers(io, socket, (s, eventName, handler) => s.on(eventName, handler));
  return { socket, handlers };
}

function errorsOf(socket) {
  return socket.emit.mock.calls
    .filter(([event]) => event === "navigatorError")
    .map(([, payload]) => payload.error);
}

async function seedEvents(count, status = "active") {
  for (let slot = 0; slot < count; slot++) {
    await NavigatorEvent.create({
      navigator_draft_id: draftId,
      event_type: TURN_SEQUENCE[slot].type,
      slot,
      side: TURN_SEQUENCE[slot].side,
      champion_id: `Champ${slot}`,
      user_injected: false,
      // Distinct, increasing timestamps keep listDraftEvents' order exact.
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, slot)),
    });
  }
  await NavigatorDraft.update({ status }, { where: { id: draftId } });
}

async function slotsInDb() {
  const rows = await NavigatorEvent.findAll({
    where: { navigator_draft_id: draftId },
    order: [["slot", "ASC"]],
  });
  return rows.map((row) => [row.slot, row.champion_id]);
}

run("navigator pick/ban turn lock (real Postgres)", () => {
  beforeAll(async () => {
    pointAtTestDatabase(sequelize);
    await migrate(sequelize);
    await User.create({ id: USER_ID, name: "nav-lock", email: `nav-lock-${USER_ID}@example.invalid` });
  });

  afterAll(async () => {
    await NavigatorSession.destroy({ where: { user_id: USER_ID } });
    await User.destroy({ where: { id: USER_ID } });
    await sequelize.close();
  });

  beforeEach(async () => {
    const session = await NavigatorSession.create({ user_id: USER_ID, our_side: "blue", status: "active" });
    sessionId = session.id;
    const draft = await NavigatorDraft.create({ session_id: sessionId, game_number: 1, status: "active" });
    draftId = draft.id;
    vi.spyOn(navigatorEngine, "computeForDraft").mockImplementation(async (_d, _s, _e, version) => ({
      version,
      snapshot: null,
    }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await NavigatorEvent.destroy({ where: { navigator_draft_id: draftId } });
    await NavigatorDraft.destroy({ where: { id: draftId } });
    await NavigatorSession.destroy({ where: { id: sessionId } });
  });

  it("rejects a stale replay for an already-filled slot and writes nothing", async () => {
    await seedEvents(7);
    const before = await slotsInDb();
    const tab = buildTab("tab-stale");

    await tab.handlers.get("navigatorPick")({
      sessionId,
      draftId,
      championIds: ["Kalista"],
      firstSlot: 6,
    });

    expect(await slotsInDb()).toEqual(before);
    expect(errorsOf(tab.socket)).toHaveLength(1);
    expect(errorsOf(tab.socket)[0]).toMatch(/not the next turn/);
    const resync = tab.socket.emit.mock.calls.find(([event]) => event === "navigatorDraftUpdate");
    expect(resync[1].events).toHaveLength(7);
  });

  it("two concurrent submissions for the same next slot produce exactly one write", async () => {
    await seedEvents(6);
    const tabA = buildTab("tab-a");
    const tabB = buildTab("tab-b");

    // Park the first writer just before its insert until the second one is
    // either blocked on a lock (the fix) or about to insert too (no lock).
    const originalCreate = NavigatorEvent.create.bind(NavigatorEvent);
    let secondArrived;
    const second = new Promise((resolve) => {
      secondArrived = resolve;
    });
    let calls = 0;
    vi.spyOn(NavigatorEvent, "create").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 1) {
        await Promise.race([second, waitForLockWait(sequelize)]);
      } else {
        secondArrived();
      }
      return originalCreate(...args);
    });

    await Promise.all([
      tabA.handlers.get("navigatorPick")({ sessionId, draftId, championIds: ["Kalista"], firstSlot: 6 }),
      tabB.handlers.get("navigatorPick")({ sessionId, draftId, championIds: ["Braum"], firstSlot: 6 }),
    ]);

    const rows = await slotsInDb();
    expect(rows.filter(([slot]) => slot === 6)).toHaveLength(1);
    expect(rows).toHaveLength(7);
    const errors = [...errorsOf(tabA.socket), ...errorsOf(tabB.socket)];
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/not the next turn/);
  });

  it("rejects a submission after the draft is completed and writes nothing", async () => {
    await seedEvents(19, "completed");
    const tab = buildTab("tab-done");

    // Slot 19 is the legal next slot by count and the champion is free:
    // only the completed status stops it.
    await tab.handlers.get("navigatorPick")({
      sessionId,
      draftId,
      championIds: ["Kalista"],
      firstSlot: 19,
    });

    expect(await slotsInDb()).toHaveLength(19);
    expect(errorsOf(tab.socket)[0]).toMatch(/already complete/);
  });

  it("undo racing a pick waits for it, so no slot gap appears", async () => {
    await seedEvents(6);
    const picker = buildTab("tab-pick");
    const undoer = buildTab("tab-undo");

    // Park the pick just before its insert (it holds the draft lock by then),
    // and release it once the undo is either blocked on that lock (the fix)
    // or has already finished its delete (no lock).
    const originalCreate = NavigatorEvent.create.bind(NavigatorEvent);
    let markParked;
    const parked = new Promise((resolve) => {
      markParked = resolve;
    });
    let markUndoDone;
    const undoDone = new Promise((resolve) => {
      markUndoDone = resolve;
    });
    vi.spyOn(NavigatorEvent, "create").mockImplementation(async (...args) => {
      markParked();
      await Promise.race([undoDone, waitForLockWait(sequelize)]);
      return originalCreate(...args);
    });

    const pick = picker.handlers.get("navigatorPick")({
      sessionId,
      draftId,
      championIds: ["Kalista"],
      firstSlot: 6,
    });
    await parked;
    const undo = undoer.handlers
      .get("navigatorUndo")({ sessionId, draftId })
      .then(markUndoDone);
    await Promise.all([pick, undo]);

    // Pick commits slot 6, then the undo removes it again: 0..5, contiguous.
    const rows = await slotsInDb();
    expect(rows.map(([slot]) => slot)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(errorsOf(picker.socket)).toEqual([]);
    expect(errorsOf(undoer.socket)).toEqual([]);
  });

  it("undo racing the final pick is rejected once the draft completes, and a retry writes nothing", async () => {
    await seedEvents(19);
    const picker = buildTab("tab-pick-final");
    const undoer = buildTab("tab-undo-final");

    const originalCreate = NavigatorEvent.create.bind(NavigatorEvent);
    let markParked;
    const parked = new Promise((resolve) => {
      markParked = resolve;
    });
    let markUndoDone;
    const undoDone = new Promise((resolve) => {
      markUndoDone = resolve;
    });
    let calls = 0;
    vi.spyOn(NavigatorEvent, "create").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 1) {
        markParked();
        await Promise.race([undoDone, waitForLockWait(sequelize)]);
      }
      return originalCreate(...args);
    });

    const pick = picker.handlers.get("navigatorPick")({
      sessionId,
      draftId,
      championIds: ["Kalista"],
      firstSlot: 19,
    });
    await parked;
    const undo = undoer.handlers
      .get("navigatorUndo")({ sessionId, draftId })
      .then(markUndoDone);
    await Promise.all([pick, undo]);

    // The final pick completes the draft first; an undo on a completed draft
    // is rejected, so the draft stays complete with all 20 slots.
    let rows = await slotsInDb();
    expect(rows.map(([slot]) => slot)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect((await NavigatorDraft.findByPk(draftId)).status).toBe("completed");
    expect(errorsOf(undoer.socket)[0]).toMatch(/already complete/);

    // A retry of the final pick is rejected and writes nothing.
    await picker.handlers.get("navigatorPick")({
      sessionId,
      draftId,
      championIds: ["Kalista"],
      firstSlot: 19,
    });
    rows = await slotsInDb();
    expect(rows).toHaveLength(20);
    expect(new Set(rows.map(([slot]) => slot)).size).toBe(20);
  });

  it("rejects undo after the draft is completed and keeps every event", async () => {
    await seedEvents(20, "completed");
    const tab = buildTab("tab-undo-done");

    await tab.handlers.get("navigatorUndo")({ sessionId, draftId });

    expect(await slotsInDb()).toHaveLength(20);
    expect((await NavigatorDraft.findByPk(draftId)).status).toBe("completed");
    expect(errorsOf(tab.socket)[0]).toMatch(/already complete/);
  });

  it("undo removes the highest slot when a pair's rows share a timestamp", async () => {
    await seedEvents(7);
    // A pair pick (slots 7 and 8) whose rows share createdAt; slot 7 gets the
    // larger UUID, so a timestamp-then-id order would remove slot 7.
    const sameInstant = new Date(Date.UTC(2026, 11, 1, 0, 1, 0));
    for (const [slot, id] of [
      [7, "ffffffff-ffff-4fff-bfff-ffffffffffff"],
      [8, "00000000-0000-4000-8000-000000000000"],
    ]) {
      await NavigatorEvent.create({
        id,
        navigator_draft_id: draftId,
        event_type: TURN_SEQUENCE[slot].type,
        slot,
        side: TURN_SEQUENCE[slot].side,
        champion_id: `Champ${slot}`,
        user_injected: false,
        createdAt: sameInstant,
      });
    }
    const tab = buildTab("tab-undo-pair");

    await tab.handlers.get("navigatorUndo")({ sessionId, draftId });

    const rows = await slotsInDb();
    expect(rows.map(([slot]) => slot)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});
