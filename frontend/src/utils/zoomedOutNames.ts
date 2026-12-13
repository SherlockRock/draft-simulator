/**
 * Zoomed-out names: keeping a draft's name and teams (and a group's name)
 * readable when the canvas is zoomed far out, while the picks stay visible.
 *
 * Below `enterZoom` each card gets a header overlay whose text never drops
 * under a minimum ON-SCREEN size, so in world units it grows as you zoom out.
 * It is CAPPED relative to the card's own header (Rourke, 2026-12-12: the
 * point of zooming out is still seeing the whole draft); past the cap the text
 * shrinks with the card instead, and a long name ends in "…".
 *
 * Group and series names sit just above the group box at a constant screen size.
 *
 * The text sizing is pure CSS on one custom property, `--cz` (the quantised
 * zoom), written once on the world layer — see `zoomedOutCssZoom`. "off" exists
 * for the trial switch only.
 */

export type ZoomedOutLook = "grow" | "off";
export const ZOOMED_OUT_LOOKS: readonly ZoomedOutLook[] = ["grow", "off"];

/** What a card actually draws at the current zoom. */
export type ZoomedOutCardMode = "header" | null;

/**
 * The tunable numbers, adjustable live from the test panel while Rourke finds
 * the breakpoints; the defaults are the current best guess.
 *
 * - enterZoom: the header turns on below this zoom (off again above
 *   enterZoom × EXIT_RATIO, the same kind of band as the LOD, so a zoom resting
 *   on the threshold doesn't flip every card each frame).
 * - nameMinPx: the name's minimum ON-SCREEN size; teams are TEAMS_RATIO of it.
 * - maxHeaderScale: the header's maximum height, as a multiple of the card's
 *   own header. 1 never covers a pick; past the cap the text shrinks with the card.
 */
export type ZoomedOutTuning = {
    enterZoom: number;
    nameMinPx: number;
    maxHeaderScale: number;
};
export const DEFAULT_ZOOMED_OUT_TUNING: ZoomedOutTuning = {
    enterZoom: 0.6,
    nameMinPx: 12,
    maxHeaderScale: 1
};
export const EXIT_RATIO = 1.1;
export const TEAMS_RATIO = 11 / 13;
export const GROUP_NAME_MIN_PX = 14;

/**
 * The overlay is ~3.3em tall (one name line, one teams line, padding), so its
 * font is capped at maxHeight / HEADER_HEIGHT_EM.
 */
export const HEADER_HEIGHT_EM = 3.3;

/**
 * The card's own header height in world px (CanvasCard's padding + name row +
 * team row): 12 + 38 + 10 + 22 + 10, or 10 + 34 + 8 + 22 + 8 when compact.
 */
export const nativeHeaderPx = (compact: boolean): number => (compact ? 82 : 92);

/** Whether the header overlay (and the group names) are on. */
export const nextGrowState = (
    previous: boolean,
    zoom: number,
    enterZoom: number
): boolean => {
    if (!Number.isFinite(zoom) || zoom <= 0) return previous;
    if (!previous && zoom < enterZoom) return true;
    if (previous && zoom > enterZoom * EXIT_RATIO) return false;
    return previous;
};

/** What a card draws for a look and the band state. */
export const cardModeFor = (look: ZoomedOutLook, growOn: boolean): ZoomedOutCardMode =>
    look === "grow" && growOn ? "header" : null;

/** Group names follow the same band. */
export const groupLabelsOn = (look: ZoomedOutLook, growOn: boolean): boolean =>
    look === "grow" && growOn;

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
    return "grow";
};

export const writeZoomedOutLook = (look: ZoomedOutLook): void => {
    try {
        window.localStorage.setItem(LOOK_KEY, look);
    } catch {
        // Storage blocked: the choice just won't persist.
    }
};
