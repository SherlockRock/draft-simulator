import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { uniqueDraftNameInSet } = require("../../helpers");

describe("uniqueDraftNameInSet", () => {
  it("keeps a free name and numbers a taken one", () => {
    expect(uniqueDraftNameInSet("Game", new Set())).toBe("Game");
    expect(uniqueDraftNameInSet("Game", new Set(["Game"]))).toBe("Game 1");
    expect(uniqueDraftNameInSet("Game 3", new Set(["Game 3", "Game 4"]))).toBe("Game 5");
  });

  // Regression: parseInt turned this suffix into 1e20, `+ 1` stopped changing
  // it, and the synchronous loop never ended once the candidate was taken.
  it("terminates and advances past a suffix beyond Number.MAX_SAFE_INTEGER", () => {
    const taken = new Set([
      "Game 99999999999999999999",
      "Game 100000000000000000000",
      "Game 100000000000000000001",
    ]);
    expect(uniqueDraftNameInSet("Game 99999999999999999999", taken)).toBe(
      "Game 100000000000000000002",
    );
  });

  it("handles a suffix so long that a float would print in exponent form", () => {
    const digits = "9".repeat(200);
    const name = `Game ${digits}`;
    const next = `Game 1${"0".repeat(200)}`;
    const result = uniqueDraftNameInSet(name, new Set([name, next]));
    expect(result).toBe(`Game 1${"0".repeat(199)}1`);
    expect(result.length).toBeLessThanOrEqual(255);
  });

  it("keeps every result within the 255-character column, shortening the base not the number", () => {
    const base = "x".repeat(300);
    const taken = new Set([base.slice(0, 250)]);
    for (let i = 1; i <= 2000; i++) taken.add(`${base.slice(0, 250)} ${i}`.slice(0, 255));
    const result = uniqueDraftNameInSet(base, taken);
    expect(result.length).toBeLessThanOrEqual(255);
    expect(taken.has(result)).toBe(false);
    expect(result.endsWith(" 2001")).toBe(true);
  });

  it("is bounded by the size of the set even when every early candidate is taken", () => {
    const taken = new Set(["Game"]);
    for (let i = 1; i <= 5000; i++) taken.add(`Game ${i}`);
    expect(uniqueDraftNameInSet("Game", taken)).toBe("Game 5001");
  });
});
