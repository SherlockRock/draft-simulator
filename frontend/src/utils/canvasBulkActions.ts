/**
 * Pure planners for the floating toolbar's bulk actions: delete a selection,
 * wrap it in a new group, move it into an existing group.
 *
 * Coordinates follow the stores: Groups are ABSOLUTE world (ADR-0006); Cards and
 * notes are relative to their direct parent Group. Everything here works from
 * painted world rects (`rectOf`, the selection hook's `worldRectOf`) so a Card
 * painted by a grid or a series lands where the user saw it.
 */
import { ancestorsOf, descendantGroupsOf, type CanvasTree } from "./canvasTree";
import { parentageRejection } from "./groupParentage";
import { isPointInGroup } from "./canvasHitTest";
import { isGridGroup, GRID_HEADER_HEIGHT } from "./gridLayout";
import { GROUP_BORDER_WIDTH } from "./helpers";
import { unionRect, type SelectionItem, type WorldRect } from "./canvasSelection";
import type { CanvasGroup } from "./schemas";

/** Breathing room between a group's edge and its contents. */
export const BULK_GROUP_PADDING = 24;
/** A free group's content starts one header below its origin (`insetOf`). */
export const FREE_GROUP_CONTENT_INSET = GROUP_BORDER_WIDTH + GRID_HEADER_HEIGHT;

/** The group an item sits directly in, or null at top level (pools always). */
export const parentOfItem = (tree: CanvasTree, item: SelectionItem): string | null => {
    if (item.kind === "draft")
        return tree.drafts.find((d) => d.draft_id === item.id)?.group_id ?? null;
    if (item.kind === "annotation")
        return tree.annotations.find((a) => a.id === item.id)?.group_id ?? null;
    if (item.kind === "group")
        return tree.groups.find((g) => g.id === item.id)?.parent_group_id ?? null;
    return null;
};

const groupOf = (tree: CanvasTree, id: string | null): CanvasGroup | undefined =>
    id ? tree.groups.find((g) => g.id === id) : undefined;

/** A free (non-grid, non-series) custom group: new groups are made inside these. */
export const isFreeCustomGroup = (group: CanvasGroup | undefined): group is CanvasGroup =>
    !!group && group.type !== "series" && !isGridGroup(group);

/** Any custom group, free or grid: Move to group can target either. */
export const isPlaceableGroup = (group: CanvasGroup | undefined): group is CanvasGroup =>
    !!group && group.type !== "series";

const isSeriesGame = (tree: CanvasTree, item: SelectionItem) =>
    item.kind === "draft" && groupOf(tree, parentOfItem(tree, item))?.type === "series";

/** Items whose ancestor group is not itself selected (they ride along with it). */
const rootsOf = (tree: CanvasTree, items: readonly SelectionItem[]): SelectionItem[] => {
    const selectedGroups = new Set(
        items.filter((i) => i.kind === "group").map((i) => i.id)
    );
    return items.filter((item) => {
        let parent = parentOfItem(tree, item);
        const seen = new Set<string>();
        while (parent && !seen.has(parent)) {
            if (selectedGroups.has(parent)) return false;
            seen.add(parent);
            parent = groupOf(tree, parent)?.parent_group_id ?? null;
        }
        return true;
    });
};

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

export type BulkDeleteCounts = {
    drafts: number;
    groups: number;
    annotations: number;
    pools: number;
};

export type BulkDeleteSummary = {
    counts: BulkDeleteCounts;
    /** Drafts/notes/subgroups inside the selected groups (for the keep/delete choice). */
    groupContents: number;
};

export type BulkDeletePlan = {
    /** In request order: deepest first, so a kept group's promotions don't churn. */
    groups: string[];
    /** Draft.id values. */
    drafts: string[];
    annotations: string[];
    pools: string[];
    /** Series games that can't be deleted on their own (the server refuses). */
    skippedSeriesGames: number;
};

export const summarizeBulkDelete = (
    tree: CanvasTree,
    items: readonly SelectionItem[]
): BulkDeleteSummary => {
    const counts: BulkDeleteCounts = { drafts: 0, groups: 0, annotations: 0, pools: 0 };
    for (const item of items) {
        if (item.kind === "draft") counts.drafts++;
        else if (item.kind === "group") counts.groups++;
        else if (item.kind === "annotation") counts.annotations++;
        else counts.pools++;
    }
    const roots = rootsOf(tree, items).filter((i) => i.kind === "group");
    const contained = new Set<string>();
    for (const { id } of roots) {
        for (const g of descendantGroupsOf(tree, id)) contained.add(g.id);
        contained.add(id);
    }
    const groupContents =
        tree.drafts.filter((d) => d.group_id && contained.has(d.group_id)).length +
        tree.annotations.filter((a) => a.group_id && contained.has(a.group_id)).length +
        tree.groups.filter(
            (g) => contained.has(g.id) && !roots.some((r) => r.id === g.id)
        ).length;
    return { counts, groupContents };
};

