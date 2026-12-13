import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Draft = require("../../models/Draft");
const User = require("../../models/User");
const { UserCanvas, CanvasDraft } = require("../../models/Canvas");
const {
  STALE_VISIT_MS,
  TOUCH_INTERVAL_MS,
  planVisit,
  listChanges,
  openVisitAndListChanges,
  markDraftsSeen,
  markAllSeen,
} = require("../../services/canvasChanges");
const { contentEditStamp } = require("../../services/draftEdits");

const NOW = new Date("2026-12-13T12:00:00Z");
const ago = (ms) => new Date(NOW.getTime() - ms);
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

describe("contentEditStamp", () => {
  it("stamps the editor, or null for a system write", () => {
    expect(contentEditStamp("u1", NOW)).toEqual({ last_edited_at: NOW, last_edited_by: "u1" });
    expect(contentEditStamp(undefined, NOW)).toEqual({ last_edited_at: NOW, last_edited_by: null });
  });
});

describe("planVisit", () => {
  it("away > 30 min: a new visit, window (last activity, now], seen list reset", () => {
    const patch = planVisit(
      { lastAccessedAt: ago(2 * HOUR), changesSeenAt: ago(5 * HOUR), visitStartedAt: ago(3 * HOUR) },
      NOW,
    );
    expect(patch).toEqual({
      changesSeenAt: ago(2 * HOUR),
      visitStartedAt: NOW,
      changesSeenDraftIds: [],
      lastAccessedAt: NOW,
    });
  });

  it("a 'Mark all seen' after the last activity is not undone by the next visit", () => {
    const patch = planVisit(
      { lastAccessedAt: ago(3 * HOUR), changesSeenAt: ago(2 * HOUR), visitStartedAt: ago(4 * HOUR) },
      NOW,
    );
    expect(patch.changesSeenAt).toEqual(ago(2 * HOUR));
  });

  it("just over the threshold starts a visit; just under does not", () => {
    const window = { changesSeenAt: ago(5 * HOUR), visitStartedAt: ago(4 * HOUR) };
    expect(planVisit({ ...window, lastAccessedAt: ago(STALE_VISIT_MS + 1) }, NOW)?.visitStartedAt).toEqual(NOW);
    expect(planVisit({ ...window, lastAccessedAt: ago(STALE_VISIT_MS - MIN) }, NOW)).toEqual({ lastAccessedAt: NOW });
  });

  it("active within the last minute: no write at all (a refetch costs nothing)", () => {
    expect(
      planVisit(
        { lastAccessedAt: ago(TOUCH_INTERVAL_MS / 2), changesSeenAt: ago(HOUR), visitStartedAt: ago(10 * MIN) },
        NOW,
      ),
    ).toBeNull();
  });

  it("no window yet but active now (new member / first open after deploy): an empty window at now", () => {
    expect(planVisit({ lastAccessedAt: ago(MIN * 5), changesSeenAt: null, visitStartedAt: null }, NOW)).toEqual({
      changesSeenAt: NOW,
      visitStartedAt: NOW,
      changesSeenDraftIds: [],
      lastAccessedAt: NOW,
    });
  });

  it("never accessed: a new visit with an empty window", () => {
    const patch = planVisit({ lastAccessedAt: null, changesSeenAt: null, visitStartedAt: null }, NOW);
    expect(patch.changesSeenAt).toEqual(NOW);
    expect(patch.visitStartedAt).toEqual(NOW);
  });
});

describe("listChanges", () => {
  const window = { selfId: "me", since: ago(3 * HOUR), until: ago(MIN) };
  const card = (draft_id, draft = {}, extra = {}) => ({ draft_id, Draft: draft, ...extra });

  it("counts edits by others and league syncs inside the window, newest first", () => {
    const out = listChanges(
      [
        card("a", { last_edited_at: ago(2 * HOUR), last_edited_by: "alex" }),
        card("b", { last_edited_at: ago(HOUR), last_edited_by: null }),
        card("c", { last_edited_at: ago(4 * HOUR), last_edited_by: "alex" }), // before the window
        card("d", { last_edited_at: ago(30 * 1000), last_edited_by: "alex" }), // during this visit
        card("e", { last_edited_at: ago(HOUR), last_edited_by: "me" }), // mine
        card("f", { last_edited_at: null, last_edited_by: null }), // never stamped
      ],
      window,
    );
    expect(out).toEqual([
      { draftId: "b", at: ago(HOUR), editorId: null },
      { draftId: "a", at: ago(2 * HOUR), editorId: "alex" },
    ]);
  });

  it("drafts cleared one by one stay cleared", () => {
    const out = listChanges(
      [card("a", { last_edited_at: ago(HOUR), last_edited_by: "alex" })],
      { ...window, seenDraftIds: ["a"] },
    );
    expect(out).toEqual([]);
  });

  it("a card a co-coach added counts; my later edit to it wins (I have seen it)", () => {
    const out = listChanges(
      [
        card("imp", { last_edited_at: ago(10 * HOUR), last_edited_by: "x" }, { added_by: "sam", createdAt: ago(HOUR) }),
        card("mine", { last_edited_at: ago(HOUR), last_edited_by: "me" }, { added_by: "sam", createdAt: ago(2 * HOUR) }),
        card("old", {}, { added_by: null, createdAt: ago(HOUR) }), // unknown adder: never counts
      ],
      window,
    );
    expect(out).toEqual([{ draftId: "imp", at: ago(HOUR), editorId: "sam" }]);
  });

  it("an empty or missing window lists nothing", () => {
    const cards = [card("a", { last_edited_at: ago(HOUR), last_edited_by: "alex" })];
    expect(listChanges(cards, { ...window, since: null })).toEqual([]);
    expect(listChanges(cards, { ...window, since: ago(MIN), until: ago(MIN) })).toEqual([]);
  });
});

