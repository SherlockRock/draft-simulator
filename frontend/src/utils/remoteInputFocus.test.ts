import { describe, expect, it } from "vitest";
import { createRemoteInputFocusTracker, slotFocusKey } from "./remoteInputFocus";

const target = { kind: "draftSlot" as const, draftId: "d-1", pickIndex: 3 };
const event = (
    userId = "bob",
    t: typeof target | null = target,
    canvasId = "canvas"
) => ({
    canvasId,
    userId,
    target: t
});
const track = () => createRemoteInputFocusTracker(() => "self");

describe("createRemoteInputFocusTracker", () => {
    it("records and replaces a user's focus", () => {
        const tracker = track();
        tracker.handleInputFocusPresence(event(), "canvas");
        expect(tracker.focuses()).toEqual([{ userId: "bob", target }]);
        const next = { ...target, pickIndex: 4 };
        tracker.handleInputFocusPresence(event("bob", next), "canvas");
        expect(tracker.focusOf("bob")).toEqual({ userId: "bob", target: next });
        tracker.handleInputFocusPresence(event("carol"), "canvas");
        expect(tracker.focuses()).toHaveLength(2);
    });

    it("filters self, other canvases and invalid packets", () => {
        const tracker = track();
        tracker.handleInputFocusPresence(event("self"), "canvas");
        tracker.handleInputFocusPresence(event("bob", target, "elsewhere"), "canvas");
        tracker.handleInputFocusPresence(
            { ...event(), target: { ...target, pickIndex: 99 } },
            "canvas"
        );
        tracker.handleSnapshot([{ userId: "self", target }]);
        expect(tracker.focuses()).toEqual([]);
    });

    it("a null target clears only that user", () => {
        const tracker = track();
        tracker.handleSnapshot([
            { userId: "bob", target },
            { userId: "carol", target }
        ]);
        tracker.handleInputFocusPresence(event("bob", null), "canvas");
        expect(tracker.focusOf("bob")).toBeUndefined();
        expect(tracker.focusOf("carol")).toBeDefined();
    });

    it("snapshots replace wholesale; a malformed snapshot is ignored", () => {
        const tracker = track();
        tracker.handleInputFocusPresence(event("bob"), "canvas");
        tracker.handleSnapshot([
            { userId: "carol", target },
            { userId: "dave", target: null }
        ]);
        expect(tracker.focuses()).toEqual([{ userId: "carol", target }]);
        tracker.handleSnapshot("nope");
        expect(tracker.focuses()).toEqual([{ userId: "carol", target }]);
        tracker.handleSnapshot([]);
        expect(tracker.focuses()).toEqual([]);
    });

    it("presenceLeave and reset drop focuses", () => {
        const tracker = track();
        tracker.handleSnapshot([
            { userId: "bob", target },
            { userId: "carol", target }
        ]);
        tracker.handlePresenceLeave({ canvasId: "elsewhere", userId: "bob" }, "canvas");
        expect(tracker.focusOf("bob")).toBeDefined();
        tracker.handlePresenceLeave({ canvasId: "canvas", userId: "bob" }, "canvas");
        expect(tracker.focusOf("bob")).toBeUndefined();
        tracker.reset();
        expect(tracker.focuses()).toEqual([]);
    });

    it("keys slots by draft and index", () => {
        expect(slotFocusKey("d-1", 3)).toBe("d-1:3");
    });
});
