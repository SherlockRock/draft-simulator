/**
 * Zoomed-out names: keeping a draft's name (and a group's name) readable when
 * the canvas is zoomed far out, while the whole draft stays visible.
 *
 * Everything switches with the card LOD, the same frame the picks swap to the
 * mosaic, so there is one change rather than two (Rourke, 2026-12-12). Team
 * names are dropped from the zoomed-out card (his call); series groups still
 * show teams and score in their name band.
 *
 * Each card gets a name-only header over its own header (Rourke picked it
 * over a "thirds" face that re-laid the mosaic, 2026-12-12). Its text never
 * drops under `nameMinPx` on screen, up to a cap of `maxHeaderScale` × the
 * card's own header height; past the cap it shrinks with the card and a long
 * name ends in "…". The picks' mosaic is untouched.
 *
 * Groups, series and pools do the same thing in their own space: a name band
 * covers the header (for a series, the header AND the per-game panels: the
 * whole strip the layout reserves above the cards) instead of sitting above
 * the box (Rourke, 2026-12-13; audit 2026-12-13-canvas-zoomed-out-scaling-audit).
 * Same rule as the card: constant on screen until the band is full, then it
 * shrinks with the box. Nothing is ever drawn outside the box.
 *
 * The text sizing is pure CSS on `--cz` (the quantised zoom, on the
 * ZOOMED_OUT_CZ_CLASS elements only) and the tuning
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
    /** A group's / series' / pool's name, on screen (Rourke: 14, a step above cards). */
    groupNameMinPx: number;
};
export const DEFAULT_ZOOMED_OUT_TUNING: ZoomedOutTuning = {
    nameMinPx: 12,
    maxHeaderScale: 1,
    groupNameMinPx: 14
};

/** A band holds one line: ~1.25em of text plus breathing room. */
export const BAND_LINE_EM = 1.6;
/** Like the card header's 0.11: ~9 glyphs always fit the box's width. */
const BAND_WIDTH_FONT_RATIO = 0.11;

/**
 * The font of a name band `bandPx` tall in a box `widthPx` wide, as CSS: the
 * smallest of `--zo-group` on screen, what one line of the band holds, and
 * what the width holds. Pure CSS on `--cz`, so a zoom step runs no Solid code.
 */
export const zoomedOutBandFont = (bandPx: number, widthPx: number): string => {
    const byHeight = round2(bandPx / BAND_LINE_EM);
    const byWidth = round2(widthPx * BAND_WIDTH_FONT_RATIO);
    return `min(calc(var(--zo-group, 14px) / var(--cz, 1)), ${byHeight}px, ${byWidth}px)`;
};
const round2 = (n: number) => Math.round(n * 100) / 100;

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

/**
 * Every element whose own style reads `var(--cz)` carries this class, and
 * `--cz` is set on the class rather than on the world layer.
 *
 * A custom property inherits, so writing it on `.canvas-world` restyled every
 * descendant (~550 per Card) on each quantised zoom step below 1, though only
 * three elements read it. A rule on a class is invalidated for that class
 * alone. A new reader must add the class or it will size against the
 * fallback, 1 (the guard is in zoomedOutCz.test.tsx).
 */
export const ZOOMED_OUT_CZ_CLASS = "zo-cz";

/** The stylesheet text Canvas.tsx renders for the current `--cz`. */
export const zoomedOutCzRule = (cz: number): string =>
    `.${ZOOMED_OUT_CZ_CLASS}{--cz:${cz}}`;
export const zoomedOutCssZoom = (zoom: number): number => {
    if (!Number.isFinite(zoom) || zoom <= 0) return 1;
    if (zoom >= 1) return 1;
    const quantised = Math.exp(Math.round(Math.log(zoom) / CZ_STEP) * CZ_STEP);
    return Math.round(quantised * 1000) / 1000;
};
