import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { serializeByKey } = require("../../utils/serializeByKey");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("serializeByKey", () => {
  // The property the canvas deltas rely on: for one row, the second request's
  // write→emit cannot start until the first one's has finished, so emit order
  // equals commit order even when the first request is the slower one.
  it("runs same-key sections one at a time, in arrival order", async () => {
    const log = [];
    const a = serializeByKey("k", async () => {
      log.push("a:start");
      await sleep(30);
      log.push("a:end");
      return "a";
    });
    const b = serializeByKey("k", async () => {
      log.push("b:start");
      log.push("b:end");
      return "b";
    });
    expect(await Promise.all([a, b])).toEqual(["a", "b"]);
    expect(log).toEqual(["a:start", "a:end", "b:start", "b:end"]);
  });

  it("does not serialize different keys", async () => {
    const log = [];
    await Promise.all([
      serializeByKey("x", async () => {
        log.push("x:start");
        await sleep(30);
        log.push("x:end");
      }),
      serializeByKey("y", async () => {
        log.push("y:start");
        log.push("y:end");
      }),
    ]);
    expect(log.indexOf("y:end")).toBeLessThan(log.indexOf("x:end"));
  });

  it("a failing section rejects its caller but does not block the next", async () => {
    const first = serializeByKey("e", async () => {
      throw new Error("boom");
    });
    const second = serializeByKey("e", async () => "ok");
    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("ok");
  });
});
