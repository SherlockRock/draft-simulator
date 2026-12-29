import type { AnchorType } from "../utils/schemas";

/**
 * Proximity resolution for overlapping connection-anchor dots.
 *
 * At low zoom an anchor dot is 8/zoom (cards, notes) or 10/zoom (groups)
 * world px wide, so a group's edge anchor and the anchor of a card or note
 * 16-20 px inside that edge overlap. No paint order serves both: whichever
 * dot is on top swallows the other's centre. So a mousedown on any dot looks
 * at every anchor dot under the pointer and selects the one whose centre is
 * nearest, so each centre always selects its own target. Paint order still
 * decides which dot receives the mousedown; it no longer decides the outcome.
 *
 * Usage on every dot:
 *   {...anchorDotAttrs("item", "top")}
 *   onMouseDown={selectNearestAnchorDot}
 *   on:anchorselect={() => select("top")}
 * The winning dot gets one non-bubbling `anchorselect` event, so exactly one
 * select runs per mousedown.
 */
export const ANCHOR_SELECT_EVENT = "anchorselect";

declare module "solid-js" {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace JSX {
        interface CustomEvents {
            anchorselect: Event;
        }
    }
}

export const anchorDotAttrs = (owner: "item" | "group", type: AnchorType) => ({
    "data-anchor-owner": owner,
    "data-anchor-type": type
});

const isAnchorDot = (el: Element) => el.hasAttribute("data-anchor-owner");

const centreDistance = (el: Element, x: number, y: number) => {
    const r = el.getBoundingClientRect();
    return Math.hypot(r.left + r.width / 2 - x, r.top + r.height / 2 - y);
};

/** The anchor dot under (x, y) whose centre is nearest; topmost on a tie. */
export const nearestAnchorDotAt = (x: number, y: number, fallback: Element): Element => {
    if (typeof document.elementsFromPoint !== "function") return fallback;
    let best = fallback;
    let bestDistance = Infinity;
    // Topmost first, so a strict `<` keeps the topmost dot on an exact tie.
    // Only the dots stacked directly on top of each other compete: the first
    // non-anchor element (a card's content, a note's body) hides every dot
    // below it, so a dot behind another card can't take the click.
    // (Click-through layers are pointer-events-none and never listed here.)
    for (const el of document.elementsFromPoint(x, y)) {
        if (!isAnchorDot(el)) break;
        const d = centreDistance(el, x, y);
        if (d < bestDistance) {
            best = el;
            bestDistance = d;
        }
    }
    return best;
};

/**
 * Mousedown handler for an anchor dot. Stops propagation (the press must not
 * start a canvas pan or card drag) and sends `anchorselect` to the nearest
 * anchor dot under the pointer: this one, or one it overlaps.
 */
export const selectNearestAnchorDot = (e: MouseEvent & { currentTarget: Element }) => {
    e.stopPropagation();
    const { x, y } = pressPoint(e);
    nearestAnchorDotAt(x, y, e.currentTarget).dispatchEvent(new Event(ANCHOR_SELECT_EVENT));
};

/**
 * Chrome truncates mousedown coordinates to whole CSS px but keeps the
 * fraction on the pointerdown of the same press. At low zoom a fraction of a
 * px decides which of two overlapping centres is nearer, so use the
 * pointerdown position when it belongs to this press.
 */
let lastPointerDown: { x: number; y: number } | null = null;
if (typeof document !== "undefined") {
    document.addEventListener(
        "pointerdown",
        (e) => {
            lastPointerDown = { x: e.clientX, y: e.clientY };
        },
        { capture: true, passive: true }
    );
    // A press that ends before any mousedown read it (a press elsewhere, a
    // cancelled one) must not lend its position to a later mouse-only press.
    // A mouse or pen mousedown always comes before its pointerup; touch's
    // compatibility mousedown comes after, and falls back to its own position.
    const forget = () => {
        lastPointerDown = null;
    };
    document.addEventListener("pointerup", forget, { capture: true, passive: true });
    document.addEventListener("pointercancel", forget, { capture: true, passive: true });
}

const pressPoint = (e: MouseEvent) => {
    const p = lastPointerDown;
    lastPointerDown = null;
    if (p && Math.abs(p.x - e.clientX) < 1 && Math.abs(p.y - e.clientY) < 1) return p;
    return { x: e.clientX, y: e.clientY };
};
