import { describe, expect, it, vi } from "vitest";
import { createRemoteSelectionTracker } from "./remoteSelections";
import type { SelectionItem } from "./canvasSelection";

const items: SelectionItem[] = [
    { kind: "draft", id: "card" },
    { kind: "group", id: "group" },
    { kind: "annotation", id: "note" },
    { kind: "pool", id: "placement" }
];
const event = (userId = "bob", selected = items, canvasId = "canvas") => ({
    canvasId,
    userId,
    items: selected
});
const track = () => createRemoteSelectionTracker(() => "self");

describe("createRemoteSelectionTracker", () => {
    it("records all kinds and replaces a user's selection with the latest smaller array", () => {
        const tracker = track();
        tracker.handleSelectionPresence(event(), "canvas");
        expect(tracker.selections()).toEqual([{ userId: "bob", items }]);
        tracker.handleSelectionPresence(event("bob", [items[2]]), "canvas");
        expect(tracker.selectionOf("bob")).toEqual({ userId: "bob", items: [items[2]] });
        tracker.handleSelectionPresence(event("carol", [items[3]]), "canvas");
        expect(tracker.selections()).toHaveLength(2);
    });

    it("filters self, including other tabs, and events from other canvases", () => {
        const tracker = track();
        tracker.handleSelectionPresence(event("self"), "canvas");
        tracker.handleSelectionPresence(event("bob", items, "elsewhere"), "canvas");
        tracker.handleSnapshot([{ userId: "self", items }]);
        expect(tracker.selections()).toEqual([]);
    });

    it("reads self identity at receive time", () => {
        let selfId: string | undefined = undefined;
        const tracker = createRemoteSelectionTracker(() => selfId);
        tracker.handleSelectionPresence(event("bob"), "canvas");
        expect(tracker.selectionOf("bob")).toBeDefined();
        selfId = "carol";
        tracker.handleSelectionPresence(event("carol"), "canvas");
        expect(tracker.selectionOf("carol")).toBeUndefined();
    });

    it("clears only the specified user on an empty selection", () => {
        const tracker = track();
        tracker.handleSnapshot([
            { userId: "bob", items },
            { userId: "carol", items }
        ]);
        tracker.handleSelectionPresence(event("bob", [], "elsewhere"), "canvas");
        expect(tracker.selectionOf("bob")).toBeDefined();
        tracker.handleSelectionPresence(event("bob", []), "canvas");
        expect(tracker.selectionOf("bob")).toBeUndefined();
        expect(tracker.selectionOf("carol")).toBeDefined();
    });

    it("replaces snapshots wholesale, drops empty entries and can clear with an empty snapshot", () => {
        const tracker = track();
        tracker.handleSelectionPresence(event("old"), "canvas");
        tracker.handleSnapshot([
            { userId: "bob", items: [items[0]] },
            { userId: "self", items },
            { userId: "empty", items: [] }
        ]);
        expect(tracker.selections()).toEqual([{ userId: "bob", items: [items[0]] }]);
        tracker.handleSnapshot([{ userId: "bob", items: [items[3]] }]);
        expect(tracker.selectionOf("bob")?.items).toEqual([items[3]]);
        tracker.handleSnapshot([]);
        expect(tracker.selections()).toEqual([]);
    });

    it("drops departed users and ignores malformed or wrong-canvas departures", () => {
        const tracker = track();
        tracker.handleSelectionPresence(event(), "canvas");
        for (const raw of [
            null,
            { canvasId: "canvas" },
            { canvasId: "elsewhere", userId: "bob" }
        ]) {
            tracker.handlePresenceLeave(raw, "canvas");
        }
        expect(tracker.selectionOf("bob")).toBeDefined();
        tracker.handlePresenceLeave({ canvasId: "canvas", userId: "bob" }, "canvas");
        expect(tracker.selections()).toEqual([]);
    });

    it("silently rejects malformed events without losing the previous selection", () => {
        const tracker = track();
        tracker.handleSelectionPresence(event(), "canvas");
        const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            for (const raw of [
                null,
                {},
                { ...event(), userId: 42 },
                { ...event(), userId: "" },
                { ...event(), canvasId: null },
                { ...event(), canvasId: "" },
                { ...event(), items: null },
                { ...event(), items: {} },
                { ...event(), items: [{ kind: "connection", id: "x" }] },
                { ...event(), items: [{ kind: "draft", id: "" }] },
                { ...event(), items: [{ kind: "annotation", id: 42 }] },
                { ...event(), items: [{ kind: "pool" }] }
            ])
                tracker.handleSelectionPresence(raw, "canvas");
            expect(tracker.selectionOf("bob")?.items).toEqual(items);
            expect(warning).not.toHaveBeenCalled();
            expect(error).not.toHaveBeenCalled();
        } finally {
            warning.mockRestore();
            error.mockRestore();
        }
    });

    it("accepts 500 items and rejects 501 in events and snapshots", () => {
        const tracker = track();
        const full = Array.from(
            { length: 500 },
            (_, i): SelectionItem => ({ kind: "draft", id: `d-${i}` })
        );
        tracker.handleSelectionPresence(event("bob", full), "canvas");
        expect(tracker.selectionOf("bob")?.items).toHaveLength(500);
        const oversized = [...full, items[0]];
        tracker.handleSelectionPresence(event("bob", oversized), "canvas");
        tracker.handleSnapshot([{ userId: "carol", items: oversized }]);
        expect(tracker.selectionOf("bob")?.items).toHaveLength(500);
        expect(tracker.selectionOf("carol")).toBeUndefined();
        tracker.handleSnapshot([{ userId: "carol", items: full }]);
        expect(tracker.selectionOf("bob")).toBeUndefined();
        expect(tracker.selectionOf("carol")?.items).toHaveLength(500);
    });

    it("rejects malformed snapshots quietly, and reset clears state before a canvas change", () => {
        const tracker = track();
        tracker.handleSelectionPresence(event(), "canvas");
        for (const raw of [
            null,
            {},
            [{ userId: "carol" }],
            [{ userId: "carol", items: [{ kind: "other", id: "x" }] }]
        ]) {
            tracker.handleSnapshot(raw);
        }
        expect(tracker.selectionOf("bob")).toBeDefined();
        tracker.reset();
        expect(tracker.selections()).toEqual([]);
        tracker.handleSelectionPresence(event("carol", [items[0]], "next"), "next");
        expect(tracker.selections()).toEqual([{ userId: "carol", items: [items[0]] }]);
    });
});
