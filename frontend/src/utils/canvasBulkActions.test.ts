import { describe, expect, it } from "vitest";
import {
    BULK_GROUP_PADDING,
    FREE_GROUP_CONTENT_INSET,
    moveTargetsFor,
    planMoveIntoGrid,
    planBulkDelete,
    planGroupSelection,
    planMoveToGroup,
    resolveDropTargets,
    summarizeBulkDelete
} from "./canvasBulkActions";
import type { CanvasTree } from "./canvasTree";
import type { SelectionItem, WorldRect } from "./canvasSelection";
import type { CanvasAnnotation, CanvasDraft, CanvasGroup } from "./schemas";
import { GROUP_BORDER_WIDTH } from "./helpers";

const card = (id: string, group_id: string | null = null, x = 0, y = 0): CanvasDraft => ({
    draft_id: id,
    positionX: x,
    positionY: y,
    group_id,
    source_type: "canvas",
    Draft: { id, name: id, picks: Array(20).fill(""), type: "canvas" }
});
const note = (
    id: string,
    group_id: string | null = null,
    x = 0,
    y = 0
): CanvasAnnotation => ({
    id,
    canvas_id: "c",
    group_id,
    positionX: x,
    positionY: y,
    width: 100,
    height: 50,
    text: "",
    color: "slate",
    fontSize: "md"
});
const group = (
    id: string,
    opts: {
        parent?: string | null;
        type?: "custom" | "series";
        grid?: boolean;
        x?: number;
        y?: number;
        name?: string;
    } = {}
): CanvasGroup => ({
    id,
    canvas_id: "c",
    name: opts.name ?? id,
    type: opts.type ?? "custom",
    positionX: opts.x ?? 0,
    positionY: opts.y ?? 0,
    width: 400,
    height: 300,
    parent_group_id: opts.parent ?? null,
    metadata: opts.grid ? { layout: "grid" } : {}
});

const d = (id: string): SelectionItem => ({ kind: "draft", id });
const g = (id: string): SelectionItem => ({ kind: "group", id });
const a = (id: string): SelectionItem => ({ kind: "annotation", id });
const p = (id: string): SelectionItem => ({ kind: "pool", id });

// Painted rect = parent world + stored position, 100x50 for everything.
const rectOfFor =
    (tree: CanvasTree) =>
    (item: SelectionItem): WorldRect | null => {
        const groupPos = (id: string | null) => {
            const row = id ? tree.groups.find((x) => x.id === id) : undefined;
            return { x: row?.positionX ?? 0, y: row?.positionY ?? 0 };
        };
        if (item.kind === "group") {
            const row = tree.groups.find((x) => x.id === item.id);
            return row
                ? { x: row.positionX, y: row.positionY, width: 400, height: 300 }
                : null;
        }
        if (item.kind === "draft") {
            const row = tree.drafts.find((x) => x.draft_id === item.id);
            if (!row) return null;
            const o = groupPos(row.group_id ?? null);
            return {
                x: o.x + row.positionX,
                y: o.y + row.positionY,
                width: 100,
                height: 50
            };
        }
        if (item.kind === "annotation") {
            const row = tree.annotations.find((x) => x.id === item.id);
            if (!row) return null;
            const o = groupPos(row.group_id ?? null);
            return {
                x: o.x + row.positionX,
                y: o.y + row.positionY,
                width: 100,
                height: 50
            };
        }
        return null;
    };

