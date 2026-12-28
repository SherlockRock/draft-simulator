import { describe, expect, it, vi } from "vitest";
import { createComputed, createRoot } from "solid-js";
import { createStore } from "solid-js/store";
import { applyPositionsCommit, type PositionsCommitTarget } from "./canvasDeltas";
import { createCanvasVersionGate } from "./canvasVersionGate";
import {
    DraftPositionsUpdatedSchema,
    type CanvasAnnotation,
    type CanvasDraft,
    type CanvasGroup,
    type CanvasPoolPlacement,
    type DraftPositionsUpdated
} from "./schemas";

// Only the fields the applier touches; the rest of each row is irrelevant here.
const group = (id: string, x = 0, parent: string | null = null) =>
    ({
        id,
        positionX: x,
        positionY: 0,
        parent_group_id: parent
    }) as unknown as CanvasGroup;
const card = (id: string, x = 0, groupId: string | null = null) =>
    ({
        draft_id: id,
        positionX: x,
        positionY: 0,
        group_id: groupId
    }) as unknown as CanvasDraft;
const note = (id: string, x = 0) =>
    ({ id, positionX: x, positionY: 0, group_id: null }) as unknown as CanvasAnnotation;
const pool = (id: string, x = 0) =>
    ({ id, positionX: x, positionY: 0 }) as unknown as CanvasPoolPlacement;

function stores(dragging: { groups?: string[]; pools?: string[] } = {}) {
    const [groups, setCanvasGroups] = createStore([group("g1"), group("g2", 0, "g1")]);
    const [drafts, setCanvasDrafts] = createStore([card("d1", 0, "g1"), card("d2")]);
    const [annotations, setAnnotations] = createStore([note("n1")]);
    const [pools, setCanvasPools] = createStore([pool("p1")]);
    const cleared: string[] = [];
    const target: PositionsCommitTarget = {
        setCanvasGroups,
        setCanvasDrafts,
        setAnnotations,
        setCanvasPools,
        clearRelayedDrag: (id) => cleared.push(id),
        isDraggingGroup: (id) => (dragging.groups ?? []).includes(id),
        isDraggingPool: (id) => (dragging.pools ?? []).includes(id)
    };
    return { groups, drafts, annotations, pools, cleared, target };
}

/** A commit exactly as the server emits it, through the schema. */
const commit = (wire: Record<string, unknown>): DraftPositionsUpdated =>
    DraftPositionsUpdatedSchema.parse({ positions: [], group: null, ...wire });

