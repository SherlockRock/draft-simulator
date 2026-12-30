const { enqueue } = require("./versusDraftQueue");

// Picks in a versus draft; currentPickIndex reaches it when the draft completes.
const PICK_COUNT = 20;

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
// A paused (or stuck counting down) draft nobody has come back to. Freeing it
// loses only the pause: a rejoin rebuilds the state at the locked pick from
// Drafts.lockedPickCount, and the captains ready up to resume.
const STALLED_STATE_GRACE_MS = 6 * 60 * 60 * 1000;

/**
 * Initialize or get state for a versus draft. A new state starts at the
 * draft's persisted lock progress: Drafts.picks also holds the pending (not
 * yet locked) selection, so it cannot say how far the draft got.
 * @param {string} draftId - Draft UUID
 * @param {Object} draft - { lockedPickCount, completed, firstPick } from the row
 * @returns {Object} - State object
 */
function initializeState(
  draftId,
  { lockedPickCount = 0, completed = false, firstPick = "blue" } = {},
) {
  if (versusStates.has(draftId)) {
    return versusStates.get(draftId);
  }

  const locked = Number.isInteger(lockedPickCount) ? lockedPickCount : 0;
  const currentPickIndex = completed
    ? PICK_COUNT
    : Math.min(Math.max(locked, 0), PICK_COUNT);

  const state = {
    draftId,
    currentPickIndex,
    firstPick: firstPick || "blue",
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
 * Remove state for a draft (cleanup). Call only from a task on the draft's
 * queue (versusDraftQueue), like every other change to versus state.
 * @param {string} draftId - Draft UUID
 */
function removeState(draftId) {
  versusStates.delete(draftId);
  emptySince.delete(draftId);
}

// A draft whose pick timer is running keeps auto-locking with nobody watching
// and so finishes on its own within the draft's length; freeing it would strand
// it mid-pick. Such state is never swept. A timer left at the terminal index
// times no pick and never stops, so it does not count.
function isTimerRunning(state) {
  return (
    state.timerStartedAt !== null &&
    !state.isPaused &&
    !state.isCountingDown &&
    state.currentPickIndex < PICK_COUNT
  );
}

// Started but not advancing: paused, or in the resume countdown.
function isStalled(state) {
  return state.isPaused || state.isCountingDown;
}

// The grace an empty room must outlast before this state is freed.
function graceFor(state) {
  const hasPendingRequest = state.pickChangeRequests.some(
    (r) => r.status === "pending",
  );
  return Math.max(
    EMPTY_ROOM_GRACE_MS,
    hasPendingRequest ? PENDING_REQUEST_GRACE_MS : 0,
    isStalled(state) ? STALLED_STATE_GRACE_MS : 0,
  );
}

/**
 * Free state for drafts nobody is in, once the room has stayed empty for the
 * grace that applies: not started or completed drafts after a few minutes,
 * paused ones after hours. Never a draft whose timer is running. Called
 * periodically by the timer service.
 *
 * Each free runs as a task on the draft's queue and re-checks there: a join
 * or a pause queued ahead of it may have changed the room or the state.
 * @param {(draftId: string) => number} roomSize - sockets in draft:<id>
 * @param {number} now - current time in ms
 * @returns {Promise<number>} - number of states freed
 */
async function sweepIdleStates(roomSize, now = Date.now()) {
  const frees = [];
  for (const [draftId, state] of versusStates) {
    if (roomSize(draftId) > 0 || isTimerRunning(state)) {
      emptySince.delete(draftId);
      continue;
    }
    const since = emptySince.get(draftId);
    if (since === undefined) {
      emptySince.set(draftId, now);
      continue;
    }
    if (now - since < graceFor(state)) continue;
    frees.push(
      enqueue(draftId, () => {
        if (
          versusStates.get(draftId) !== state ||
          emptySince.get(draftId) !== since ||
          roomSize(draftId) > 0 ||
          isTimerRunning(state) ||
          now - since < graceFor(state)
        ) {
          return false;
        }
        removeState(draftId);
        return true;
      }),
    );
  }
  const freed = await Promise.all(frees);
  return freed.filter(Boolean).length;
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
  PICK_COUNT,
  EMPTY_ROOM_GRACE_MS,
  PENDING_REQUEST_GRACE_MS,
  STALLED_STATE_GRACE_MS,
};
