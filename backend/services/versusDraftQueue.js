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
// - Draft ids are canonical (utils/draftId): one draft, one spelling, one
//   queue.
// - Timers do not change state themselves: when they fire they enqueue a task,
//   and that task first checks the state is still the one that scheduled it.

// draftId -> promise that settles when the draft's last queued task settles.
const tails = new Map();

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
  const ids = [...new Set(draftIds)].sort();
  const enter = (i) =>
    i === ids.length
      ? Promise.resolve().then(task)
      : enqueue(ids[i], () => enter(i + 1));
  return enter(0);
}

/** Whether a task for this draft is queued or running. */
function isBusy(draftId) {
  return tails.has(draftId);
}

/** Number of drafts with queued or running tasks. */
function size() {
  return tails.size;
}

module.exports = { enqueue, enqueueAll, isBusy, size };
