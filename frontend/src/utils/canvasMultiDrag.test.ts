import { describe, expect, it, vi } from "vitest";
import {
    commitPayload,
    frameUpdate,
    parentsToRefit,
    planMultiDrag,
    relayPayload,
    type MultiDragCurrent,
    type MultiDragPlan
} from "./canvasMultiDrag";
import {
    EMPTY_SELECTION,
    selectionOf,
    type SelectionItem,
    type WorldPoint
} from "./canvasSelection";

const d = (id: string): SelectionItem => ({ kind: "draft", id });
const g = (id: string): SelectionItem => ({ kind: "group", id });
const a = (id: string): SelectionItem => ({ kind: "annotation", id });
const p = (id: string): SelectionItem => ({ kind: "pool", id });

const plan: MultiDragPlan = {
    items: [
        { item: g("group"), originX: 100, originY: 200 },
        { item: d("draft"), originX: -20, originY: 30 }
    ]
};

const current: MultiDragCurrent = {
    draft: (id) =>
        id === "draft" ? { draft_id: "wire-draft", positionX: -10, positionY: 25 } : null,
    group: (id) => (id === "group" ? { positionX: 110, positionY: 195 } : null)
};

describe("planMultiDrag", () => {
    it("snapshots only movable roots with an available origin", () => {
        const origin = { x: 10, y: 20 };
        const originOf = vi.fn((item: SelectionItem) =>
            item.id === "missing" ? null : origin
        );
        const result = planMultiDrag(
            selectionOf([
                g("root"),
                g("child"),
                d("descendant"),
                d("series-game"),
                g("grid-member"),
                d("loose"),
                d("missing")
            ]),
            {
                ancestorGroupIds: (item) =>
                    ["child", "descendant"].includes(item.id) ? ["root"] : [],
                isPinned: (item) => ["series-game", "grid-member"].includes(item.id),
                originOf
            }
        );
        expect(result).toEqual({
            items: [
                { item: g("root"), originX: 10, originY: 20 },
                { item: d("loose"), originX: 10, originY: 20 }
            ]
        });
        expect(originOf.mock.calls.map(([item]) => item)).toEqual([
            g("root"),
            d("loose"),
            d("missing")
        ]);
        origin.x = 999;
        expect(result.items[0].originX).toBe(10);
    });

    it("produces an empty plan when selection is empty or every item is pinned", () => {
        const deps = {
            ancestorGroupIds: () => [],
            isPinned: () => true,
            originOf: vi.fn(() => ({ x: 0, y: 0 }))
        };
        expect(planMultiDrag(EMPTY_SELECTION, deps)).toEqual({ items: [] });
        expect(planMultiDrag(selectionOf([d("game")]), deps)).toEqual({ items: [] });
        expect(deps.originOf).not.toHaveBeenCalled();
    });
});

describe("frameUpdate", () => {
    it("writes drafts absolutely and groups incrementally across reversals", () => {
        const deltas: WorldPoint[] = [
            { x: 4, y: -6 },
            { x: 12, y: 3 },
            { x: -2, y: 8 }
        ];
        let applied = { x: 0, y: 0 };
        let groupX = 100;
        let groupY = 200;
        for (const delta of deltas) {
            const frame = frameUpdate(plan, delta, applied);
            expect(frame.drafts).toEqual([
                { id: "draft", positionX: -20 + delta.x, positionY: 30 + delta.y }
            ]);
            expect(frame.groups).toEqual([
                {
                    id: "group",
                    frameDx: delta.x - applied.x,
                    frameDy: delta.y - applied.y
                }
            ]);
            groupX += frame.groups[0].frameDx;
            groupY += frame.groups[0].frameDy;
            expect({ x: groupX, y: groupY }).toEqual({
                x: 100 + delta.x,
                y: 200 + delta.y
            });
            applied = delta;
        }
        expect(plan.items[0]).toEqual({ item: g("group"), originX: 100, originY: 200 });
    });

    it("does not move groups twice when the same total delta is applied again", () => {
        const frame = frameUpdate(plan, { x: 8, y: -3 }, { x: 8, y: -3 });
        expect(frame.groups).toEqual([{ id: "group", frameDx: 0, frameDy: 0 }]);
        expect(frame.drafts).toEqual([{ id: "draft", positionX: -12, positionY: 27 }]);
    });
});

