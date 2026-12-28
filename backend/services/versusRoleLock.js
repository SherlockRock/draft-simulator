/**
 * Per-series mutex for versus role changes and their persistence (select,
 * release, reclaim). Each series keeps a promise chain: an operation starts
 * when the previous one for that series settles, so a stalled DB write can no
 * longer let a later selection or reclaim run in between.
 *
 * Not re-entrant: calling withRoleLock for the same series from inside a
 * locked function queues behind it, so awaiting that call deadlocks. A
 * function that throws or rejects still releases the lock.
 */
const tails = new Map();

function withRoleLock(versusDraftId, fn) {
  const previous = tails.get(versusDraftId) ?? Promise.resolve();
  const run = previous.then(() => fn());
  const tail = run.then(
    () => {},
    () => {},
  );
  tails.set(versusDraftId, tail);
  tail.then(() => {
    if (tails.get(versusDraftId) === tail) tails.delete(versusDraftId);
  });
  return run;
}

// For tests: series with an operation queued or running.
function lockedSeriesCount() {
  return tails.size;
}

module.exports = { withRoleLock, lockedSeriesCount };