describe("bulk delete", () => {
    const tree: CanvasTree = {
        groups: [
            group("outer"),
            group("inner", { parent: "outer" }),
            group("series", { type: "series" })
        ],
        drafts: [card("loose"), card("inside", "inner"), card("game", "series")],
        annotations: [note("n-inner", "inner"), note("n-loose")]
    };

    it("counts by kind and the selected groups' contents", () => {
        const summary = summarizeBulkDelete(tree, [
            g("outer"),
            d("loose"),
            a("n-loose"),
            p("pool")
        ]);
        expect(summary.counts).toEqual({
            drafts: 1,
            groups: 1,
            annotations: 1,
            pools: 1
        });
        // inner group + its card + its note
        expect(summary.groupContents).toBe(3);
    });

    it("with contents: deletes top-most groups only and skips anything inside them", () => {
        const plan = planBulkDelete(
            tree,
            [g("outer"), g("inner"), d("inside"), a("n-inner"), d("loose"), p("pool")],
            false
        );
        expect(plan).toEqual({
            groups: ["outer"],
            drafts: ["loose"],
            annotations: [],
            pools: ["pool"],
            skippedSeriesGames: 0
        });
    });

    it("keeping contents: deletes every selected group, deepest first, and the selected items", () => {
        const plan = planBulkDelete(tree, [g("outer"), g("inner"), d("inside")], true);
        expect(plan.groups).toEqual(["inner", "outer"]);
        expect(plan.drafts).toEqual(["inside"]);
    });

    it("skips series games unless their series is removed (kept contents) in the same batch", () => {
        expect(planBulkDelete(tree, [d("game")], false).skippedSeriesGames).toBe(1);
        expect(planBulkDelete(tree, [d("game"), g("series")], true)).toMatchObject({
            groups: ["series"],
            drafts: ["game"],
            skippedSeriesGames: 0
        });
        // With contents the game goes with its series.
        expect(planBulkDelete(tree, [d("game"), g("series")], false)).toMatchObject({
            groups: ["series"],
            drafts: [],
            skippedSeriesGames: 0
        });
    });
});

describe("group selection", () => {
    const tree: CanvasTree = {
        groups: [
            group("free", { x: 1000, y: 1000 }),
            group("child", { parent: "free", x: 1100, y: 1400 }),
            group("grid", { grid: true, x: 3000 }),
            group("series", { type: "series", x: 5000 })
        ],
        drafts: [
            card("a", null, 100, 100),
            card("b", null, 300, 200),
            card("in-free", "free", 50, 80),
            card("in-grid", "grid", 10, 60),
            card("game", "series")
        ],
        annotations: [note("n", "free", 200, 80)]
    };
    const rectOf = rectOfFor(tree);

    it("draws the group around the items, parent top level, items keep their world positions", () => {
        const plan = planGroupSelection(tree, [d("a"), d("b")], rectOf);
        if ("rejection" in plan) throw new Error(plan.rejection);
        expect(plan.parentId).toBeNull();
        expect(plan.rect).toEqual({
            x: 100 - BULK_GROUP_PADDING,
            y: 100 - BULK_GROUP_PADDING - FREE_GROUP_CONTENT_INSET,
            width: 300 + 2 * BULK_GROUP_PADDING,
            height: 150 + 2 * BULK_GROUP_PADDING + FREE_GROUP_CONTENT_INSET
        });
        const reparent = plan.reparent("new");
        expect(reparent.positions).toEqual([
            {
                draft_id: "a",
                positionX: 100 - plan.rect.x,
                positionY: 100 - plan.rect.y,
                group_id: "new"
            },
            {
                draft_id: "b",
                positionX: 300 - plan.rect.x,
                positionY: 200 - plan.rect.y,
                group_id: "new"
            }
        ]);
    });

    it("nests inside the shared free parent; groups move only by the in-parent shift", () => {
        const plan = planGroupSelection(tree, [d("in-free"), a("n"), g("child")], rectOf);
        if ("rejection" in plan) throw new Error(plan.rejection);
        expect(plan.parentId).toBe("free");
        const reparent = plan.reparent("new");
        // Items sit right under the parent's header, so everything shifts down
        // by the same amount to keep the new group inside the parent.
        const dy =
            1000 +
            FREE_GROUP_CONTENT_INSET -
            (1080 - BULK_GROUP_PADDING - FREE_GROUP_CONTENT_INSET);
        expect(reparent.groups).toEqual([
            { id: "child", positionX: 1100, positionY: 1400 + dy, parentId: "new" }
        ]);
        expect(reparent.groupDeltas).toEqual([{ id: "child", dx: 0, dy }]);
        expect(reparent.annotations[0]).toMatchObject({ id: "n", group_id: "new" });
        expect(reparent.previousParents).toEqual(["free"]);
    });

    it("refuses grid members; mixed parents put the new group at top level", () => {
        expect(planGroupSelection(tree, [d("in-grid")], rectOf)).toHaveProperty(
            "rejection"
        );
        expect(planGroupSelection(tree, [d("a"), d("in-grid")], rectOf)).toHaveProperty(
            "rejection"
        );
        const mixed = planGroupSelection(tree, [d("a"), d("in-free")], rectOf);
        expect("rejection" in mixed ? null : mixed.parentId).toBeNull();
    });

    it("a nested group stays inside its parent's content box, items shifted with it", () => {
        // in-free paints at (1050, 1080): the padded rect would start above
        // the parent's content top (1000 + inset) and must be pushed down.
        const plan = planGroupSelection(tree, [d("in-free")], rectOf);
        if ("rejection" in plan) throw new Error(plan.rejection);
        expect(plan.rect.y).toBe(1000 + FREE_GROUP_CONTENT_INSET);
        const shiftY =
            1000 +
            FREE_GROUP_CONTENT_INSET -
            (1080 - BULK_GROUP_PADDING - FREE_GROUP_CONTENT_INSET);
        const [row] = plan.reparent("new").positions;
        // world y after the shift, relative to the new group
        expect(row.positionY).toBe(1080 + shiftY - plan.rect.y);
        expect(row.positionY).toBe(BULK_GROUP_PADDING + FREE_GROUP_CONTENT_INSET);
    });

    it("leaves out pools and series games, and refuses when nothing is left", () => {
        const plan = planGroupSelection(tree, [d("a"), p("pool"), d("game")], rectOf);
        if ("rejection" in plan) throw new Error(plan.rejection);
        const reparent = plan.reparent("new");
        expect(reparent.positions.map((x) => x.draft_id)).toEqual(["a"]);
        expect(reparent.skipped).toBe(2);
        expect(planGroupSelection(tree, [p("pool"), d("game")], rectOf)).toEqual({
            rejection: "Nothing here can be grouped"
        });
    });

    it("does not carry children of a selected group separately", () => {
        const plan = planGroupSelection(tree, [g("free"), d("in-free")], rectOf);
        if ("rejection" in plan) throw new Error(plan.rejection);
        const reparent = plan.reparent("new");
        expect(reparent.positions).toEqual([]);
        expect(reparent.groups.map((x) => x.id)).toEqual(["free"]);
    });
});