export const planBulkDelete = (
    tree: CanvasTree,
    items: readonly SelectionItem[],
    keepContents: boolean
): BulkDeletePlan => {
    const selectedGroupIds = items.filter((i) => i.kind === "group").map((i) => i.id);
    // With contents, a selected group's subtree goes with it: only top-most
    // selected groups are requested, and anything inside them is skipped.
    const groups = keepContents
        ? selectedGroupIds
        : rootsOf(tree, items)
              .filter((i) => i.kind === "group")
              .map((i) => i.id);
    const removed = new Set<string>();
    if (!keepContents) {
        for (const id of groups) {
            removed.add(id);
            for (const g of descendantGroupsOf(tree, id)) removed.add(g.id);
        }
    }
    const depth = (id: string) => ancestorsOf(tree, id).length;
    groups.sort((a, b) => depth(b) - depth(a));

    const inRemoved = (item: SelectionItem) => {
        let parent = parentOfItem(tree, item);
        const seen = new Set<string>();
        while (parent && !seen.has(parent)) {
            if (removed.has(parent)) return true;
            seen.add(parent);
            parent = groupOf(tree, parent)?.parent_group_id ?? null;
        }
        return false;
    };
    const deletedGroupIds = new Set(groups);

    const drafts: string[] = [];
    const annotations: string[] = [];
    const pools: string[] = [];
    let skippedSeriesGames = 0;
    for (const item of items) {
        if (item.kind === "group") continue;
        if (item.kind === "pool") {
            pools.push(item.id);
            continue;
        }
        if (inRemoved(item)) continue;
        if (item.kind === "draft") {
            const parent = parentOfItem(tree, item);
            // A game leaves its series only when that series is being removed
            // (kept contents) earlier in the same batch.
            if (
                groupOf(tree, parent)?.type === "series" &&
                !(parent && deletedGroupIds.has(parent))
            ) {
                skippedSeriesGames++;
                continue;
            }
            drafts.push(item.id);
        } else annotations.push(item.id);
    }
    return { groups, drafts, annotations, pools, skippedSeriesGames };
};

// ---------------------------------------------------------------------------
// Reparent: group selection / move to group
// ---------------------------------------------------------------------------

export type ReparentPlan = {
    positions: {
        draft_id: string;
        positionX: number;
        positionY: number;
        group_id: string;
    }[];
    annotations: { id: string; positionX: number; positionY: number; group_id: string }[];
    /** Absolute world; `parentId` set on every entry. */
    groups: { id: string; positionX: number; positionY: number; parentId: string }[];
    /** Per moved group, the world delta its subtree takes (for the optimistic store write). */
    groupDeltas: { id: string; dx: number; dy: number }[];
    /** Containers whose contents changed (old parents), to refit after the write. */
    previousParents: string[];
    /** Items left out: pools, series games, items already in the target. */
    skipped: number;
};

type RectOf = (item: SelectionItem) => WorldRect | null;

/** What a grouping action can carry: no pools (top-level only), no series games. */
const reparentable = (tree: CanvasTree, items: readonly SelectionItem[]) => {
    const roots = rootsOf(tree, items);
    const movable = roots.filter((i) => i.kind !== "pool" && !isSeriesGame(tree, i));
    return { movable, skipped: roots.length - movable.length };
};

const buildReparent = (
    tree: CanvasTree,
    movable: readonly SelectionItem[],
    rects: Map<SelectionItem, WorldRect>,
    parent: { id: string; positionX: number; positionY: number },
    delta: { x: number; y: number },
    skipped: number
): ReparentPlan => {
    const plan: ReparentPlan = {
        positions: [],
        annotations: [],
        groups: [],
        groupDeltas: [],
        previousParents: [],
        skipped
    };
    const previous = new Set<string>();
    for (const item of movable) {
        const rect = rects.get(item);
        if (!rect) continue;
        const from = parentOfItem(tree, item);
        if (from) previous.add(from);
        const worldX = rect.x + delta.x;
        const worldY = rect.y + delta.y;
        if (item.kind === "group") {
            const row = groupOf(tree, item.id);
            if (!row) continue;
            plan.groups.push({
                id: item.id,
                positionX: row.positionX + delta.x,
                positionY: row.positionY + delta.y,
                parentId: parent.id
            });
            plan.groupDeltas.push({ id: item.id, dx: delta.x, dy: delta.y });
        } else if (item.kind === "draft") {
            plan.positions.push({
                draft_id: item.id,
                positionX: worldX - parent.positionX,
                positionY: worldY - parent.positionY,
                group_id: parent.id
            });
        } else {
            plan.annotations.push({
                id: item.id,
                positionX: worldX - parent.positionX,
                positionY: worldY - parent.positionY,
                group_id: parent.id
            });
        }
    }
    previous.delete(parent.id);
    plan.previousParents = [...previous];
    return plan;
};

