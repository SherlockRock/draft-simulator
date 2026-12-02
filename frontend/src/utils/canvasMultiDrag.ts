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
};

export type MultiDragFrame = {
    drafts: { id: string; positionX: number; positionY: number }[];
    groups: { id: string; frameDx: number; frameDy: number }[];
};

export type MultiDragCommitPayload = {
    positions: { draft_id: string; positionX: number; positionY: number }[];
    groups: { id: string; positionX: number; positionY: number }[];
};

export type MultiDragRelayPayload = {
    drafts: { draftId: string; positionX: number; positionY: number }[];
    groups: { groupId: string; positionX: number; positionY: number }[];
};

/** Snapshot movable roots and their world positions at the start of a drag. */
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
 * already written. Drafts get absolute positions. Group subtree writes need only
 * the increment since the previous frame, because their descendants already moved.
 */
export const frameUpdate = (
    plan: MultiDragPlan,
    delta: WorldPoint,
    applied: WorldPoint
): MultiDragFrame => {
    const drafts: MultiDragFrame["drafts"] = [];
    const groups: MultiDragFrame["groups"] = [];
    for (const { item, originX, originY } of plan.items) {
        if (item.kind === "draft") {
            drafts.push({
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
    return { drafts, groups };
};

/**
 * Read current positions at release, skipping roots deleted during the gesture.
 * Draft lookups use Draft.id; PUT rows use the returned draft_id. Explicit fields
 * keep group_id and parentId out of the payload, so a multi-drop never reparents.
 */
export const commitPayload = (
    plan: MultiDragPlan,
    current: MultiDragCurrent
): MultiDragCommitPayload => {
    const positions: MultiDragCommitPayload["positions"] = [];
    const groups: MultiDragCommitPayload["groups"] = [];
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
        } else {
            const group = current.group(item.id);
            if (group) {
                groups.push({
                    id: item.id,
                    positionX: group.positionX,
                    positionY: group.positionY
                });
            }
        }
    }
    return { positions, groups };
};

/** Batch live positions of moved roots; the receiver fans group subtrees out. */
export const relayPayload = (
    plan: MultiDragPlan,
    current: MultiDragCurrent
): MultiDragRelayPayload => {
    const drafts: MultiDragRelayPayload["drafts"] = [];
    const groups: MultiDragRelayPayload["groups"] = [];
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
        } else {
            const group = current.group(item.id);
            if (group) {
                groups.push({
                    groupId: item.id,
                    positionX: group.positionX,
                    positionY: group.positionY
                });
            }
        }
    }
    return { drafts, groups };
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