describe("move to group", () => {
    const tree: CanvasTree = {
        groups: [
            group("target", { x: 1000, y: 1000, name: "B target" }),
            group("empty", { x: 3000, y: 0, name: "A empty" }),
            group("grid", { grid: true }),
            group("series", { type: "series" }),
            group("moving", { x: 5000, y: 5000 }),
            group("under-moving", { parent: "moving", x: 5100, y: 5100 })
        ],
        drafts: [
            card("existing", "target", 20, 100),
            card("a", null, 200, 200),
            card("b", null, 400, 260),
            card("game", "series")
        ],
        annotations: []
    };
    const rectOf = rectOfFor(tree);

    it("lists free and grid groups outside the selection's subtrees, by name", () => {
        expect(moveTargetsFor(tree, [d("a"), g("moving")]).map((x) => x.id)).toEqual([
            "empty",
            "target",
            "grid"
        ]);
        expect(moveTargetsFor(tree, [p("pool")])).toEqual([]);
    });

    it("keeps the layout and lands below the target's existing contents", () => {
        const plan = planMoveToGroup(tree, [d("a"), d("b")], "target", rectOf);
        if ("rejection" in plan) throw new Error(plan.rejection);
        // existing card paints at (1020, 1100)–(1120, 1150)
        const top = 1150 + BULK_GROUP_PADDING;
        expect(plan.positions).toEqual([
            {
                draft_id: "a",
                positionX: 1020 - 1000,
                positionY: top - 1000,
                group_id: "target"
            },
            {
                draft_id: "b",
                positionX: 1220 - 1000,
                positionY: top + 60 - 1000,
                group_id: "target"
            }
        ]);
    });

    it("an empty target receives the block at its content origin; groups move by the same delta", () => {
        const plan = planMoveToGroup(tree, [g("moving")], "empty", rectOf);
        if ("rejection" in plan) throw new Error(plan.rejection);
        const x = 3000 + GROUP_BORDER_WIDTH + BULK_GROUP_PADDING;
        const y = FREE_GROUP_CONTENT_INSET + BULK_GROUP_PADDING;
        expect(plan.groups).toEqual([
            { id: "moving", positionX: x, positionY: y, parentId: "empty" }
        ]);
        expect(plan.groupDeltas).toEqual([{ id: "moving", dx: x - 5000, dy: y - 5000 }]);
    });

    it("a grid target gets the entering items in reading order, minus series games", () => {
        expect(
            planMoveIntoGrid(tree, [d("b"), d("game"), d("a")], "grid", rectOf)
        ).toEqual({ movable: [d("a"), d("b")], skipped: 1 });
        expect(planMoveIntoGrid(tree, [d("a")], "series")).toHaveProperty("rejection");
        expect(planMoveIntoGrid(tree, [g("moving")], "under-moving")).toHaveProperty(
            "rejection"
        );
    });

    it("refuses non-free targets, cycles and no-ops", () => {
        expect(planMoveToGroup(tree, [d("a")], "grid", rectOf)).toHaveProperty(
            "rejection"
        );
        expect(planMoveToGroup(tree, [d("a")], "series", rectOf)).toHaveProperty(
            "rejection"
        );
        expect(
            planMoveToGroup(tree, [g("moving")], "under-moving", rectOf)
        ).toHaveProperty("rejection");
        expect(planMoveToGroup(tree, [d("existing")], "target", rectOf)).toEqual({
            rejection: "Already in that group"
        });
    });
});

