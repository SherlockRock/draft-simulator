"use strict";

/**
 * Run `fn` for one key at a time, in arrival order.
 *
 * The narrow canvas deltas (`canvasDraftUpdated`, `canvasGroupUpdated`,
 * `canvasMetaUpdated`) carry absolute field values, so a receiver ends on
 * whatever value it applied LAST. Two concurrent requests writing the same
 * field can commit in one order and emit in the other — then every client
 * converges on the losing value while the database holds the winner. The full
 * snapshot hid this, because the last snapshot out was usually built after the
 * last commit. Holding the write → emit section per row restores "emit order
 * == commit order" for each row.
 *
 * In-process only, which is sufficient: the backend is a single Express +
 * Socket.io instance (room broadcasts would not cross instances either).
 */
const tails = new Map();

async function serializeByKey(key, fn) {
  const previous = tails.get(key) ?? Promise.resolve();
  let release;
  const mine = new Promise((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  tails.set(key, tail);
  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

module.exports = { serializeByKey };
