import type { SelectionItem } from "./canvasSelection";

/**
 * Presses on these work the control instead of the item: they open a picker,
 * focus a field or flip a toggle, and never start a select or a drag.
 */
export const INTERACTIVE_TARGET_SELECTOR =
    '[data-canvas-slot-root="true"], input, button, select, textarea, [contenteditable="true"]';

/**
 * Champion inputs: a draft's slots and a pool's "+" role pickers. Their picker
 * is their toolbar, so pressing one selects nothing (see `interactiveOwnerOf`).
 */
export const CHAMPION_INPUT_SELECTOR =
    '[data-canvas-slot-root="true"], [data-champion-input="true"]';

/** Nearest placeable root, innermost first: a card inside a group is the card. */
const OWNER_SELECTOR =
    ".canvas-card[data-draft-id], .canvas-pool-card[data-pool-id], .canvas-annotation[data-annotation-id], [data-group-id]";

/**
 * The item whose own control was pressed: a name or team-name field, a note's
 * text, a group's name field or a series game's toggles. Null for a press
 * anywhere else: the item body (it selects through its own handler), the
 * toolbar and pickers (outside every item), and a champion input.
 *
 * Working in an item's control moves the selection to that item, so the
 * toolbar follows the thing being edited. A champion input is the exception
 * (Rourke, 2026-12-14): its picker is its toolbar and only one toolbar-like
 * thing shows at a time, so opening it clears the selection instead
 * (Canvas.tsx `openPicker`).
 */
export const interactiveOwnerOf = (target: EventTarget | null): SelectionItem | null => {
    if (!(target instanceof Element)) return null;
    if (!target.closest(INTERACTIVE_TARGET_SELECTOR)) return null;
    if (target.closest(CHAMPION_INPUT_SELECTOR)) return null;
    const owner = target.closest<HTMLElement>(OWNER_SELECTOR);
    if (!owner) return null;
    const { draftId, poolId, annotationId, groupId } = owner.dataset;
    if (owner.classList.contains("canvas-card") && draftId)
        return { kind: "draft", id: draftId };
    if (owner.classList.contains("canvas-pool-card") && poolId)
        return { kind: "pool", id: poolId };
    if (owner.classList.contains("canvas-annotation") && annotationId)
        return { kind: "annotation", id: annotationId };
    if (groupId) return { kind: "group", id: groupId };
    return null;
};