describe("payloads", () => {
    it("commits current root positions with the durable draft id and no reparent fields", () => {
        const draft = {
            draft_id: "wire-draft",
            positionX: -10,
            positionY: 25,
            group_id: "parent",
            extra: true
        };
        const group = { positionX: 110, positionY: 195, parentId: "parent", extra: true };
        const draftLookup = vi.fn(() => draft);
        const result = commitPayload(plan, { draft: draftLookup, group: () => group });
        expect(draftLookup).toHaveBeenCalledWith("draft");
        expect(result).toEqual({
            positions: [{ draft_id: "wire-draft", positionX: -10, positionY: 25 }],
            groups: [{ id: "group", positionX: 110, positionY: 195 }]
        });
        result.positions[0].positionX = 999;
        expect(draft.positionX).toBe(-10);
    });

    it("relays absolute root positions using selection ids for the live handlers", () => {
        expect(relayPayload(plan, current)).toEqual({
            drafts: [{ draftId: "draft", positionX: -10, positionY: 25 }],
            groups: [{ groupId: "group", positionX: 110, positionY: 195 }]
        });
    });

    it("skips a draft or group deleted after planning in both payloads", () => {
        const withDeleted: MultiDragPlan = {
            items: [
                ...plan.items,
                { item: d("deleted-draft"), originX: 0, originY: 0 },
                { item: g("deleted-group"), originX: 0, originY: 0 }
            ]
        };
        expect(commitPayload(withDeleted, current)).toEqual(commitPayload(plan, current));
        expect(relayPayload(withDeleted, current)).toEqual(relayPayload(plan, current));
        const missing = { draft: () => null, group: () => null };
        expect(commitPayload(plan, missing)).toEqual({ positions: [], groups: [] });
        expect(relayPayload(plan, missing)).toEqual({ drafts: [], groups: [] });
    });

    it("keeps a selected subtree out of per-item writes, relay and refits", () => {
        const subtreePlan = planMultiDrag(selectionOf([g("group"), d("child")]), {
            ancestorGroupIds: (item) => (item.id === "child" ? ["group"] : []),
            isPinned: () => false,
            originOf: () => ({ x: 100, y: 200 })
        });
        expect(frameUpdate(subtreePlan, { x: 10, y: -5 }, { x: 0, y: 0 })).toEqual({
            drafts: [],
            groups: [{ id: "group", frameDx: 10, frameDy: -5 }],
            annotations: [],
            pools: []
        });
        expect(commitPayload(subtreePlan, current)).toEqual({
            positions: [],
            groups: [{ id: "group", positionX: 110, positionY: 195 }]
        });
        expect(relayPayload(subtreePlan, current)).toEqual({
            drafts: [],
            groups: [{ groupId: "group", positionX: 110, positionY: 195 }]
        });
        expect(
            parentsToRefit(subtreePlan, (item) =>
                item.id === "group" ? "outer" : "group"
            )
        ).toEqual(["outer"]);
    });
});

describe("parentsToRefit", () => {
    it("returns unique immediate parents, omitting top-level roots", () => {
        const refitPlan: MultiDragPlan = {
            items: [
                ...plan.items,
                { item: d("other"), originX: 0, originY: 0 },
                { item: g("top-level"), originX: 0, originY: 0 },
                { item: d("different-parent"), originX: 0, originY: 0 }
            ]
        };
        expect(
            parentsToRefit(refitPlan, (item) => {
                if (item.id === "top-level") return null;
                return item.id === "different-parent" ? "second-parent" : "parent";
            })
        ).toEqual(["parent", "second-parent"]);
    });
});

