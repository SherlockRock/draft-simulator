import { batch } from "solid-js";
import type { SetStoreFunction } from "solid-js/store";
import type {
    CanvasAnnotation,
    CanvasDraft,
    CanvasDraftUpdated,
    CanvasGroup,
    CanvasGroupUpdated,
    CanvasMetaUpdated,
    CanvasPoolPlacement,
    CanvasResponse,
    DraftPositionsUpdated,
    GroupResized
} from "./schemas";

/**
 * Pure appliers for the narrow canvas delta events (`canvasMetaUpdated`,
 * `canvasDraftUpdated`, `canvasGroupUpdated`). They replace the full
 * `canvasUpdate` snapshot for single-row edits, so they must leave the cached
 * canvas exactly as that snapshot would have — for the rows they touch — and
 * every other row untouched (same object reference, so `<For>` keeps its DOM).
 *
 * Every delta value is absolute, so applying one twice is a no-op: the sender
 * receives its own broadcast on top of its optimistic write.
 */

/**
 * Drop keys whose value is `undefined`. A delta's `null` is a real value
 * (ungroup, inherit a team name, clear a winner); `undefined` never is, and a
 * shallow store merge would otherwise write it over the stored field.
 */
export function definedOnly<T extends object>(patch: T): Partial<T> {
    const out: Partial<T> = {};
    let key: Extract<keyof T, string>;
    for (key in patch) {
        if (patch[key] !== undefined) out[key] = patch[key];
    }
    return out;
}

export type CanvasGroupDelta = CanvasGroupUpdated["group"];

export type CanvasDraftDeltaPatch = {
    placement: Partial<CanvasDraftUpdated["placement"]>;
    draft: Partial<CanvasDraftUpdated["draft"]>;
};

/** The store/caches patch a `canvasDraftUpdated` event describes. */
export function canvasDraftDeltaPatch(delta: CanvasDraftUpdated): CanvasDraftDeltaPatch {
    return {
        placement: definedOnly(delta.placement),
        draft: definedOnly(delta.draft)
    };
}

/** Apply a `canvasDraftUpdated` delta to a drafts array (the cached canvas). */
export function applyCanvasDraftDelta(
    drafts: CanvasDraft[],
    delta: CanvasDraftUpdated
): CanvasDraft[] {
    const { placement, draft } = canvasDraftDeltaPatch(delta);
    const hasDraftFields = Object.keys(draft).length > 0;
    return drafts.map((cd) =>
        cd.Draft.id === delta.draftId
            ? {
                  ...cd,
                  ...placement,
                  Draft: hasDraftFields ? { ...cd.Draft, ...draft } : cd.Draft
              }
            : cd
    );
}

/**
 * Apply a `canvasGroupUpdated` delta to a groups array: the written columns
 * are merged over the stored row (`metadata` is a whole object, so a cleared
 * metadata field disappears). A Group this client does not hold is ignored:
 * it was created by an event this client missed, and the reconnect resync —
 * not a single-row delta — is what restores it.
 */
export function applyCanvasGroupDelta(
    groups: CanvasGroup[],
    group: CanvasGroupDelta
): CanvasGroup[] {
    const patch = definedOnly(group);
    return groups.map((g) => (g.id === group.id ? { ...g, ...patch } : g));
}

/** Apply a `canvasMetaUpdated` delta to the cached canvas. */
export function applyCanvasMetaDelta(
    canvas: CanvasResponse,
    delta: CanvasMetaUpdated
): CanvasResponse {
    return {
        ...canvas,
        ...definedOnly({
            name: delta.name,
            description: delta.description,
            icon: delta.icon,
            cardLayout: delta.cardLayout
        })
    };
}

/**
 * Write a `canvasDraftUpdated` delta into the live Cards store, in place: the
 * matched row keeps its proxy identity (no `<For>` DOM churn) and only the
 * delta's keys change.
 */
export function patchCanvasDraftStore(
    setDrafts: SetStoreFunction<CanvasDraft[]>,
    delta: CanvasDraftUpdated
): void {
    const { placement, draft } = canvasDraftDeltaPatch(delta);
    const matches = (cd: CanvasDraft) => cd.Draft.id === delta.draftId;
    if (Object.keys(placement).length > 0) setDrafts(matches, placement);
    if (Object.keys(draft).length > 0) setDrafts(matches, "Draft", draft);
}

/**
 * Write a `canvasGroupUpdated` delta into the live Groups store, in place.
 * The top-level merge assigns nested values whole, so `metadata` (always the
 * full merged object on the wire) drops a cleared field, and an unlinked Team
 * arrives as `null`.
 */
export function patchCanvasGroupStore(
    setGroups: SetStoreFunction<CanvasGroup[]>,
    group: CanvasGroupDelta
): void {
    setGroups((g) => g.id === group.id, definedOnly(group));
}

/** What `applyPositionsCommit` writes into, and the receiver's drag state. */
export type PositionsCommitTarget = {
    setCanvasDrafts: SetStoreFunction<CanvasDraft[]>;
    setAnnotations: SetStoreFunction<CanvasAnnotation[]>;
    setCanvasGroups: SetStoreFunction<CanvasGroup[]>;
    setCanvasPools: SetStoreFunction<CanvasPoolPlacement[]>;
    /** A node is settled again (the commit that ends a remote drag). */
    clearRelayedDrag: (id: string) => void;
    /** True while THIS client is dragging that Group / pool itself. */
    isDraggingGroup: (groupId: string) => boolean;
    isDraggingPool: (placementId: string) => boolean;
};

