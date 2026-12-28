const {
  getActiveDraftIds,
  getState,
  sweepIdleStates,
} = require("./versusStateManager");
const { processPickLock } = require("../socketHandlers/versusHandlers");
const { getEffectivePickOrder } = require("../utils/versusPickOrder");
const log = require("../utils/logger");

const PICK_TIMER_DURATION = 30000; // 30 seconds in milliseconds
// Free idle draft state every 30 ticks (30 s).
const SWEEP_EVERY_TICKS = 30;

let timerInterval = null;
let io = null;
let cleanupCounter = 0;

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

async function checkTimers() {
  if (!io) return;

  cleanupCounter++;
  if (cleanupCounter >= SWEEP_EVERY_TICKS) {
    cleanupCounter = 0;
    const freed = sweepIdleStates(draftRoomSize);
    if (freed > 0) log.debug(`Freed state for ${freed} idle versus drafts`);
  }

  const activeDraftIds = getActiveDraftIds();

  for (const draftId of activeDraftIds) {
    const state = getState(draftId);

    if (!state || state.isPaused || !state.timerStartedAt) {
      continue;
    }

    // Check if timer has expired
    const elapsed = Date.now() - state.timerStartedAt;

    if (elapsed >= PICK_TIMER_DURATION) {
      // Timer expired - auto-lock current pick. The effective order: the
      // base order has the wrong side on the clock when red picks first.
      const index = state.currentPickIndex;
      const currentPick = getEffectivePickOrder(state.firstPick || "blue")[index];

      if (currentPick) {
        log.debug(
          `Timer expired for draft ${draftId}, auto-locking for team ${currentPick.team}`
        );
        // A failed write leaves the state at this pick (lockPick stores
        // before it advances), so the next tick retries. It must not escape:
        // checkTimers runs from setInterval, and an unhandled rejection
        // stops the server.
        try {
          await processPickLock(io, draftId, currentPick.team, index);
        } catch (error) {
          console.error(`Auto-lock failed for draft ${draftId} at ${index}`, error);
        }
      }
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
