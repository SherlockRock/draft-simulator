import { describe, expect, test } from "vitest";
import { joinKeepsHeldSnapshot } from "./navigatorProgress";

const snap = (
    source: "persisted" | "cache" | "partial",
    id: string | null,
    after: string | null,
    createdAt: string | null = null
) => ({ source, id, after_event_id: after, createdAt });
const base = { heldDraftId: "d1", joinDraftId: "d1", joinLatestEventId: "e2" };

describe("joinKeepsHeldSnapshot", () => {
    test("keeps a held snapshot for this state over a missing or older join snapshot", () => {
        expect(
            joinKeepsHeldSnapshot({
                ...base,
                held: snap("persisted", "a", "e2"),
                joinSnapshot: null
            })
        ).toBe(true);
        expect(
            joinKeepsHeldSnapshot({
                ...base,
                held: snap("partial", null, "e2"),
                joinSnapshot: snap("persisted", "old", "e1")
            })
        ).toBe(true);
    });
    test("skips the duplicate final, lets a final replace a held partial", () => {
        expect(
            joinKeepsHeldSnapshot({
                ...base,
                held: snap("persisted", "a", "e2"),
                joinSnapshot: snap("persisted", "a", "e2")
            })
        ).toBe(true);
        expect(
            joinKeepsHeldSnapshot({
                ...base,
                held: snap("partial", null, "e2"),
                joinSnapshot: snap("persisted", "a", "e2")
            })
        ).toBe(false);
    });
    test("of two finals for the same state the later one wins", () => {
        const held = snap("persisted", "b", "e2", "2026-12-25T00:00:02.000Z");
        expect(
            joinKeepsHeldSnapshot({
                ...base,
                held,
                joinSnapshot: snap("persisted", "a", "e2", "2026-12-25T00:00:01.000Z")
            })
        ).toBe(true);
        expect(
            joinKeepsHeldSnapshot({
                ...base,
                held,
                joinSnapshot: snap("persisted", "c", "e2", "2026-12-25T00:00:03.000Z")
            })
        ).toBe(false);
    });
    test("never keeps a snapshot for another draft or another state", () => {
        expect(
            joinKeepsHeldSnapshot({
                ...base,
                joinDraftId: "d2",
                held: snap("persisted", "a", "e2"),
                joinSnapshot: null
            })
        ).toBe(false);
        expect(
            joinKeepsHeldSnapshot({
                ...base,
                joinLatestEventId: "e3",
                held: snap("persisted", "a", "e2"),
                joinSnapshot: null
            })
        ).toBe(false);
        expect(joinKeepsHeldSnapshot({ ...base, held: null, joinSnapshot: null })).toBe(
            false
        );
    });
});