describe("applyPositionsCommit (one versioned move)", () => {
    it("applies every part of the move: Groups, Cards, notes and pools", () => {
        const s = stores();
        applyPositionsCommit(
            s.target,
            commit({
                version: 7,
                canvasId: "c1",
                groups: [
                    { groupId: "g1", positionX: 100, positionY: 5 },
                    { groupId: "g2", positionX: 140, positionY: 5, parentId: null }
                ],
                positions: [
                    { draft_id: "d2", positionX: 30, positionY: 40, group_id: "g1" }
                ],
                annotations: [{ id: "n1", positionX: 50, positionY: 60 }],
                pools: [{ placementId: "p1", positionX: 70, positionY: 80 }]
            })
        );
        expect(s.groups.map((g) => [g.id, g.positionX, g.parent_group_id])).toEqual([
            ["g1", 100, null],
            ["g2", 140, null]
        ]);
        expect(s.drafts[1]).toMatchObject({
            positionX: 30,
            positionY: 40,
            group_id: "g1"
        });
        expect(s.annotations[0]).toMatchObject({ positionX: 50, positionY: 60 });
        expect(s.pools[0]).toMatchObject({ positionX: 70, positionY: 80 });
        expect(s.cleared).toEqual(["g1", "g2", "d2", "n1"]);
    });

    it("changes parentage only when the commit carries parentId (key presence)", () => {
        const s = stores();
        applyPositionsCommit(
            s.target,
            commit({ groups: [{ groupId: "g2", positionX: 9, positionY: 9 }] })
        );
        expect(s.groups[1].parent_group_id).toBe("g1");
        applyPositionsCommit(
            s.target,
            commit({
                groups: [{ groupId: "g2", positionX: 9, positionY: 9, parentId: null }]
            })
        );
        expect(s.groups[1].parent_group_id).toBeNull();
    });

    it("never fans a Group entry out over its subtree (entries are absolute rows)", () => {
        const s = stores();
        applyPositionsCommit(
            s.target,
            commit({ groups: [{ groupId: "g1", positionX: 500, positionY: 0 }] })
        );
        // g2 is g1's child but had no entry of its own: untouched.
        expect(s.groups[1].positionX).toBe(0);
    });

    it("keeps a Group or pool THIS client is dragging where the user holds it", () => {
        const s = stores({ groups: ["g1"], pools: ["p1"] });
        applyPositionsCommit(
            s.target,
            commit({
                groups: [{ groupId: "g1", positionX: 100, positionY: 0 }],
                positions: [{ draft_id: "d1", positionX: 10, positionY: 0 }],
                pools: [{ placementId: "p1", positionX: 70, positionY: 80 }]
            })
        );
        expect(s.groups[0].positionX).toBe(0);
        expect(s.pools[0].positionX).toBe(0);
        // Cards never had a self-drag guard on the commit; unchanged here.
        expect(s.drafts[0].positionX).toBe(10);
    });

    it("lands atomically: no effect observes a half-applied move", () => {
        createRoot((dispose) => {
            const s = stores();
            const seen: Array<[number, number, number]> = [];
            createComputed(() => {
                seen.push([
                    s.groups[0].positionX,
                    s.drafts[0].positionX,
                    s.pools[0].positionX
                ]);
            });
            applyPositionsCommit(
                s.target,
                commit({
                    groups: [{ groupId: "g1", positionX: 100, positionY: 0 }],
                    positions: [{ draft_id: "d1", positionX: 10, positionY: 0 }],
                    pools: [{ placementId: "p1", positionX: 70, positionY: 0 }]
                })
            );
            expect(seen).toEqual([
                [0, 0, 0],
                [100, 10, 70]
            ]);
            dispose();
        });
    });

    it("parses a commit from an older server (no groups/pools keys) as empty parts", () => {
        const parsed = DraftPositionsUpdatedSchema.parse({
            positions: [],
            annotations: [],
            group: null
        });
        expect(parsed.groups).toEqual([]);
        expect(parsed.pools).toEqual([]);
        expect(parsed.version).toBeUndefined();
    });
});

describe("a positions commit through the version gate", () => {
    function gated() {
        const s = stores();
        const refetch = vi.fn(async () => null);
        const gate = createCanvasVersionGate({ refetch, gapDelayMs: 1000 });
        const offerCommit = (wire: Record<string, unknown>) => {
            const data = commit(wire);
            gate.offer(data.version, "delta", () => applyPositionsCommit(s.target, data));
        };
        const offerSnapshot = (version: number, x: number) =>
            gate.offer(version, "snapshot", () =>
                s.target.setCanvasDrafts((cd) => cd.draft_id === "d1", { positionX: x })
            );
        return { ...s, gate, refetch, offerCommit, offerSnapshot };
    }

    it("a snapshot read before the move but delivered after it cannot undo it", () => {
        vi.useFakeTimers();
        const g = gated();
        g.gate.reset(0);
        g.offerCommit({
            version: 2,
            groups: [{ groupId: "g1", positionX: 100, positionY: 0 }],
            positions: [{ draft_id: "d1", positionX: 100, positionY: 0 }],
            pools: [{ placementId: "p1", positionX: 100, positionY: 0 }]
        });
        g.offerSnapshot(1, 0); // stale X
        expect(g.drafts[0].positionX).toBe(100);
        expect(g.groups[0].positionX).toBe(100);
        expect(g.pools[0].positionX).toBe(100);
        vi.runAllTimers();
        expect(g.refetch).not.toHaveBeenCalled();
        vi.useRealTimers();
    });

    it("a duplicate delivery of the same commit is ignored as a whole", () => {
        const g = gated();
        g.gate.reset(4);
        const wire = {
            version: 5,
            positions: [{ draft_id: "d1", positionX: 50, positionY: 0 }]
        };
        g.offerCommit(wire);
        g.target.setCanvasDrafts((cd) => cd.draft_id === "d1", { positionX: 51 });
        g.offerCommit(wire);
        expect(g.drafts[0].positionX).toBe(51);
    });
});
