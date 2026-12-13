/**
 * Zoomed-out names: keeping a draft's name (and a group's name) readable when
 * the canvas is zoomed far out, while the whole draft stays visible.
 *
 * Everything switches with the card LOD, the same frame the picks swap to the
 * mosaic, so there is one change rather than two (Rourke, 2026-12-12). Team
 * names are dropped from the zoomed-out card (his call); series groups still
 * show teams and score in their name above the box.
 *
 * Two card looks on trial, picked in the test panel:
 * - "thirds": wide layouts (the ones with a mosaic) re-lay their zoomed-out
 *   face: the top third is the name, up to two lines, and the bottom two thirds
 *   hold the mosaic as four rows of five. Other layouts fall back to "name".
 * - "name": the card keeps its mosaic, and a name-only header overlay sits where
 *   the card's own header is. Its text never drops under `nameMinPx` on screen,
 *   up to a cap of `maxHeaderScale` × the card's own header height; past the cap
 *   it shrinks with the card and a long name ends in "…".
 *
 * Group and series names sit just above the group box at a constant screen size.
 *
 * The text sizing is pure CSS on `--cz` (the quantised zoom) and the tuning
 * variables, written once on the world layer — see `zoomedOutCssZoom`.
 */

export type ZoomedOutLook = "thirds" | "name" | "off";
export const ZOOMED_OUT_LOOKS: readonly ZoomedOutLook[] = ["thirds", "name", "off"];

/** What the card layer draws at the current zoom (before a card's layout check). */
export type ZoomedOutCardMode = "thirds" | "name" | null;

/**
 * The tunable numbers for the "name" look, adjustable live from the test panel;
 * the defaults are the current best guess.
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

/** What the card layer draws for a look, given whether the LOD is on. */
export const cardModeFor = (look: ZoomedOutLook, lodOn: boolean): ZoomedOutCardMode =>
    lodOn && look !== "off" ? look : null;

/** Group names switch with it. */
export const groupLabelsOn = (look: ZoomedOutLook, lodOn: boolean): boolean =>
    look !== "off" && lodOn;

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

const LOOK_KEY = "firstpick.canvas.zoomedOutLook";
const TUNING_KEY = "firstpick.canvas.zoomedOutTuning";

export const readZoomedOutTuning = (): ZoomedOutTuning => {
    try {
        const parsed: unknown = JSON.parse(
            window.localStorage.getItem(TUNING_KEY) ?? "null"
        );
        if (parsed && typeof parsed === "object") {
            const out = { ...DEFAULT_ZOOMED_OUT_TUNING };
            for (const key of Object.keys(out) as (keyof ZoomedOutTuning)[]) {
                const value = (parsed as Record<string, unknown>)[key];
                if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
            }
            return out;
        }
    } catch {
        // Storage blocked or bad JSON: defaults.
    }
    return { ...DEFAULT_ZOOMED_OUT_TUNING };
};

export const writeZoomedOutTuning = (tuning: ZoomedOutTuning): void => {
    try {
        window.localStorage.setItem(TUNING_KEY, JSON.stringify(tuning));
    } catch {
        // Storage blocked: the values just won't persist.
    }
};

export const readZoomedOutLook = (): ZoomedOutLook => {
    try {
        const stored = window.localStorage.getItem(LOOK_KEY);
        if (stored && (ZOOMED_OUT_LOOKS as readonly string[]).includes(stored)) {
            return stored as ZoomedOutLook;
        }
    } catch {
        // Storage blocked: fall through to the default.
    }
    return "thirds";
};

export const writeZoomedOutLook = (look: ZoomedOutLook): void => {
    try {
        window.localStorage.setItem(LOOK_KEY, look);
    } catch {
        // Storage blocked: the choice just won't persist.
    }
};
