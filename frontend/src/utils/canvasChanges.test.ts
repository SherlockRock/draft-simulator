import { describe, expect, it } from "vitest";
import type { CanvasChange } from "@draft-sim/shared-types";
import {
    DWELL_MS,
    advanceDwell,
    changeMeta,
    isLookedAt,
    resolveChanges,
    worldViewRect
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

const change = (draftId: string, extra: Partial<CanvasChange> = {}): CanvasChange => ({
    draftId,
    at: "2026-12-13T10:00:00.000Z",
    editorId: "alex",
    editorName: "Alex",
    ...extra
});

describe("changeMeta", () => {
    const now = Date.parse("2026-12-13T12:00:00.000Z");
    it("names the editor, or League sync", () => {
        expect(changeMeta(change("a"), now)).toBe("Alex · 2h ago");
        expect(changeMeta(change("a", { editorId: null, editorName: null }), now)).toBe(
            "League sync · 2h ago"
        );
        expect(changeMeta(change("a", { editorName: null }), now)).toBe(
            "A co-coach · 2h ago"
        );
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
    it("keeps order, drops cleared ids and drafts no longer on the canvas", () => {
        const out = resolveChanges(
            [change("b"), change("gone"), change("a"), change("c")],
            [item("a"), item("b"), item("c"), item("g", "group")],
            new Set(["c"])
        );
        expect(out.map(({ item }) => item.id)).toEqual(["b", "a"]);
    });
});
