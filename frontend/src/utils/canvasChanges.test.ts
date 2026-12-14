import { describe, expect, it } from "vitest";
import {
    DWELL_MS,
    advanceDwell,
    cardEvent,
    changeMeta,
    isChanged,
    isLookedAt,
    resolveChanges,
    withSeen,
    worldViewRect,
    type ChangeCard
} from "./canvasChanges";
import type { NavItem } from "./canvasNav";

const view = { x: 0, y: 0, width: 1000, height: 800 };

describe("worldViewRect", () => {
    it("divides the screen by the zoom", () => {
        expect(
            worldViewRect({ x: 10, y: 20, zoom: 0.5 }, { width: 800, height: 600 })
        ).toEqual({
            x: 10,
            y: 20,
            width: 1600,
            height: 1200
        });
    });
});

describe("isLookedAt", () => {
    it("a card fully on screen, or mostly on screen, counts", () => {
        expect(isLookedAt({ x: 100, y: 100, width: 200, height: 100 }, view)).toBe(true);
        expect(isLookedAt({ x: 900, y: 100, width: 200, height: 100 }, view)).toBe(false); // half off
        expect(isLookedAt({ x: 850, y: 100, width: 200, height: 100 }, view)).toBe(true); // 75% on
    });
    it("off screen never counts", () => {
        expect(isLookedAt({ x: 2000, y: 0, width: 200, height: 100 }, view)).toBe(false);
    });
    it("zoomed in so far the card overflows the screen still counts", () => {
        expect(isLookedAt({ x: -500, y: -500, width: 3000, height: 3000 }, view)).toBe(
            true
        );
    });
});

describe("advanceDwell", () => {
    it("starts, keeps and completes the dwell; leaving view resets it", () => {
        let step = advanceDwell(new Map(), new Set(["a", "b"]), 0);
        expect(step.due).toEqual([]);
        expect(step.nextAt).toBe(DWELL_MS);
        step = advanceDwell(step.since, new Set(["a"]), 1000); // b left view
        expect(step.since.has("b")).toBe(false);
        step = advanceDwell(step.since, new Set(["a", "b"]), DWELL_MS);
        expect(step.due).toEqual(["a"]);
        expect(step.since.get("b")).toBe(DWELL_MS);
        expect(step.nextAt).toBe(2 * DWELL_MS);
    });
    it("nothing in view: no timer", () => {
        expect(advanceDwell(new Map([["a", 0]]), new Set(), 10)).toEqual({
            since: new Map(),
            due: [],
            nextAt: null
        });
    });
});

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const iso = (h: number) => new Date(NOW - h * 3600 * 1000).toISOString();
const card = (
    draft_id: string,
    edit: { at?: string | null; by?: string | null } = {},
    added: { at?: string; by?: string | null } = {}
): ChangeCard => ({
    draft_id,
    createdAt: added.at ?? iso(100),
    added_by: added.by ?? null,
    Draft: { last_edited_at: edit.at ?? null, last_edited_by: edit.by ?? null }
});

describe("cardEvent", () => {
    it("the later of the content edit and a co-coach adding the card", () => {
        expect(cardEvent(card("a", { at: iso(2), by: "alex" }))).toEqual({
            at: Date.parse(iso(2)),
            iso: iso(2),
            editorId: "alex"
        });
        expect(
            cardEvent(card("a", { at: iso(5), by: "alex" }, { at: iso(1), by: "sam" }))
                ?.editorId
        ).toBe("sam");
        // An unknown adder never counts; nothing stamped = no event.
        expect(cardEvent(card("a", {}, { at: iso(1), by: null }))).toBeNull();
    });
});

describe("isChanged", () => {
    const state = { since: iso(10), seen: { seenOld: iso(3), seenNew: iso(1) } };
    const event = (h: number, by: string | null = "alex") => ({
        at: Date.parse(iso(h)),
        iso: iso(h),
        editorId: by
    });
    it("someone else's edit after the cutoff counts; league sync (null) too", () => {
        expect(isChanged(event(2), "x", state, "me")).toBe(true);
        expect(isChanged(event(2, null), "x", state, "me")).toBe(true);
    });
    it("my own edits, and edits before the cutoff, never count", () => {
        expect(isChanged(event(2, "me"), "x", state, "me")).toBe(false);
        expect(isChanged(event(11), "x", state, "me")).toBe(false);
    });
    it("seen at an older edit time: a newer edit lights it up again", () => {
        expect(isChanged(event(2), "seenOld", state, "me")).toBe(true);
        expect(isChanged(event(2), "seenNew", state, "me")).toBe(false);
    });
});

describe("resolveChanges", () => {
    const item = (id: string, kind: NavItem["kind"] = "draft"): NavItem => ({
        id,
        kind,
        label: id,
        teams: null,
        path: [],
        ancestorIds: [],
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        depth: 0
    });
    it("newest first, only drafts on the canvas; nothing before the state loads", () => {
        const cards = [
            card("a", { at: iso(3), by: "alex" }),
            card("b", { at: iso(1), by: null }),
            card("c", { at: iso(2), by: "me" }),
            card("gone", { at: iso(1), by: "alex" })
        ];
        const items = [item("a"), item("b"), item("c")];
        const state = { since: iso(10), seen: {} };
        expect(
            resolveChanges(cards, items, state, "me").map(({ item }) => item.id)
        ).toEqual(["b", "a"]);
        expect(resolveChanges(cards, items, null, "me")).toEqual([]);
    });
});

describe("changeMeta", () => {
    const names = (id: string) => (id === "alex" ? "Alex" : undefined);
    it("names the editor, League sync, or Someone", () => {
        const at = Date.parse(iso(2));
        expect(changeMeta({ at, iso: iso(2), editorId: "alex" }, names, NOW)).toBe(
            "Alex · 2h ago"
        );
        expect(changeMeta({ at, iso: iso(2), editorId: null }, names, NOW)).toBe(
            "League sync · 2h ago"
        );
        expect(changeMeta({ at, iso: iso(2), editorId: "zed" }, names, NOW)).toBe(
            "Someone · 2h ago"
        );
    });
});

describe("withSeen", () => {
    it("keeps the later seen time per draft", () => {
        const state = { since: iso(10), seen: { a: iso(1) } };
        expect(
            withSeen(state, [
                { id: "a", at: iso(3) },
                { id: "b", at: iso(2) }
            ]).seen
        ).toEqual({ a: iso(1), b: iso(2) });
    });
});
