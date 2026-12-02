import { describe, expect, it } from "vitest";
import {
    EMPTY_SELECTION,
    addItems,
    exceedsDragThreshold,
    isItemSelected,
    marqueeHits,
    movableRoots,
    pruneMissing,
    rectFromCorners,
    rectsIntersect,
    sameSelection,
    selectOnly,
    selectionItems,
    selectionOf,
    selectionSize,
    toggleItem,
    unionRect,
    type SelectionItem
} from "./canvasSelection";

const d = (id: string): SelectionItem => ({ kind: "draft", id });
const g = (id: string): SelectionItem => ({ kind: "group", id });
const a = (id: string): SelectionItem => ({ kind: "annotation", id });
const p = (id: string): SelectionItem => ({ kind: "pool", id });

describe("selection set operations", () => {
    it("keeps all four namespaces distinct across select, add, toggle and equality", () => {
        const items = [g("same"), d("same"), a("same"), p("same")];
        const selection = addItems(selectOnly(a("same")), [...items, p("same")]);
        expect(selectionSize(selection)).toBe(4);
        expect(selectionItems(selection)).toEqual(items);
        for (const item of items) {
            expect(isItemSelected(selection, item)).toBe(true);
            expect(selectionItems(selectOnly(item))).toEqual([item]);
            const toggled = toggleItem(selection, item);
            expect(isItemSelected(toggled, item)).toBe(false);
            expect(selectionSize(toggled)).toBe(3);
            expect(sameSelection(toggled, selection)).toBe(false);
            expect(sameSelection(toggleItem(toggled, item), selection)).toBe(true);
        }
        expect(sameSelection(selectionOf([...items].reverse()), selection)).toBe(true);
        expect(sameSelection(selectOnly(a("same")), selectOnly(p("same")))).toBe(false);
    });

    it("prunes four kinds independently and retains identity when none are missing", () => {
        const selection = selectionOf([d("x"), g("x"), a("x"), p("x")]);
        const yes = () => true;
        const no = () => false;
        expect(pruneMissing(selection, yes, yes, yes, yes)).toBe(selection);
        expect(selectionItems(pruneMissing(selection, yes, no, no, yes))).toEqual([
            d("x"),
            p("x")
        ]);
        expect(selectionItems(pruneMissing(selection, no, yes, yes, no))).toEqual([
            g("x"),
            a("x")
        ]);
        expect(selectionSize(pruneMissing(selection, no, no, no, no))).toBe(0);
        expect(selectionSize(selection)).toBe(4);
        expect(pruneMissing(selection, yes, yes)).toBe(selection);
    });
    it("selects a single item and keeps the shared empty selection empty", () => {
        const selection = selectOnly(d("a"));
        expect(selectionSize(selection)).toBe(1);
        expect(isItemSelected(selection, d("a"))).toBe(true);
        expect(isItemSelected(selection, g("a"))).toBe(false);
        expect(selectionSize(EMPTY_SELECTION)).toBe(0);
    });

    it("toggles without mutating the input, keeping kinds with the same id apart", () => {
        const initial = selectOnly(d("x"));
        const added = toggleItem(initial, g("x"));
        const removed = toggleItem(added, d("x"));
        expect(selectionSize(initial)).toBe(1);
        expect(selectionSize(added)).toBe(2);
        expect(selectionItems(removed)).toEqual([g("x")]);
        expect(selectionSize(toggleItem(removed, g("x")))).toBe(0);
    });

    it("adds and deduplicates without mutating the existing selection", () => {
        const initial = selectOnly(d("a"));
        const added = addItems(initial, [d("a"), d("b"), g("a"), g("a")]);
        expect(selectionItems(added)).toEqual([g("a"), d("a"), d("b")]);
        expect(selectionItems(initial)).toEqual([d("a")]);
        expect(sameSelection(addItems(added, []), added)).toBe(true);
    });

    it("lists groups first and deduplicates each kind in insertion order", () => {
        const selection = selectionOf([d("b"), g("a"), d("a"), g("b"), d("b")]);
        expect(selectionItems(selection)).toEqual([g("a"), g("b"), d("b"), d("a")]);
    });

    it("pruneMissing preserves identity when no ids were dropped", () => {
        const selection = selectionOf([d("a"), g("b")]);
        expect(
            pruneMissing(
                selection,
                () => true,
                () => true
            )
        ).toBe(selection);
        expect(
            pruneMissing(
                EMPTY_SELECTION,
                () => false,
                () => false
            )
        ).toBe(EMPTY_SELECTION);
    });

    it("prunes deleted drafts and groups independently without changing the input", () => {
        const selection = selectionOf([d("a"), d("b"), g("a"), g("b")]);
        const pruned = pruneMissing(
            selection,
            (id) => id === "a",
            (id) => id === "b"
        );
        expect(pruned).not.toBe(selection);
        expect(selectionItems(pruned)).toEqual([g("b"), d("a")]);
        expect(selectionSize(selection)).toBe(4);
        expect(
            selectionSize(
                pruneMissing(
                    pruned,
                    () => false,
                    () => false
                )
            )
        ).toBe(0);
    });

    it("compares membership regardless of insertion order, distinguishing kinds", () => {
        const selection = selectionOf([d("a"), d("b"), g("c")]);
        expect(sameSelection(selection, selectionOf([g("c"), d("b"), d("a")]))).toBe(
            true
        );
        expect(sameSelection(selection, selectionOf([d("a"), d("c"), g("b")]))).toBe(
            false
        );
        expect(sameSelection(selection, selectOnly(d("a")))).toBe(false);
    });
});

