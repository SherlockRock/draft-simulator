import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  uniqueDraftNameInSet,
  nextNumberedName,
  generateUniqueCanvasGroupName,
} = require("../../helpers");
const { CanvasGroup } = require("../../models/Canvas");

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

describe("nextNumberedName", () => {
  it("advances a suffix beyond 2^53 instead of looping on a float", () => {
    const taken = new Set(["Group 9007199254740993", "Group 9007199254740994"]);
    expect(nextNumberedName("Group 9007199254740992", taken)).toBe("Group 9007199254740995");
  });
});

describe("generateUniqueCanvasGroupName", () => {
  afterEach(() => vi.restoreAllMocks());

  // Same bug as the draft generator: the group loop also used parseInt and
  // never ended on a long numeric collision. It now shares nextNumberedName.
  it("terminates on a numeric suffix beyond Number.MAX_SAFE_INTEGER", async () => {
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue(
      ["Group 99999999999999999999", "Group 100000000000000000000"].map((name) => ({ name })),
    );
    await expect(
      generateUniqueCanvasGroupName("Group 99999999999999999999", "canvas-1"),
    ).resolves.toBe("Group 100000000000000000001");
  });

  it("keeps a free name and numbers a taken one, within 255 characters", async () => {
    const long = "g".repeat(255);
    vi.spyOn(CanvasGroup, "findAll").mockResolvedValue([{ name: "New Group" }, { name: long }]);
    await expect(generateUniqueCanvasGroupName("Fresh", "c")).resolves.toBe("Fresh");
    await expect(generateUniqueCanvasGroupName("New Group", "c")).resolves.toBe("New Group 1");
    const numbered = await generateUniqueCanvasGroupName(long, "c");
    expect(numbered.length).toBeLessThanOrEqual(255);
    expect(numbered.endsWith(" 1")).toBe(true);
  });
});
