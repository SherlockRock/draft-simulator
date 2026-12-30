// One serial queue per versus draft. Every change to a draft's live versus
// state or its Drafts row (settings, ready, selections, locks, timer expiry,
// pause and resume, the resume countdown, pick changes, winner reports,
// rehydration on join and freeing) runs as one task here, so tasks for the
// same draft never interleave across their awaits. A task re-reads whatever
// it needs (live state, the draft row) after it starts.
//
// This is the only ordering mechanism for versus drafts. It is in-memory, so
// it relies on the app running as a single process (one Railway instance):
// with more than one, tasks for the same draft in different processes would
// not be ordered against each other.
//
// Rules for callers:
// - Never await enqueue() from inside a task of the same draft: the inner task
//   waits for the outer one to finish, which waits for the inner one.
// - A change to several drafts at once holds all their queues through
//   enqueueAll(), which enters them in a fixed order.
// - A change to which games a series has (growing, shrinking or deleting the
//   series, deleting one of its games) runs as a task on the series' key,
//   enqueueSeries(), and holds the queues of the games it touches from inside
//   that task. Lock order: the series key first, then game keys in sorted
//   order. A game task never enqueues on a series key, and a series task never
//   enqueues on another series' key, so no two tasks can wait on each other.
// - Draft and series ids are canonical (utils/draftId): one draft or series,
//   one spelling, one queue. enqueueSeries() refuses any other spelling.
// - Timers do not change state themselves: when they fire they enqueue a task,
//   and that task first checks the state is still the one that scheduled it.

// draftId -> promise that settles when the draft's last queued task settles.
const tails = new Map();

// Key prefix of series membership tasks (enqueueSeries). Draft ids are UUIDs,
// so no draft key starts with it.
const SERIES_PREFIX = "series:";

const { isCanonicalUuid } = require("../utils/draftId");

const ignore = () => {};

/**
 * Run `task` after every task queued earlier for this draft has settled.
 * Tasks of different drafts run independently. A task that throws (or
 * rejects) rejects only its own caller; the next task still runs. The draft's
 * entry is dropped once its queue is idle.
 * @param {string} draftId
 * @param {() => T | Promise<T>} task
 * @returns {Promise<T>} the task's result
 * @template T
 */
function enqueue(draftId, task) {
  const previous = tails.get(draftId) || Promise.resolve();
  const result = previous.then(() => task());
  const tail = result.then(ignore, ignore);
  tails.set(draftId, tail);
  tail.then(() => {
    if (tails.get(draftId) === tail) tails.delete(draftId);
  });
  return result;
}

/**
 * Run `task` holding the queues of several drafts: it starts once every task
 * queued earlier for each of them has settled, and their later tasks wait for
 * it. For an operation that changes more than one draft at once (deleting a
 * series' games). Queues are entered one at a time in sorted id order, so two
 * such operations can never wait on each other; tasks of a single draft never
 * wait on another draft's queue. The ids must be canonical (utils/draftId).
 * With no ids, `task` just runs.
 * @param {string[]} draftIds
 * @param {() => T | Promise<T>} task
 * @returns {Promise<T>}
 * @template T
 */
function enqueueAll(draftIds, task) {
  if (draftIds.some((id) => String(id).startsWith(SERIES_PREFIX))) {
    return Promise.reject(
      new Error(
        "enqueueAll takes game ids; take a series key with enqueueSeries",
      ),
    );
  }
  const ids = [...new Set(draftIds)].sort();
  const enter = (i) =>
    i === ids.length
      ? Promise.resolve().then(task)
      : enqueue(ids[i], () => enter(i + 1));
  return enter(0);
}

/**
 * Run `task` on the series' own key: series membership changes for one series
 * run one at a time, in order. Inside, hold the games the change touches with
 * enqueueAll() (series key first, then game keys). Must not be called from a
 * game task (see the lock order above). The id must be canonical
 * (utils/draftId canonicalSeriesId): Postgres reads other spellings of it as
 * the same series, so they would get a second key. Any other id rejects
 * without running the task.
 * @param {string} seriesId
 * @param {() => T | Promise<T>} task
 * @returns {Promise<T>}
 * @template T
 */
function enqueueSeries(seriesId, task) {
  if (!isCanonicalUuid(seriesId)) {
    return Promise.reject(
      new Error(`enqueueSeries takes a canonical series id, not ${seriesId}`),
    );
  }
  return enqueue(`${SERIES_PREFIX}${seriesId}`, task);
}

/** Whether a task for this draft is queued or running. */
function isBusy(draftId) {
  return tails.has(draftId);
}

/** Number of drafts with queued or running tasks. */
function size() {
  return tails.size;
}

module.exports = { enqueue, enqueueAll, enqueueSeries, isBusy, size };