it("treats an empty plan as a no-op for every helper", () => {
    const empty = { items: [] };
    const draft = vi.fn(() => null);
    const group = vi.fn(() => null);
    const parentOf = vi.fn(() => null);
    expect(frameUpdate(empty, { x: 10, y: 20 }, { x: 2, y: 3 })).toEqual({
        drafts: [],
        groups: [],
        annotations: [],
        pools: []
    });
    expect(commitPayload(empty, { draft, group })).toEqual({ positions: [], groups: [] });
    expect(relayPayload(empty, { draft, group })).toEqual({ drafts: [], groups: [] });
    expect(parentsToRefit(empty, parentOf)).toEqual([]);
    expect(draft).not.toHaveBeenCalled();
    expect(group).not.toHaveBeenCalled();
    expect(parentOf).not.toHaveBeenCalled();
});

describe("annotation and pool drags", () => {
    const extendedPlan: MultiDragPlan = {
        items: [
            ...plan.items,
            { item: a("note"), originX: 8, originY: -2 },
            { item: p("placement"), originX: -100, originY: 300 }
        ]
    };
    const note = { positionX: 18, positionY: -7, group_id: "parent" };
    const pool = { positionX: -90, positionY: 295, parentId: "ignored" };
    const lookups: MultiDragCurrent = {
        ...current,
        annotation: (id) => (id === "note" ? note : null),
        pool: (id) => (id === "placement" ? pool : null)
    };

    it("writes grouped notes in stored relative coordinates and pools absolutely on every frame", () => {
        for (const delta of [
            { x: 10, y: -5 },
            { x: -3, y: 12 }
        ]) {
            const frame = frameUpdate(extendedPlan, delta, { x: 10, y: -5 });
            expect(frame.annotations).toEqual([
                { id: "note", positionX: 8 + delta.x, positionY: -2 + delta.y }
            ]);
            expect(frame.pools).toEqual([
                { id: "placement", positionX: -100 + delta.x, positionY: 300 + delta.y }
            ]);
        }
    });

    it("uses exact commit and relay keys, without copying parent or unrelated fields", () => {
        expect(commitPayload(extendedPlan, lookups)).toEqual({
            ...commitPayload(plan, current),
            annotations: [{ id: "note", positionX: 18, positionY: -7 }],
            pools: [{ id: "placement", positionX: -90, positionY: 295 }]
        });
        expect(relayPayload(extendedPlan, lookups)).toEqual({
            ...relayPayload(plan, current),
            annotations: [{ annotationId: "note", positionX: 18, positionY: -7 }],
            pools: [{ placementId: "placement", positionX: -90, positionY: 295 }]
        });
    });

    it("skips deleted notes and placements, and emits empty new arrays for wired callers", () => {
        const deleted: MultiDragCurrent = {
            ...current,
            annotation: () => null,
            pool: () => null
        };
        expect(commitPayload(extendedPlan, deleted)).toEqual({
            ...commitPayload(plan, current),
            annotations: [],
            pools: []
        });
        expect(relayPayload(extendedPlan, deleted)).toEqual({
            ...relayPayload(plan, current),
            annotations: [],
            pools: []
        });
    });

    it("plans only independent roots and refits a note's parent once", () => {
        const selection = selectionOf([
            g("group"),
            a("child"),
            a("note"),
            p("placement")
        ]);
        const result = planMultiDrag(selection, {
            ancestorGroupIds: (item) => (item.id === "child" ? ["group"] : []),
            isPinned: () => false,
            originOf: (item) =>
                item.kind === "annotation" ? { x: 8, y: -2 } : { x: 0, y: 0 }
        });
        expect(result.items.map(({ item }) => item)).toEqual([
            g("group"),
            a("note"),
            p("placement")
        ]);
        expect(result.items[1]).toEqual({ item: a("note"), originX: 8, originY: -2 });
        expect(
            parentsToRefit(result, (item) => (item.kind === "pool" ? null : "outer"))
        ).toEqual(["outer"]);
    });
});
