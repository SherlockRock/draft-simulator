import {
    movableRoots,
    type CanvasSelection,
    type SelectionItem,
    type WorldPoint
} from "./canvasSelection";

export type MultiDragPlan = {
    items: readonly { item: SelectionItem; originX: number; originY: number }[];
};

export type MultiDragDeps = {
    ancestorGroupIds: (item: SelectionItem) => readonly string[];
    isPinned: (item: SelectionItem) => boolean;
    originOf: (item: SelectionItem) => WorldPoint | null;
};

export type MultiDragCurrent = {
    draft: (
        id: string
    ) => { draft_id: string; positionX: number; positionY: number } | null;
    group: (id: string) => { positionX: number; positionY: number } | null;
    // Optional until the R1 hook is wired to the new kinds. No lookup means no rows.
    annotation?: (id: string) => { positionX: number; positionY: number } | null;
    pool?: (id: string) => { positionX: number; positionY: number } | null;
};

export type MultiDragFrame = {
    drafts: { id: string; positionX: number; positionY: number }[];
    groups: { id: string; frameDx: number; frameDy: number }[];
    annotations: { id: string; positionX: number; positionY: number }[];
    pools: { id: string; positionX: number; positionY: number }[];
};

export type MultiDragCommitPayload = {
    positions: { draft_id: string; positionX: number; positionY: number }[];
    groups: { id: string; positionX: number; positionY: number }[];
    annotations?: { id: string; positionX: number; positionY: number }[];
    pools?: { id: string; positionX: number; positionY: number }[];
};

export type MultiDragRelayPayload = {
    drafts: { draftId: string; positionX: number; positionY: number }[];
    groups: { groupId: string; positionX: number; positionY: number }[];
    annotations?: { annotationId: string; positionX: number; positionY: number }[];
    pools?: { placementId: string; positionX: number; positionY: number }[];
};

/** Snapshot movable roots in stored coordinates (group-relative for grouped notes). */
export const planMultiDrag = (
    selection: CanvasSelection,
    deps: MultiDragDeps
): MultiDragPlan => {
    const items: MultiDragPlan["items"][number][] = [];
    for (const item of movableRoots(selection, deps.ancestorGroupIds, deps.isPinned)) {
        const origin = deps.originOf(item);
        if (origin) items.push({ item, originX: origin.x, originY: origin.y });
    }
    return { items };
};

/**
 * `delta` is the total world displacement from the press; `applied` is the total
 * already written. Drafts, annotations and pools get absolute stored positions.
 * Group subtree writes need only
 * the increment since the previous frame, because their descendants already moved.
 */
export const frameUpdate = (
    plan: MultiDragPlan,
    delta: WorldPoint,
    applied: WorldPoint
): MultiDragFrame => {
    const drafts: MultiDragFrame["drafts"] = [];
    const groups: MultiDragFrame["groups"] = [];
    const annotations: MultiDragFrame["annotations"] = [];
    const pools: MultiDragFrame["pools"] = [];
    for (const { item, originX, originY } of plan.items) {
        if (item.kind !== "group") {
            const rows =
                item.kind === "draft"
                    ? drafts
                    : item.kind === "annotation"
                      ? annotations
                      : pools;
            rows.push({
                id: item.id,
                positionX: originX + delta.x,
                positionY: originY + delta.y
            });
        } else {
            groups.push({
                id: item.id,
                frameDx: delta.x - applied.x,
                frameDy: delta.y - applied.y
            });
        }
    }
    return { drafts, groups, annotations, pools };
};

/**
 * Read current positions at release, skipping roots deleted during the gesture.
 * Draft lookups use Draft.id; PUT rows use the returned draft_id. Explicit fields
 * keep group_id and parentId out of the payload, so a multi-drop never reparents.
 * New arrays are included when their lookup is supplied; R1 callers retain their
 * original payload shape until wiring supplies the annotation/pool lookups.
 */
export const commitPayload = (
    plan: MultiDragPlan,
    current: MultiDragCurrent
): MultiDragCommitPayload => {
    const positions: MultiDragCommitPayload["positions"] = [];
    const groups: MultiDragCommitPayload["groups"] = [];
    const annotations: NonNullable<MultiDragCommitPayload["annotations"]> = [];
    const pools: NonNullable<MultiDragCommitPayload["pools"]> = [];
    for (const { item } of plan.items) {
        if (item.kind === "draft") {
            const draft = current.draft(item.id);
            if (draft) {
                positions.push({
                    draft_id: draft.draft_id,
                    positionX: draft.positionX,
                    positionY: draft.positionY
                });
            }
        } else if (item.kind === "group") {
            const group = current.group(item.id);
            if (group) {
                groups.push({
                    id: item.id,
                    positionX: group.positionX,
                    positionY: group.positionY
                });
            }
        } else {
            const row = current[item.kind]?.(item.id);
            if (row) {
                (item.kind === "annotation" ? annotations : pools).push({
                    id: item.id,
                    positionX: row.positionX,
                    positionY: row.positionY
                });
            }
        }
    }
    return {
        positions,
        groups,
        ...(current.annotation ? { annotations } : {}),
        ...(current.pool ? { pools } : {})
    };
};

/** Batch live positions of moved roots; the receiver fans group subtrees out. */
export const relayPayload = (
    plan: MultiDragPlan,
    current: MultiDragCurrent
): MultiDragRelayPayload => {
    const drafts: MultiDragRelayPayload["drafts"] = [];
    const groups: MultiDragRelayPayload["groups"] = [];
    const annotations: NonNullable<MultiDragRelayPayload["annotations"]> = [];
    const pools: NonNullable<MultiDragRelayPayload["pools"]> = [];
    for (const { item } of plan.items) {
        if (item.kind === "draft") {
            const draft = current.draft(item.id);
            if (draft) {
                drafts.push({
                    draftId: item.id,
                    positionX: draft.positionX,
                    positionY: draft.positionY
                });
            }
        } else if (item.kind === "group") {
            const group = current.group(item.id);
            if (group) {
                groups.push({
                    groupId: item.id,
                    positionX: group.positionX,
                    positionY: group.positionY
                });
            }
        } else if (item.kind === "annotation") {
            const row = current.annotation?.(item.id);
            if (row)
                annotations.push({
                    annotationId: item.id,
                    positionX: row.positionX,
                    positionY: row.positionY
                });
        } else {
            const row = current.pool?.(item.id);
            if (row)
                pools.push({
                    placementId: item.id,
                    positionX: row.positionX,
                    positionY: row.positionY
                });
        }
    }
    return {
        drafts,
        groups,
        ...(current.annotation ? { annotations } : {}),
        ...(current.pool ? { pools } : {})
    };
};

/** Immediate parents to resync after commit, once per container. */
export const parentsToRefit = (
    plan: MultiDragPlan,
    parentOf: (item: SelectionItem) => string | null
): string[] => {
    const parents = new Set<string>();
    for (const { item } of plan.items) {
        const parent = parentOf(item);
        if (parent !== null) parents.add(parent);
    }
    return [...parents];
};