const collectRects = (movable: readonly SelectionItem[], rectOf: RectOf) => {
    const rects = new Map<SelectionItem, WorldRect>();
    for (const item of movable) {
        const rect = rectOf(item);
        if (rect) rects.set(item, rect);
    }
    return rects;
};

export type GroupSelectionPlan = {
    /** Parent of the new group: the items' shared free parent, else top level. */
    parentId: string | null;
    rect: WorldRect;
    /** Build the reparent once the server has assigned the new group's id. */
    reparent: (newGroupId: string) => ReparentPlan;
};

/** Wrap the selection in a new group drawn around it. Items don't move. */
export const planGroupSelection = (
    tree: CanvasTree,
    items: readonly SelectionItem[],
    rectOf: RectOf
): GroupSelectionPlan | { rejection: string } => {
    const { movable, skipped } = reparentable(tree, items);
    if (movable.length === 0) return { rejection: "Nothing here can be grouped" };
    const rects = collectRects(movable, rectOf);
    const union = unionRect([...rects.values()]);
    if (!union) return { rejection: "Nothing here can be grouped" };

    // A grid places its own members; pulling some out into an overlapping
    // top-level group is never what was meant.
    if (
        movable.some((i) => {
            const parent = groupOf(tree, parentOfItem(tree, i));
            return !!parent && isGridGroup(parent);
        })
    )
        return {
            rejection: "Items in a grid group can't be grouped. Drag them out first"
        };

    const parents = new Set(movable.map((i) => parentOfItem(tree, i)));
    const shared = parents.size === 1 ? [...parents][0] : null;
    const parent = shared ? groupOf(tree, shared) : undefined;
    const parentId = isFreeCustomGroup(parent) ? parent.id : null;

    const rect: WorldRect = {
        x: union.x - BULK_GROUP_PADDING,
        y: union.y - BULK_GROUP_PADDING - FREE_GROUP_CONTENT_INSET,
        width: union.width + 2 * BULK_GROUP_PADDING,
        height: union.height + 2 * BULK_GROUP_PADDING + FREE_GROUP_CONTENT_INSET
    };
    // Nested: keep the new group inside its parent's content box. A parent
    // only grows right/down, so a child poking above or left of it would stay
    // outside for good; shift the new group and its items in instead.
    const shift = { x: 0, y: 0 };
    if (parentId && parent) {
        const minX = parent.positionX + GROUP_BORDER_WIDTH;
        const minY = parent.positionY + FREE_GROUP_CONTENT_INSET;
        shift.x = Math.max(0, minX - rect.x);
        shift.y = Math.max(0, minY - rect.y);
        rect.x += shift.x;
        rect.y += shift.y;
    }

    // Depth/cycle check against the tree the create would produce.
    const NEW = "__new_group__";
    const withNew: CanvasTree = {
        ...tree,
        groups: [
            ...tree.groups,
            {
                id: NEW,
                canvas_id: "",
                name: "",
                type: "custom",
                positionX: rect.x,
                positionY: rect.y,
                parent_group_id: parentId,
                metadata: {}
            } as CanvasGroup
        ]
    };
    for (const item of movable) {
        if (item.kind !== "group") continue;
        const rejection = parentageRejection(withNew, item.id, NEW);
        if (rejection) return { rejection };
    }

    return {
        parentId,
        rect,
        reparent: (newGroupId) =>
            buildReparent(
                tree,
                movable,
                rects,
                { id: newGroupId, positionX: rect.x, positionY: rect.y },
                shift,
                skipped
            )
    };
};

/** Groups the selection can be moved into, in display order. */
export const moveTargetsFor = (
    tree: CanvasTree,
    items: readonly SelectionItem[]
): CanvasGroup[] => {
    const { movable } = reparentable(tree, items);
    if (movable.length === 0) return [];
    const excluded = new Set<string>();
    for (const item of movable) {
        if (item.kind !== "group") continue;
        excluded.add(item.id);
        for (const g of descendantGroupsOf(tree, item.id)) excluded.add(g.id);
    }
    return tree.groups
        .filter(
            (g) =>
                isPlaceableGroup(g) &&
                !excluded.has(g.id) &&
                // Somewhere for at least one item to go.
                movable.some((i) => parentOfItem(tree, i) !== g.id) &&
                movable.every(
                    (i) => i.kind !== "group" || !parentageRejection(tree, i.id, g.id)
                )
        )
        .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
};

/**
 * The checks every Move to group runs, and the items it carries. A grid target
 * uses this directly: the grid lays its members out itself, so the caller only
 * needs which items enter, in reading order.
 */
