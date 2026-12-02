/**
 * Pure canvas selection model for cards and groups. Draft ids are `Draft.id`
 * (the card's `data-draft-id`), and group ids are the group's `id`.
 * Annotations and pools keep their own single-item selection.
 */

export type SelectionKind = "draft" | "group";

export type SelectionItem = { kind: SelectionKind; id: string };

export type CanvasSelection = {
    drafts: ReadonlySet<string>;
    groups: ReadonlySet<string>;
};

export type WorldRect = { x: number; y: number; width: number; height: number };

export type WorldPoint = { x: number; y: number };

export const EMPTY_SELECTION: CanvasSelection = {
    drafts: new Set<string>(),
    groups: new Set<string>()
};

export const selectionSize = (selection: CanvasSelection): number =>
    selection.drafts.size + selection.groups.size;

export const isItemSelected = (
    selection: CanvasSelection,
    item: SelectionItem
): boolean =>
    item.kind === "draft" ? selection.drafts.has(item.id) : selection.groups.has(item.id);

/** Groups precede drafts; insertion order within each kind is preserved. */
export const selectionItems = (selection: CanvasSelection): SelectionItem[] => [
    ...[...selection.groups].map((id): SelectionItem => ({ kind: "group", id })),
    ...[...selection.drafts].map((id): SelectionItem => ({ kind: "draft", id }))
];

export const selectionOf = (items: readonly SelectionItem[]): CanvasSelection => ({
    drafts: new Set(items.filter((i) => i.kind === "draft").map((i) => i.id)),
    groups: new Set(items.filter((i) => i.kind === "group").map((i) => i.id))
});

export const selectOnly = (item: SelectionItem): CanvasSelection => selectionOf([item]);

/** Shift+click: add when absent, remove when present. */
export const toggleItem = (
    selection: CanvasSelection,
    item: SelectionItem
): CanvasSelection => {
    const items = selectionItems(selection);
    return isItemSelected(selection, item)
        ? selectionOf(items.filter((i) => !(i.kind === item.kind && i.id === item.id)))
        : selectionOf([...items, item]);
};

export const addItems = (
    selection: CanvasSelection,
    items: readonly SelectionItem[]
): CanvasSelection => selectionOf([...selectionItems(selection), ...items]);

/** Drop deleted ids, preserving object identity when nothing was dropped. */
export const pruneMissing = (
    selection: CanvasSelection,
    hasDraft: (id: string) => boolean,
    hasGroup: (id: string) => boolean
): CanvasSelection => {
    const drafts = [...selection.drafts].filter(hasDraft);
    const groups = [...selection.groups].filter(hasGroup);
    if (
        drafts.length === selection.drafts.size &&
        groups.length === selection.groups.size
    ) {
        return selection;
    }
    return { drafts: new Set(drafts), groups: new Set(groups) };
};

export const sameSelection = (a: CanvasSelection, b: CanvasSelection): boolean =>
    a.drafts.size === b.drafts.size &&
    a.groups.size === b.groups.size &&
    [...a.drafts].every((id) => b.drafts.has(id)) &&
    [...a.groups].every((id) => b.groups.has(id));

/** The rect spanned by two corners, whichever way the drag went. */
export const rectFromCorners = (a: WorldPoint, b: WorldPoint): WorldRect => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y)
});

/** Edge and corner contact count, including a zero-width/height marquee. */
export const rectsIntersect = (a: WorldRect, b: WorldRect): boolean =>
    a.x <= b.x + b.width &&
    b.x <= a.x + a.width &&
    a.y <= b.y + b.height &&
    b.y <= a.y + a.height;

export const unionRect = (rects: readonly WorldRect[]): WorldRect | null => {
    if (rects.length === 0) return null;
    const left = Math.min(...rects.map((r) => r.x));
    const top = Math.min(...rects.map((r) => r.y));
    const right = Math.max(...rects.map((r) => r.x + r.width));
    const bottom = Math.max(...rects.map((r) => r.y + r.height));
    return { x: left, y: top, width: right - left, height: bottom - top };
};

/** Candidates are already scoped to the marquee's container by the caller. */
export const marqueeHits = (
    candidates: readonly { item: SelectionItem; rect: WorldRect }[],
    marquee: WorldRect
): SelectionItem[] =>
    candidates.filter((c) => rectsIntersect(c.rect, marquee)).map((c) => c.item);

/**
 * Selected descendants ride with a selected ancestor, avoiding a double delta.
 * Pinned items (series games and direct grid members) cannot move independently;
 * their container can still move with its subtree when selected.
 */
export const movableRoots = (
    selection: CanvasSelection,
    ancestorGroupIds: (item: SelectionItem) => readonly string[],
    isPinned: (item: SelectionItem) => boolean
): SelectionItem[] =>
    selectionItems(selection).filter(
        (item) =>
            !isPinned(item) &&
            !ancestorGroupIds(item).some((groupId) => selection.groups.has(groupId))
    );

/** Pointer distance is measured in screen pixels, with an inclusive threshold. */
export const exceedsDragThreshold = (
    start: WorldPoint,
    current: WorldPoint,
    thresholdPx: number
): boolean => {
    const dx = current.x - start.x;
    const dy = current.y - start.y;
    return dx * dx + dy * dy >= thresholdPx * thresholdPx;
};