/**
 * Apply one committed move (`draftPositionsUpdated`, PUT /draft-positions) to
 * the live stores, all of it at once: ONE version describes the whole commit,
 * so its Group, Card, note and pool parts must land together. They used to be
 * separate unversioned packets (groupMoved, draftPositionsUpdated,
 * poolMoved), which is how a snapshot read before the commit could overwrite
 * part of it.
 *
 * Inside one `batch`, so no effect sees a half-applied move. Groups still go
 * FIRST: under ADR-0006 a Card's world position is container + relative
 * offset, so a Card applied before its Group would read the old container.
 * Group entries are absolute row-setters for every written row (descendants
 * included), so they are never fanned out over a subtree. A Group or pool this
 * client is dragging right now keeps its local position (the same self-drag
 * guard the old per-row events had); Cards and notes never had one.
 */
export function applyPositionsCommit(
    target: PositionsCommitTarget,
    data: DraftPositionsUpdated
): void {
    batch(() => {
        for (const entry of data.groups) {
            if (target.isDraggingGroup(entry.groupId)) continue;
            target.clearRelayedDrag(entry.groupId);
            target.setCanvasGroups((g) => g.id === entry.groupId, {
                positionX: entry.positionX,
                positionY: entry.positionY,
                // Key PRESENCE: the server sends `parentId` only when the
                // commit changed parentage; `null` is a move to top level.
                ...(Object.prototype.hasOwnProperty.call(entry, "parentId")
                    ? { parent_group_id: entry.parentId ?? null }
                    : {})
            });
        }
        for (const p of data.positions) {
            target.clearRelayedDrag(p.draft_id);
            // `draft_id` names the CanvasDraft row (the Card's placement).
            target.setCanvasDrafts((cd) => cd.draft_id === p.draft_id, {
                positionX: p.positionX,
                positionY: p.positionY,
                ...(p.group_id !== undefined ? { group_id: p.group_id } : {})
            });
        }
        for (const entry of data.annotations) {
            target.clearRelayedDrag(entry.id);
            target.setAnnotations((a) => a.id === entry.id, {
                positionX: entry.positionX,
                positionY: entry.positionY,
                ...(Object.prototype.hasOwnProperty.call(entry, "group_id")
                    ? { group_id: entry.group_id ?? null }
                    : {})
            });
        }
        for (const pool of data.pools) {
            if (target.isDraggingPool(pool.placementId)) continue;
            target.setCanvasPools((p) => p.id === pool.placementId, {
                positionX: pool.positionX,
                positionY: pool.positionY
            });
        }
        const group = data.group;
        if (group) {
            // The standalone Group the commit resized / re-laid out: settled.
            target.clearRelayedDrag(group.id);
            target.setCanvasGroups((g) => g.id === group.id, group);
        }
    });
}

export type GroupResizedTarget = {
    canvasGroups: readonly CanvasGroup[];
    setCanvasGroups: SetStoreFunction<CanvasGroup[]>;
    setCanvasDrafts: SetStoreFunction<CanvasDraft[]>;
    /** A node is settled again (a commit ends a remote drag). */
    clearRelayedDrag: (id: string) => void;
};

/**
 * `groupResized`: a live resize frame (no version) or the committed resize
 * (PUT /group, versioned).
 *
 * A left-edge resize moves the frame's edge, not world space, so the Cards in
 * it (relative to their container, ADR-0006) must shift by the opposite of
 * the edge delta to stay put. Only the LIVE frame derives that shift. The
 * committed resize writes the frame alone: the editor persists each child
 * Card's rebased position itself (PUT …/draft/:id), and those commits
 * broadcast absolute positions under their own versions. Deriving the shift
 * here as well moved a Card twice whenever its correction committed before
 * the resize (the delta is relative to whatever this client holds).
 *
 * CARDS ONLY, never child Groups: a Group's coordinates are absolute world at
 * every depth, so a child Group must NOT move when its parent's edge does.
 */
export function applyGroupResized(target: GroupResizedTarget, data: GroupResized): void {
    batch(() => {
        target.clearRelayedDrag(data.groupId);
        const group = target.canvasGroups.find((g) => g.id === data.groupId);
        const draftPositionDelta =
            data.version === undefined &&
            group?.type === "custom" &&
            data.positionX !== undefined
                ? data.positionX - group.positionX
                : undefined;
        target.setCanvasGroups((g) => g.id === data.groupId, {
            ...(data.positionX === undefined ? {} : { positionX: data.positionX }),
            width: data.width,
            height: data.height
        });
        if (draftPositionDelta !== undefined && draftPositionDelta !== 0) {
            target.setCanvasDrafts(
                (draft) => draft.group_id === data.groupId,
                (draft) => ({ ...draft, positionX: draft.positionX - draftPositionDelta })
            );
        }
    });
}

/**
 * A create's (or copy's) own REST response, for a row keyed by `id`: append
 * it unless the route's snapshot already brought it in. Two rows with one id
 * mount two editors for the same note (focusing one blurs the other).
 */
export function appendIfAbsent<T extends { id: string }>(
    rows: readonly T[],
    row: T
): T[] {
    return rows.some((existing) => existing.id === row.id) ? [...rows] : [...rows, row];
}
