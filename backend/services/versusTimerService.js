const {
  getActiveDraftIds,
  getState,
  sweepIdleStates,
} = require("./versusStateManager");
const { expirePick } = require("../socketHandlers/versusHandlers");
const { getEffectivePickOrder } = require("../utils/versusPickOrder");
const log = require("../utils/logger");

const PICK_TIMER_DURATION = 30000; // 30 seconds in milliseconds
// Free idle draft state every 30 ticks (30 s).
const SWEEP_EVERY_TICKS = 30;

let timerInterval = null;
let io = null;
let cleanupCounter = 0;

// draftId -> the timer run ({ state, timerStartedAt, index }) whose expiry
// task is waiting in, or running on, the draft's queue. A draft whose queue
// is stuck behind a slow write would otherwise collect one expiry task per
// tick; this keeps it at one per timer run. Bookkeeping only: the queue still
// orders everything, and the task still re-checks the timer when it runs.
const queuedExpiries = new Map();

/**
 * Initialize the timer service with Socket.IO instance
 * @param {Object} socketIo - Socket.IO server instance
 */
function initializeTimerService(socketIo) {
  io = socketIo;

  // Start timer check interval (runs every second)
  if (!timerInterval) {
    timerInterval = setInterval(checkTimers, 1000);
    console.log("Versus timer service started");
  }
}

/**
 * Check all active drafts for timer expiry
 */
function draftRoomSize(draftId) {
  return io.sockets.adapter.rooms.get(`draft:${draftId}`)?.size ?? 0;
}

// Polls every second. It changes nothing itself: a sweep or an expired pick
// becomes a task on that draft's queue, which re-checks there that the state
// and the timer it saw are still current (see expirePick).
async function checkTimers() {
  if (!io) return;

  const tasks = [];
  cleanupCounter++;
  if (cleanupCounter >= SWEEP_EVERY_TICKS) {
    cleanupCounter = 0;
    tasks.push(
      sweepIdleStates(draftRoomSize).then((freed) => {
        if (freed > 0) log.debug(`Freed state for ${freed} idle versus drafts`);
      }),
    );
  }

  for (const draftId of getActiveDraftIds()) {
    const state = getState(draftId);
    if (!state || state.isPaused || !state.timerStartedAt) continue;
    if (Date.now() - state.timerStartedAt < PICK_TIMER_DURATION) continue;

    // Timer expired: auto-lock the current pick. The effective order: the
    // base order has the wrong side on the clock when red picks first.
    const index = state.currentPickIndex;
    const currentPick = getEffectivePickOrder(state.firstPick || "blue")[index];
    if (!currentPick) continue;
    const queued = queuedExpiries.get(draftId);
    if (
      queued &&
      queued.state === state &&
      queued.timerStartedAt === state.timerStartedAt &&
      queued.index === index
    ) {
      continue; // this run's expiry is already queued
    }
    const run = { state, timerStartedAt: state.timerStartedAt, index };
    queuedExpiries.set(draftId, run);
    log.debug(
      `Timer expired for draft ${draftId}, auto-locking for team ${currentPick.team}`,
    );
    tasks.push(
      expirePick(io, draftId, {
        state,
        team: currentPick.team,
        index,
        timerStartedAt: state.timerStartedAt,
        duration: PICK_TIMER_DURATION,
      }).finally(() => {
        // Settled: a later tick may queue again (a failed save retries).
        if (queuedExpiries.get(draftId) === run) queuedExpiries.delete(draftId);
      }),
    );
  }

  // A failed write leaves the state at this pick (the lock stores before it
  // advances), so the next tick retries. Nothing may escape: checkTimers runs
  // from setInterval, and an unhandled rejection stops the server.
  const results = await Promise.allSettled(tasks);
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("Versus timer task failed", result.reason);
    }
  }
}

/**
 * Stop the timer service
 */
function stopTimerService() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
    console.log("Versus timer service stopped");
  }
}

module.exports = {
  initializeTimerService,
  stopTimerService,
  checkTimers,
};