describe("multi-select drop targets", () => {
    // Free group "free" at (0,0), grid "grid" at (1000,0), series "series" at
    // (2000,0) inside free group "holder" at (1900,0); each 400x300.
    const tree: CanvasTree = {
        groups: [
            group("free"),
            group("grid", { grid: true, x: 1000 }),
            group("holder", { x: 1900 }),
            group("series", { type: "series", parent: "holder", x: 2000 }),
            group("moving", { x: 5000 })
        ],
        drafts: [card("c")],
        annotations: [note("n")]
    };
    const paintOrder = tree.groups;
    // Each item's rect is whatever the test puts it at (100x50).
    const at =
        (positions: Record<string, [number, number]>) =>
        (item: SelectionItem): WorldRect | null => {
            const pos = positions[item.id];
            return pos ? { x: pos[0], y: pos[1], width: 100, height: 50 } : null;
        };

    it("each item joins the group under its centre: free, grid or top level", () => {
        const targets = resolveDropTargets(
            tree,
            [d("c"), a("n"), g("moving")],
            at({ c: [1100, 100], n: [50, 50], moving: [3000, 3000] }),
            paintOrder
        );
        expect([...targets.values()]).toEqual(["grid", "free", null]);
    });

    it("a drop onto a series lands in what holds it; pools stay top level", () => {
        const targets = resolveDropTargets(
            tree,
            [d("c"), p("pool")],
            at({ c: [2050, 50], pool: [50, 50] }),
            paintOrder
        );
        expect([...targets.values()]).toEqual(["holder", null]);
    });

    it("a moving group can't receive, and a group that can't nest stays put", () => {
        const nested: CanvasTree = {
            ...tree,
            groups: [...tree.groups, group("inner", { parent: "moving", x: 5050, y: 50 })]
        };
        const targets = resolveDropTargets(
            nested,
            [g("moving"), d("c")],
            // the card is dropped over "inner", which travels with "moving"
            at({ moving: [5000, 0], c: [5100, 100] }),
            [...nested.groups]
        );
        expect([...targets.values()]).toEqual([null, null]);

        const series = resolveDropTargets(
            tree,
            [g("free")],
            at({ free: [1100, 100] }),
            paintOrder
        );
        // A group may nest inside a grid; a cycle is refused (free into itself
        // is excluded as moving, so it falls to the grid underneath).
        expect([...series.values()]).toEqual(["grid"]);
    });
});