describe("geometry", () => {
    it("marquees annotations and pools on the same touching rules as drafts and groups", () => {
        expect(
            marqueeHits(
                [
                    { item: a("edge"), rect: { x: 10, y: 0, width: 5, height: 5 } },
                    { item: p("corner"), rect: { x: 10, y: 10, width: 5, height: 5 } },
                    { item: a("outside"), rect: { x: 11, y: 0, width: 5, height: 5 } }
                ],
                { x: 0, y: 0, width: 10, height: 10 }
            )
        ).toEqual([a("edge"), p("corner")]);
    });

    it("normalizes corners in any drag direction", () => {
        expect(rectFromCorners({ x: 10, y: 10 }, { x: 0, y: 4 })).toEqual({
            x: 0,
            y: 4,
            width: 10,
            height: 6
        });
        expect(rectFromCorners({ x: 0, y: 4 }, { x: 10, y: 10 })).toEqual({
            x: 0,
            y: 4,
            width: 10,
            height: 6
        });
    });

    it("counts overlap, shared edges and corners as intersection", () => {
        const rect = { x: 0, y: 0, width: 10, height: 10 };
        expect(rectsIntersect(rect, { x: 9, y: 9, width: 5, height: 5 })).toBe(true);
        expect(rectsIntersect(rect, { x: 10, y: 0, width: 5, height: 5 })).toBe(true);
        expect(rectsIntersect(rect, { x: 10, y: 10, width: 5, height: 5 })).toBe(true);
        expect(rectsIntersect({ x: -5, y: -5, width: 5, height: 5 }, rect)).toBe(true);
        expect(rectsIntersect(rect, { x: 10.01, y: 0, width: 5, height: 5 })).toBe(false);
        expect(rectsIntersect(rect, { x: 0, y: 10.01, width: 5, height: 5 })).toBe(false);
    });

    it("allows a horizontal or vertical marquee to touch an item", () => {
        const rect = { x: 0, y: 0, width: 10, height: 10 };
        expect(rectsIntersect(rect, { x: 5, y: -5, width: 0, height: 20 })).toBe(true);
        expect(rectsIntersect(rect, { x: -5, y: 5, width: 20, height: 0 })).toBe(true);
    });

    it("unions every rect and returns null for none", () => {
        expect(unionRect([])).toBeNull();
        expect(
            unionRect([
                { x: 0, y: 0, width: 10, height: 10 },
                { x: 20, y: -5, width: 5, height: 5 }
            ])
        ).toEqual({ x: 0, y: -5, width: 25, height: 15 });
    });

    it("marqueeHits includes partial overlap and boundary contact in candidate order", () => {
        expect(
            marqueeHits(
                [
                    { item: d("overlap"), rect: { x: 0, y: 0, width: 10, height: 10 } },
                    { item: g("edge"), rect: { x: 25, y: 5, width: 10, height: 10 } },
                    { item: d("corner"), rect: { x: 25, y: 25, width: 10, height: 10 } },
                    { item: g("out"), rect: { x: 100, y: 100, width: 10, height: 10 } }
                ],
                { x: 5, y: 5, width: 20, height: 20 }
            )
        ).toEqual([d("overlap"), g("edge"), d("corner")]);
    });

    it("uses an inclusive radial drag threshold", () => {
        expect(exceedsDragThreshold({ x: 10, y: 10 }, { x: 7, y: 10 }, 5)).toBe(false);
        expect(exceedsDragThreshold({ x: 10, y: 10 }, { x: 7, y: 6 }, 5)).toBe(true);
        expect(exceedsDragThreshold({ x: 10, y: 10 }, { x: 16, y: 10 }, 5)).toBe(true);
    });
});

