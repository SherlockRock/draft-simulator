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
    for (const el of document.elementsFromPoint(x, y)) {
        if (!isAnchorDot(el)) continue;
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
    nearestAnchorDotAt(e.clientX, e.clientY, e.currentTarget).dispatchEvent(
        new Event(ANCHOR_SELECT_EVENT)
    );
};