describe("openVisitAndListChanges", () => {
  beforeEach(() => {
    vi.spyOn(UserCanvas, "update").mockResolvedValue([1]);
    vi.spyOn(CanvasDraft, "findAll").mockResolvedValue([
      { draft_id: "a", createdAt: ago(9 * HOUR), added_by: null, Draft: { last_edited_at: ago(HOUR), last_edited_by: "alex" } },
      { draft_id: "b", createdAt: ago(9 * HOUR), added_by: null, Draft: { last_edited_at: ago(HOUR), last_edited_by: null } },
    ]);
    vi.spyOn(User, "findAll").mockResolvedValue([{ id: "alex", name: "Alex R", display_name: "Alex" }]);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("starts a visit, writes the window and names the editors", async () => {
    const out = await openVisitAndListChanges({
      canvasId: "c1",
      userId: "me",
      userCanvas: { lastAccessedAt: ago(2 * HOUR), changesSeenAt: ago(5 * HOUR), visitStartedAt: ago(4 * HOUR), changesSeenDraftIds: ["a"] },
      now: NOW,
    });
    expect(UserCanvas.update).toHaveBeenCalledWith(
      expect.objectContaining({ changesSeenAt: ago(2 * HOUR), visitStartedAt: NOW, changesSeenDraftIds: [] }),
      { where: { user_id: "me", canvas_id: "c1" } },
    );
    // The old seen list was reset with the new window, so "a" counts again.
    expect(out.since).toEqual(ago(2 * HOUR));
    expect(out.items.map((i) => [i.draftId, i.editorName])).toEqual([
      ["a", "Alex"],
      ["b", null],
    ]);
  });

  it("an empty window skips the draft query", async () => {
    const out = await openVisitAndListChanges({
      canvasId: "c1",
      userId: "me",
      userCanvas: { lastAccessedAt: ago(MIN * 5), changesSeenAt: null, visitStartedAt: null },
      now: NOW,
    });
    expect(out).toEqual({ since: NOW, items: [] });
    expect(CanvasDraft.findAll).not.toHaveBeenCalled();
  });

  it("never throws: a failure yields null so the canvas still loads", async () => {
    UserCanvas.update.mockRejectedValue(new Error("db down"));
    const out = await openVisitAndListChanges({
      canvasId: "c1",
      userId: "me",
      userCanvas: { lastAccessedAt: ago(2 * HOUR) },
      now: NOW,
    });
    expect(out).toBeNull();
  });
});

describe("markDraftsSeen / markAllSeen", () => {
  afterEach(() => vi.restoreAllMocks());

  it("merges ids without duplicates", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue({ changesSeenDraftIds: ["a"] });
    const update = vi.spyOn(UserCanvas, "update").mockResolvedValue([1]);
    expect(await markDraftsSeen({ canvasId: "c1", userId: "me", draftIds: ["a", "b", "b"] })).toBe(true);
    expect(update).toHaveBeenCalledWith(
      { changesSeenDraftIds: ["a", "b"] },
      { where: { user_id: "me", canvas_id: "c1" } },
    );
  });

  it("nothing new: no write; no row: false", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValueOnce({ changesSeenDraftIds: ["a"] }).mockResolvedValueOnce(null);
    const update = vi.spyOn(UserCanvas, "update").mockResolvedValue([1]);
    expect(await markDraftsSeen({ canvasId: "c1", userId: "me", draftIds: ["a"] })).toBe(true);
    expect(update).not.toHaveBeenCalled();
    expect(await markDraftsSeen({ canvasId: "c1", userId: "me", draftIds: ["a"] })).toBe(false);
  });

  it("Mark all seen closes the window now", async () => {
    const update = vi.spyOn(UserCanvas, "update").mockResolvedValue([1]);
    expect(await markAllSeen({ canvasId: "c1", userId: "me", now: NOW })).toBe(true);
    expect(update).toHaveBeenCalledWith(
      { changesSeenAt: NOW, changesSeenDraftIds: [] },
      { where: { user_id: "me", canvas_id: "c1" } },
    );
  });
});

// Draft is required so its association with CanvasDraft is registered.
void Draft;
