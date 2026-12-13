/**
 * Zoomed-out names: keeping a draft's name (and a group's name) readable when
 * the canvas is zoomed far out, while the whole draft stays visible.
 *
 * Everything switches with the card LOD, the same frame the picks swap to the
 * mosaic, so there is one change rather than two (Rourke, 2026-12-12). Team
 * names are dropped from the zoomed-out card (his call); series groups still
 * show teams and score in their name above the box.
 *
 * Each card gets a name-only header over its own header (Rourke picked it
 * over a "thirds" face that re-laid the mosaic, 2026-12-12). Its text never
 * drops under `nameMinPx` on screen, up to a cap of `maxHeaderScale` × the
 * card's own header height; past the cap it shrinks with the card and a long
 * name ends in "…". The picks' mosaic is untouched.
 *
 * Group and series names sit just above the group box at a constant screen size.
 *
 * The text sizing is pure CSS on `--cz` (the quantised zoom) and the tuning
 * variables, written once on the world layer — see `zoomedOutCssZoom`.
 */

/** What a card draws at the current zoom. */
export type ZoomedOutCardMode = "name" | null;

/**
 * The sizing numbers, settled with Rourke from a live test panel (2026-12-13).
 *
 * - nameMinPx: the name's minimum ON-SCREEN size.
 * - maxHeaderScale: the header's maximum height, as a multiple of the card's
 *   own header. 1 never covers a pick.
 */
export type ZoomedOutTuning = {
    nameMinPx: number;
    maxHeaderScale: number;
};
export const DEFAULT_ZOOMED_OUT_TUNING: ZoomedOutTuning = {
    nameMinPx: 12,
    maxHeaderScale: 1
};
export const GROUP_NAME_MIN_PX = 14;

/**
 * The "name" overlay is ~2.05em tall (one name line plus padding), so its font
 * is capped at maxHeight / HEADER_HEIGHT_EM.
 */
export const HEADER_HEIGHT_EM = 2.05;

/**
 * The card's own header height in world px (CanvasCard's padding + name row +
 * team row): 12 + 38 + 10 + 22 + 10, or 10 + 34 + 8 + 22 + 8 when compact.
 */
export const nativeHeaderPx = (compact: boolean): number => (compact ? 82 : 92);

/** What the card layer draws, given whether the LOD is on. Group names switch with it. */
export const cardModeFor = (lodOn: boolean): ZoomedOutCardMode => (lodOn ? "name" : null);

/**
 * `--cz`, the zoom the CSS sizes text against. Quantised to ~4% geometric steps
 * so a zoom gesture rewrites the property (and restyles the world layer) a few
 * times rather than on every frame, and clamped to 1 above the thresholds where
 * nothing reads it. Text then jumps by at most ~4% between steps, which is
 * below what reads as a jump.
 */
const CZ_STEP = Math.log(1.04);
export const zoomedOutCssZoom = (zoom: number): number => {
    if (!Number.isFinite(zoom) || zoom <= 0) return 1;
    if (zoom >= 1) return 1;
    const quantised = Math.exp(Math.round(Math.log(zoom) / CZ_STEP) * CZ_STEP);
    return Math.round(quantised * 1000) / 1000;
};
