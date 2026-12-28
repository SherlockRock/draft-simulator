import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  withRoleLock,
  lockedSeriesCount,
} = require("../../services/versusRoleLock");

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const flush = () => new Promise((r) => setImmediate(r));

describe("withRoleLock", () => {
  it("runs operations on one series one at a time, in order", async () => {
    const gate = deferred();
    const order = [];
    const first = withRoleLock("s1", async () => {
      order.push("first:start");
      await gate.promise;
      order.push("first:end");
    });
    const second = withRoleLock("s1", async () => order.push("second"));
    await flush();
    expect(order).toEqual(["first:start"]);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["first:start", "first:end", "second"]);
    expect(lockedSeriesCount()).toBe(0);
  });

  it("does not hold up another series", async () => {
    const gate = deferred();
    const held = withRoleLock("s1", () => gate.promise);
    let ran = false;
    await withRoleLock("s2", async () => (ran = true));
    expect(ran).toBe(true);
    gate.resolve();
    await held;
  });

  it("releases when the operation throws, and passes the error on", async () => {
    const failing = withRoleLock("s1", async () => {
      throw new Error("db down");
    });
    const next = withRoleLock("s1", async () => "ran");
    await expect(failing).rejects.toThrow("db down");
    await expect(next).resolves.toBe("ran");
    const syncThrow = withRoleLock("s1", () => {
      throw new Error("sync");
    });
    await expect(syncThrow).rejects.toThrow("sync");
    await expect(withRoleLock("s1", () => 1)).resolves.toBe(1);
    expect(lockedSeriesCount()).toBe(0);
  });

  it("is not re-entrant: a nested call waits for the outer one", async () => {
    const order = [];
    let inner;
    await withRoleLock("s1", async () => {
      inner = withRoleLock("s1", async () => order.push("inner"));
      await flush();
      order.push("outer:end");
    });
    await inner;
    expect(order).toEqual(["outer:end", "inner"]);
  });
});
