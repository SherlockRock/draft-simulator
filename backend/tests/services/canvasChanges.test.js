import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { UserCanvas } = require("../../models/Canvas");
const {
  MAX_SEEN_DRAFTS,
  loadChangeState,
  mergeSeen,
  markDraftsSeen,
  markAllSeen,
} = require("../../services/canvasChanges");
const { contentEditStamp } = require("../../services/draftEdits");

const NOW = new Date("2026-12-13T12:00:00Z");
const iso = (h) => new Date(NOW.getTime() - h * 3600 * 1000).toISOString();

afterEach(() => vi.restoreAllMocks());

describe("contentEditStamp", () => {
  it("stamps the editor, or null for a system write", () => {
    expect(contentEditStamp("u1", NOW)).toEqual({ last_edited_at: NOW, last_edited_by: "u1" });
    expect(contentEditStamp(undefined, NOW)).toEqual({ last_edited_at: NOW, last_edited_by: null });
  });
});

describe("loadChangeState", () => {
  it("first open: the cutoff starts now, so history never floods in", async () => {
    const update = vi.spyOn(UserCanvas, "update").mockResolvedValue([1]);
    const out = await loadChangeState({
      canvasId: "c1",
      userId: "me",
      userCanvas: { changesSeenAt: null, changesSeenDrafts: { stale: iso(1) } },
      now: NOW,
    });
    expect(out).toEqual({ since: NOW, seen: {} });
    expect(update).toHaveBeenCalledWith(
      { changesSeenAt: NOW, changesSeenDrafts: {} },
      { where: { user_id: "me", canvas_id: "c1" } },
    );
  });

  it("later opens: no write, the stored cutoff and seen times (no visit gap)", async () => {
    const update = vi.spyOn(UserCanvas, "update");
    const since = new Date(iso(48));
    const out = await loadChangeState({
      canvasId: "c1",
      userId: "me",
      userCanvas: { changesSeenAt: since, changesSeenDrafts: { d1: iso(2) } },
      now: NOW,
    });
    expect(out).toEqual({ since, seen: { d1: iso(2) } });
    expect(update).not.toHaveBeenCalled();
  });

  it("never throws: a failure yields null so the canvas still loads", async () => {
    vi.spyOn(UserCanvas, "update").mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await loadChangeState({
      canvasId: "c1",
      userId: "me",
      userCanvas: { changesSeenAt: null },
      now: NOW,
    });
    expect(out).toBeNull();
  });
});

describe("mergeSeen", () => {
  it("per draft the later edit time wins; at or before the cutoff is dropped", () => {
    const out = mergeSeen(
      { a: iso(3), b: iso(1), old: iso(10) },
      [
        { id: "a", at: iso(2) },
        { id: "b", at: iso(5) },
        { id: "c", at: iso(4) },
        { id: "pre", at: iso(9) },
      ],
      iso(8),
    );
    expect(out).toEqual({ a: iso(2), b: iso(1), c: iso(4) });
  });

  it("caps the map, keeping the newest", () => {
    const drafts = Array.from({ length: MAX_SEEN_DRAFTS + 5 }, (_, i) => ({
      id: `d${i}`,
      at: new Date(NOW.getTime() + i * 1000).toISOString(),
    }));
    const out = mergeSeen({}, drafts, null);
    expect(Object.keys(out)).toHaveLength(MAX_SEEN_DRAFTS);
    expect(out.d0).toBeUndefined();
    expect(out[`d${MAX_SEEN_DRAFTS + 4}`]).toBeDefined();
  });
});

describe("markDraftsSeen / markAllSeen", () => {
  it("merges into the stored map", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({
      changesSeenAt: new Date(iso(48)),
      changesSeenDrafts: { a: iso(3) },
    });
    const update = vi.spyOn(UserCanvas, "update").mockResolvedValue([1]);
    expect(await markDraftsSeen({ canvasId: "c1", userId: "me", drafts: [{ id: "b", at: iso(1) }] })).toBe(true);
    expect(update).toHaveBeenCalledWith(
      { changesSeenDrafts: { a: iso(3), b: iso(1) } },
      { where: { user_id: "me", canvas_id: "c1" } },
    );
  });

  it("no row: false", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue(null);
    expect(await markDraftsSeen({ canvasId: "c1", userId: "me", drafts: [{ id: "a", at: iso(1) }] })).toBe(false);
  });

  it("Mark all seen moves the cutoff to now and returns it", async () => {
    const update = vi.spyOn(UserCanvas, "update").mockResolvedValue([1]);
    expect(await markAllSeen({ canvasId: "c1", userId: "me", now: NOW })).toEqual(NOW);
    expect(update).toHaveBeenCalledWith(
      { changesSeenAt: NOW, changesSeenDrafts: {} },
      { where: { user_id: "me", canvas_id: "c1" } },
    );
  });
});
