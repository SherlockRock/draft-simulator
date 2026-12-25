import type { SetStoreFunction } from "solid-js/store";
import type {
    CanvasDraft,
    CanvasDraftUpdated,
    CanvasGroup,
    CanvasGroupUpdated,
    CanvasMetaUpdated,
    CanvasResponse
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
