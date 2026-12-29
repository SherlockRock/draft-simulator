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
