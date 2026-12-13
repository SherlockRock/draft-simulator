import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js";
import type { SelectionItem } from "../utils/canvasSelection";

/** How long the pointer rests on an item before its toolbar appears. */
export const HOVER_DWELL_MS = 800;
/** Grace for crossing the gap between an item and its toolbar. */
export const HOVER_LEAVE_GRACE_MS = 300;

const ITEM_SELECTOR =
    "[data-draft-id], [data-annotation-id], [data-pool-id], [data-group-id], [data-selection-toolbar]";

/** The innermost canvas item under `target` (a card inside a group wins). */
export const itemFromTarget = (
    target: EventTarget | null
): SelectionItem | "toolbar" | null => {
    if (!(target instanceof Element)) return null;
    const el = target.closest(ITEM_SELECTOR);
    if (!(el instanceof HTMLElement)) return null;
    const { draftId, annotationId, poolId, groupId, selectionToolbar } = el.dataset;
    if (selectionToolbar) return "toolbar";
    if (draftId) return { kind: "draft", id: draftId };
    if (annotationId) return { kind: "annotation", id: annotationId };
    if (poolId) return { kind: "pool", id: poolId };
    if (groupId) return { kind: "group", id: groupId };
    return null;
};

const same = (a: SelectionItem | null, b: SelectionItem | null) =>
    a === b || (!!a && !!b && a.kind === b.kind && a.id === b.id);

/**
 * The item the pointer has rested on for HOVER_DWELL_MS, or null. Moving onto
 * another item restarts the dwell; leaving keeps the current one for a short
 * grace so the pointer can reach its toolbar; any press cancels.
 */
export const useHoverDwell = (deps: {
    container: Accessor<HTMLElement | undefined>;
    enabled: Accessor<boolean>;
}) => {
    const [hovered, setHovered] = createSignal<SelectionItem | null>(null);
    let pending: SelectionItem | null = null;
    let dwellTimer: ReturnType<typeof setTimeout> | undefined;
    let leaveTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
        clearTimeout(dwellTimer);
        clearTimeout(leaveTimer);
        dwellTimer = leaveTimer = undefined;
    };
    const reset = () => {
        clearTimers();
        pending = null;
        setHovered(null);
    };

    createEffect(() => {
        const el = deps.container();
        if (!el || !deps.enabled()) {
            reset();
            return;
        }
        const onMove = (e: PointerEvent) => {
            if (e.buttons !== 0) return;
            const hit = itemFromTarget(e.target);
            if (hit === "toolbar") {
                clearTimeout(leaveTimer);
                leaveTimer = undefined;
                return;
            }
            if (hit && (same(hit, hovered()) || same(hit, pending))) {
                clearTimeout(leaveTimer);
                leaveTimer = undefined;
                return;
            }
            if (!hit) {
                clearTimeout(dwellTimer);
                dwellTimer = undefined;
                pending = null;
                if (hovered() && leaveTimer === undefined)
                    leaveTimer = setTimeout(reset, HOVER_LEAVE_GRACE_MS);
                return;
            }
            clearTimers();
            setHovered(null);
            pending = hit;
            dwellTimer = setTimeout(() => {
                dwellTimer = undefined;
                setHovered(pending);
            }, HOVER_DWELL_MS);
        };
        const onLeave = (e: PointerEvent) => {
            if (itemFromTarget(e.relatedTarget) === "toolbar") return;
            clearTimeout(dwellTimer);
            dwellTimer = undefined;
            pending = null;
            if (hovered()) leaveTimer = setTimeout(reset, HOVER_LEAVE_GRACE_MS);
        };
        const onDown = (e: PointerEvent) => {
            if (itemFromTarget(e.target) === "toolbar") return;
            reset();
        };
        el.addEventListener("pointermove", onMove);
        el.addEventListener("pointerleave", onLeave);
        el.addEventListener("pointerdown", onDown, true);
        onCleanup(() => {
            el.removeEventListener("pointermove", onMove);
            el.removeEventListener("pointerleave", onLeave);
            el.removeEventListener("pointerdown", onDown, true);
            clearTimers();
        });
    });

    return { hovered, reset };
};
