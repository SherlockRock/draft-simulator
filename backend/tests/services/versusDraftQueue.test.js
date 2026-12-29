import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const queue = require("../../services/versusDraftQueue");

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

describe("versusDraftQueue.enqueue", () => {
  it("runs one draft's tasks one at a time, in order", async () => {
    const order = [];
    const first = deferred();
    let running = 0;
    let maxRunning = 0;
    const task = (name, wait) => async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      order.push(`start ${name}`);
      if (wait) await wait;
      order.push(`end ${name}`);
      running--;
      return name;
    };
    const a = queue.enqueue("d1", task("a", first.promise));
    const b = queue.enqueue("d1", task("b"));
    const c = queue.enqueue("d1", task("c"));
    await flush();
    expect(order).toEqual(["start a"]); // b and c wait for a
    first.resolve();
    expect(await Promise.all([a, b, c])).toEqual(["a", "b", "c"]);
    expect(order).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
    expect(maxRunning).toBe(1);
  });

  it("runs different drafts in parallel", async () => {
    const held = deferred();
    const order = [];
    const d1 = queue.enqueue("d1", async () => {
      await held.promise;
      order.push("d1");
    });
    const d2 = queue.enqueue("d2", async () => order.push("d2"));
    await d2; // not blocked by d1's held task
    expect(order).toEqual(["d2"]);
    held.resolve();
    await d1;
    expect(order).toEqual(["d2", "d1"]);
  });

  it("a rejected task rejects its caller but does not poison the queue", async () => {
    const held = deferred();
    const failing = queue.enqueue("d1", async () => {
      await held.promise;
      throw new Error("save failed");
    });
    const syncThrow = queue.enqueue("d1", () => {
      throw new Error("sync throw");
    });
    const next = queue.enqueue("d1", async () => "ran");
    held.resolve();
    await expect(failing).rejects.toThrow("save failed");
    await expect(syncThrow).rejects.toThrow("sync throw");
    await expect(next).resolves.toBe("ran");
  });

  it("frees a draft's entry once its queue is idle", async () => {
    const held = deferred();
    const t1 = queue.enqueue("d-idle", () => held.promise);
    const t2 = queue.enqueue("d-idle", async () => {});
    expect(queue.isBusy("d-idle")).toBe(true);
    held.resolve();
    await Promise.all([t1, t2]);
    await flush();
    expect(queue.isBusy("d-idle")).toBe(false);
    expect(queue.size()).toBe(0);

    await expect(
      queue.enqueue("d-idle", async () => {
        throw new Error("x");
      }),
    ).rejects.toThrow();
    await flush();
    expect(queue.size()).toBe(0); // freed after a rejection too
  });
});

// Round 6: series membership changes run on the series' own key, which is
// taken before any game key.
describe("versusDraftQueue.enqueueSeries", () => {
  // Series ids are canonical UUIDs (utils/draftId), like draft ids.
  const S1 = "5e000000-0000-4000-8000-000000000001";
  const S2 = "5e000000-0000-4000-8000-000000000002";

  // Round 7 (review-D-r6 HIGH 1): Postgres reads other spellings of a uuid
  // as the same series, so any of them would get a second series key.
  it("refuses a series id that is not a canonical (lowercase, hyphenated) UUID", async () => {
    const ran = [];
    for (const id of [
      S1.toUpperCase(),
      S1.replace(/-/g, ""),
      `{${S1}}`,
      "series-1",
      undefined,
      // canonicalUuid(null) is null, so a bare equality check would pass it.
      null,
    ]) {
      await expect(
        queue.enqueueSeries(id, async () => ran.push(id)),
      ).rejects.toThrow(/series id/);
    }
    expect(ran).toEqual([]);
    expect(queue.size()).toBe(0);
  });

  it("runs one series' tasks one at a time while its games' tasks continue", async () => {
    const order = [];
    const first = deferred();
    const a = queue.enqueueSeries(S1, async () => {
      order.push("start a");
      await first.promise;
      order.push("end a");
    });
    const b = queue.enqueueSeries(S1, async () => order.push("b"));
    // A game task is not held by its series' key.
    await queue.enqueue("g-1", async () => order.push("game"));
    await flush();
    expect(order).toEqual(["start a", "game"]);
    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(["start a", "game", "end a", "b"]);
  });

  it("a series task holds game queues after its own key (series first, then games)", async () => {
    const order = [];
    const gameTask = deferred();
    const running = queue.enqueue("g-2", () => gameTask.promise);
    const series = queue.enqueueSeries(S2, () =>
      queue.enqueueAll(["g-3", "g-2"], async () => order.push("series")),
    );
    await flush(); // the series task now waits in g-2's queue
    const later = queue.enqueue("g-2", async () => order.push("later game"));
    await flush();
    expect(order).toEqual([]);
    gameTask.resolve();
    await Promise.all([running, series, later]);
    expect(order).toEqual(["series", "later game"]);
  });

  it("enqueueAll refuses a series key, so game keys are never taken before one", async () => {
    await expect(
      queue.enqueueAll(["g-4", "series:s-4"], async () => {}),
    ).rejects.toThrow(/series/);
  });
});