export const planMoveIntoGrid = (
    tree: CanvasTree,
    items: readonly SelectionItem[],
    targetId: string,
    rectOf?: RectOf
): { movable: SelectionItem[]; skipped: number } | { rejection: string } => {
    const target = groupOf(tree, targetId);
    if (!target) return { rejection: "That group is no longer on the canvas" };
    if (!isPlaceableGroup(target))
        return { rejection: "Items can't be moved into a series" };
    const reparent = reparentable(tree, items);
    // Already inside the target: leave them where they are.
    const movable = reparent.movable.filter((i) => parentOfItem(tree, i) !== targetId);
    const skipped = reparent.skipped + (reparent.movable.length - movable.length);
    if (movable.length === 0) return { rejection: "Already in that group" };
    for (const item of movable) {
        if (item.kind !== "group") continue;
        const rejection = parentageRejection(tree, item.id, targetId);
        if (rejection) return { rejection };
    }
    if (rectOf) {
        const at = (item: SelectionItem) => rectOf(item) ?? { x: 0, y: 0 };
        movable.sort((a, b) => at(a).y - at(b).y || at(a).x - at(b).x);
    }
    return { movable, skipped };
};

/**
 * Move the selection into `targetId`, keeping its layout: the block lands
 * below the target's existing contents (or at its content origin when empty).
 * The caller refits the target and the previous parents afterwards.
 */
export const planMoveToGroup = (
    tree: CanvasTree,
    items: readonly SelectionItem[],
    targetId: string,
    rectOf: RectOf
): ReparentPlan | { rejection: string } => {
    const target = groupOf(tree, targetId);
    if (!isFreeCustomGroup(target))
        return { rejection: "Items can only be moved into a free group" };
    const checked = planMoveIntoGrid(tree, items, targetId);
    if ("rejection" in checked) return checked;
    const { movable, skipped } = checked;
    const rects = collectRects(movable, rectOf);
    const union = unionRect([...rects.values()]);
    if (!union) return { rejection: "Nothing here can be moved" };

    const movingIds = new Set(movable.map((i) => `${i.kind}:${i.id}`));
    const existing: WorldRect[] = [];
    const children: SelectionItem[] = [
        ...tree.drafts
            .filter((d) => d.group_id === targetId)
            .map((d) => ({ kind: "draft" as const, id: d.draft_id })),
        ...tree.annotations
            .filter((a) => a.group_id === targetId)
            .map((a) => ({ kind: "annotation" as const, id: a.id })),
        ...tree.groups
            .filter((g) => g.parent_group_id === targetId)
            .map((g) => ({ kind: "group" as const, id: g.id }))
    ];
    for (const child of children) {
        if (movingIds.has(`${child.kind}:${child.id}`)) continue;
        const rect = rectOf(child);
        if (rect) existing.push(rect);
    }
    const contents = unionRect(existing);
    const left = contents
        ? contents.x
        : target.positionX + GROUP_BORDER_WIDTH + BULK_GROUP_PADDING;
    const top = contents
        ? contents.y + contents.height + BULK_GROUP_PADDING
        : target.positionY + FREE_GROUP_CONTENT_INSET + BULK_GROUP_PADDING;
    const delta = { x: left - union.x, y: top - union.y };
    return buildReparent(tree, movable, rects, target, delta, skipped);
};

// ---------------------------------------------------------------------------
// Multi-select drop

/**
 * Where each root of a multi-select drop lands: the deepest custom group under
 * its centre (paint order, topmost wins), or null for the top level. Groups
 * travelling with the drop can't receive anything, a group that may not nest
 * in its target stays in its current parent, and pools are always top level.
 * Series aren't custom, so a drop onto one falls through to what holds it.
 */
export const resolveDropTargets = (
    tree: CanvasTree,
    roots: readonly SelectionItem[],
    rectOf: RectOf,
    paintOrder: readonly CanvasGroup[]
): Map<SelectionItem, string | null> => {
    const moving = new Set<string>();
    for (const item of roots) {
        if (item.kind !== "group") continue;
        moving.add(item.id);
        for (const g of descendantGroupsOf(tree, item.id)) moving.add(g.id);
    }
    const targets = new Map<SelectionItem, string | null>();
    for (const item of roots) {
        const parentId = parentOfItem(tree, item);
        const rect = item.kind === "pool" ? null : rectOf(item);
        if (!rect) {
            targets.set(item, parentId);
            continue;
        }
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        let target: string | null = null;
        for (const g of paintOrder)
            if (g.type === "custom" && !moving.has(g.id) && isPointInGroup(cx, cy, g))
                target = g.id;
        if (
            item.kind === "group" &&
            target !== parentId &&
            parentageRejection(tree, item.id, target)
        )
            target = parentId;
        targets.set(item, target);
    }
    return targets;
};
