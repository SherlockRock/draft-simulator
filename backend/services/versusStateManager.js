const { getCurrentPickIndexFromPicks } = require("../utils/versusPickOrder");

// In-memory state storage for active versus drafts
// Maps draftId -> state object
const versusStates = new Map();

// draftId -> ms timestamp when the sweep first saw the draft's room empty.
const emptySince = new Map();

// How long a draft's room must stay empty before its state is freed. Long
// enough that a dropped connection reconnects (and rejoins the room) first.
const EMPTY_ROOM_GRACE_MS = 5 * 60 * 1000;
// Pending pick-change requests live only here. Keep them past the longest
// post-completion edit window (90 min, casual series) before freeing.
const PENDING_REQUEST_GRACE_MS = 2 * 60 * 60 * 1000;

/**
 * Initialize or get state for a versus draft
 * @param {string} draftId - Draft UUID
 * @param {Array<string>} picks - Current picks array from database
 * @returns {Object} - State object
 */
function initializeState(draftId, picks = [], firstPick = "blue") {
  if (versusStates.has(draftId)) {
    return versusStates.get(draftId);
  }

  const currentPickIndex = getCurrentPickIndexFromPicks(picks, firstPick);

  const state = {
    draftId,
    currentPickIndex,
    firstPick,
    timerStartedAt: null,
    isPaused: false,
    pauseRequestedBy: null,
    resumeRequestedBy: null,
    pausedTimeRemaining: null, // Time remaining when paused (in ms)
    isCountingDown: false,
    countdownStartedAt: null,
    readyStatus: {
      blue: false,
      red: false,
    },
    hoveredChampions: {
      blue: null,
      red: null,
    },
    pickChangeRequests: [],
  };

  versusStates.set(draftId, state);
  return state;
}

/**
 * Get state for a draft (without initializing if not exists)
 * @param {string} draftId - Draft UUID
 * @returns {Object|null} - State object or null
 */
function getState(draftId) {
  return versusStates.get(draftId) || null;
}

/**
 * Update state for a draft
 * @param {string} draftId - Draft UUID
 * @param {Object} updates - Partial state updates
 */
function updateState(draftId, updates) {
  const state = versusStates.get(draftId);
  if (state) {
    Object.assign(state, updates);
  }
}

/**
 * Remove state for a draft (cleanup)
 * @param {string} draftId - Draft UUID
 */
function removeState(draftId) {
  versusStates.delete(draftId);
  emptySince.delete(draftId);
}

// A started draft keeps its timer, pause and countdown only in memory, and the
// timer service keeps auto-locking it even with nobody watching; freeing it
// would strand the draft mid-pick. Such state is never swept.
function isDraftRunning(state) {
  return (
    state.timerStartedAt !== null || state.isPaused || state.isCountingDown
  );
}

/**
 * Free state for drafts nobody is in: not started or completed drafts whose
 * room has been empty for the grace period. Called periodically by the timer
 * service.
 * @param {(draftId: string) => number} roomSize - sockets in draft:<id>
 * @param {number} now - current time in ms
 * @returns {number} - number of states freed
 */
function sweepIdleStates(roomSize, now = Date.now()) {
  let freed = 0;
  for (const [draftId, state] of versusStates) {
    if (roomSize(draftId) > 0 || isDraftRunning(state)) {
      emptySince.delete(draftId);
      continue;
    }
    const since = emptySince.get(draftId);
    if (since === undefined) {
      emptySince.set(draftId, now);
      continue;
    }
    const hasPendingRequest = state.pickChangeRequests.some(
      (r) => r.status === "pending",
    );
    const grace = hasPendingRequest
      ? PENDING_REQUEST_GRACE_MS
      : EMPTY_ROOM_GRACE_MS;
    if (now - since >= grace) {
      removeState(draftId);
      freed++;
    }
  }
  return freed;
}

/**
 * Get all active draft IDs
 * @returns {Array<string>}
 */
function getActiveDraftIds() {
  return Array.from(versusStates.keys());
}

/**
 * Reset ready status for a draft
 * @param {string} draftId - Draft UUID
 */
function resetReadyStatus(draftId) {
  const state = versusStates.get(draftId);
  if (state) {
    state.readyStatus = { blue: false, red: false };
  }
}

module.exports = {
  initializeState,
  getState,
  getActiveDraftIds,
  removeState,
  sweepIdleStates,
  EMPTY_ROOM_GRACE_MS,
  PENDING_REQUEST_GRACE_MS,
};
