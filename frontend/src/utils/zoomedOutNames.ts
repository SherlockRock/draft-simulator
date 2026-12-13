/**
 * Zoomed-out names: keeping a draft's name and teams (and a group's name)
 * readable when the canvas is zoomed far out.
 *
 * Two looks are on trial (Rourke, 2026-12-12), switchable at runtime:
 *
 * - "grow": below GROW_ENTER_ZOOM each card gets a header overlay whose text
 *   never drops under a minimum ON-SCREEN size. In world units the text grows
 *   as you zoom out, so the overlay grows down over the picks until, at the
 *   widest zoom, the card is just its name and teams. One continuous change.
 * - "tile": below TILE_ENTER_ZOOM every card face switches at once to a tile
 *   showing the name and teams, sized to the card. The picks are hidden.
 *
 * Group and series names behave the same in both: below GROW_ENTER_ZOOM they sit
 * just above the group box at a constant screen size.
 *
 * The text sizing is pure CSS on one custom property, `--cz` (the quantised
 * zoom), written once on the world layer — see `zoomedOutCssZoom`.
 */

export type ZoomedOutLook = "grow" | "tile" | "off";
export const ZOOMED_OUT_LOOKS: readonly ZoomedOutLook[] = ["grow", "tile", "off"];

/** What a card actually draws at the current zoom. */
export type ZoomedOutCardMode = "header" | "tile" | null;

/**
 * Hysteresis bands, same 1.15-ish ratio as the LOD band, for the same reason:
 * without one, a zoom resting on the threshold flips every card each frame.
 *
 * The grow threshold is where the native header falls under the minimum: the
 * name is 16px in world units and NAME_MIN_PX on screen, 16 / 13 ≈ 0.8.
 */
export const GROW_ENTER_ZOOM = 0.8;
export const GROW_EXIT_ZOOM = 0.88;
export const TILE_ENTER_ZOOM = 0.5;
export const TILE_EXIT_ZOOM = 0.575;

/** Minimum on-screen sizes, in css px after the world transform. */
export const NAME_MIN_PX = 13;
export const TEAMS_MIN_PX = 11;
export const GROUP_NAME_MIN_PX = 14;

const nextBandState = (
    previous: boolean,
    zoom: number,
    enter: number,
    exit: number
): boolean => {
    if (!Number.isFinite(zoom) || zoom <= 0) return previous;
    if (!previous && zoom < enter) return true;
    if (previous && zoom > exit) return false;
    return previous;
};

/** Whether the grow look's header overlay (and the group labels) are on. */
export const nextGrowState = (previous: boolean, zoom: number): boolean =>
    nextBandState(previous, zoom, GROW_ENTER_ZOOM, GROW_EXIT_ZOOM);

/** Whether the tile look's card tiles are on. */
export const nextTileState = (previous: boolean, zoom: number): boolean =>
    nextBandState(previous, zoom, TILE_ENTER_ZOOM, TILE_EXIT_ZOOM);

/**
 * The card mode for a look, given the two band states. Group labels follow the
 * grow band in both looks (`groupLabelsOn`).
 */
export const cardModeFor = (
    look: ZoomedOutLook,
    growOn: boolean,
    tileOn: boolean
): ZoomedOutCardMode => {
    if (look === "grow") return growOn ? "header" : null;
    if (look === "tile") return tileOn ? "tile" : null;
    return null;
};

export const groupLabelsOn = (look: ZoomedOutLook, growOn: boolean): boolean =>
    look !== "off" && growOn;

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