describe("movableRoots", () => {
    it("drops grouped notes riding with ancestors, and pins grid, locked and edited notes", () => {
        const selection = selectionOf([
            g("parent"),
            a("child"),
            a("grid"),
            a("locked"),
            a("editing"),
            a("loose"),
            p("pool")
        ]);
        const result = movableRoots(
            selection,
            (item) => (item.id === "child" ? ["nested", "parent"] : []),
            (item) =>
                item.kind === "annotation" &&
                ["grid", "locked", "editing"].includes(item.id)
        );
        expect(result).toEqual([g("parent"), a("loose"), p("pool")]);
        expect(selectionSize(selection)).toBe(7);
    });
    const parents: Record<string, string[]> = {
        child: ["parent"],
        card: ["child", "parent"]
    };
    const ancestors = (item: SelectionItem) => parents[item.id] ?? [];

    it("drops immediate and deep descendants of a selected ancestor", () => {
        const selection = selectionOf([g("parent"), g("child"), d("card"), d("loose")]);
        expect(movableRoots(selection, ancestors, () => false)).toEqual([
            g("parent"),
            d("loose")
        ]);
    });

    it("keeps a child whose ancestors are not selected", () => {
        const selection = selectionOf([g("child"), d("loose")]);
        expect(movableRoots(selection, ancestors, () => false)).toEqual([
            g("child"),
            d("loose")
        ]);
    });

    it("pins series games while allowing the selected series container to move", () => {
        const selection = selectionOf([g("series"), d("game"), d("loose")]);
        expect(
            movableRoots(
                selection,
                (item) => (item.id === "game" ? ["series"] : []),
                (item) => item.kind === "draft" && item.id === "game"
            )
        ).toEqual([g("series"), d("loose")]);
        expect(
            movableRoots(
                selectOnly(d("game")),
                () => ["series"],
                () => true
            )
        ).toEqual([]);
    });

    it("pins both draft and subgroup members of a grid while the grid can move", () => {
        const selection = selectionOf([g("grid"), g("member"), d("card"), d("loose")]);
        const pinned = (item: SelectionItem) => ["member", "card"].includes(item.id);
        expect(movableRoots(selection, ancestors, pinned)).toEqual([
            g("grid"),
            d("loose")
        ]);
        expect(
            movableRoots(selectionOf([g("member"), d("card")]), ancestors, pinned)
        ).toEqual([]);
    });
});
