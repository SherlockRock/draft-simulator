import { JSX } from "solid-js";
import { HEADER_HEIGHT_EM } from "../utils/zoomedOutNames";

/**
 * The "name" look's header (see utils/zoomedOutNames.ts): the draft name only,
 * over the card's own header, with the mosaic left as it is.
 *
 * Purely an overlay: the card's real header and slots stay mounted underneath,
 * so editing, the picker and the splash images are untouched and zooming back
 * in costs nothing. It takes no events of its own; a press bubbles to the card
 * root, so it selects and drags exactly like the card.
 *
 * The font is the smallest of three, all CSS so a zoom step runs no Solid code:
 * - `--zo-name` on screen (`--cz` is the quantised zoom; both live on the world
 *   layer, set from the tuning in Canvas.tsx);
 * - what the card's width holds (~9 glyphs at 0.11 of it);
 * - what keeps the header within `--zo-scale` × the card's own header height.
 * Padding is in `em`, so it scales with the text.
 */
export const ZoomedOutNameHeader = (props: {
    name: string;
    cardWidthPx: number;
    /** The card's own header height in world px; the cap is a multiple of it. */
    nativeHeaderPx: number;
}) => (
    <div
        data-zoomed-out-name="header"
        class="absolute inset-x-0 top-0 z-20 overflow-hidden rounded-t-xl border-b border-darius-border/80 bg-darius-card-hover px-[0.7em] pb-[0.4em] pt-[0.45em]"
        style={{
            "font-size": `min(calc(var(--zo-name, 12px) / var(--cz, 1)), ${props.cardWidthPx * 0.11}px, calc(${props.nativeHeaderPx / HEADER_HEIGHT_EM}px * var(--zo-scale, 1)))`,
            "max-height": `calc(${props.nativeHeaderPx}px * var(--zo-scale, 1))`
        }}
    >
        <div class="truncate font-bold leading-[1.2] text-darius-text-primary">
            {props.name}
        </div>
    </div>
);

/**
 * The "thirds" look's face for wide cards: the name in the top third (up to two
 * lines), the picks below as the four-rows mosaic (passed in as `mosaic`).
 *
 * The name is a fixed WORLD size, as big as the third holds (two 1.15 lines plus
 * padding ≈ 2.9em) and ~18 glyphs a line, so it scales with the card like the
 * mosaic does: about 19px on screen at zoom 0.3 on a wide card.
 */
export const ZoomedOutThirdsFace = (props: {
    name: string;
    cardWidthPx: number;
    cardHeightPx: number;
    mosaic: JSX.Element;
}) => (
    <div
        data-zoomed-out-name="thirds"
        class="absolute inset-0 z-20 flex flex-col overflow-hidden rounded-xl bg-darius-card-hover"
    >
        <div
            class="flex shrink-0 items-center px-[0.45em]"
            style={{
                height: "33.333%",
                "font-size": `${Math.min(props.cardWidthPx * 0.09, props.cardHeightPx / 3 / 2.9)}px`
            }}
        >
            <div class="line-clamp-2 break-words font-bold leading-[1.15] text-darius-text-primary">
                {props.name}
            </div>
        </div>
        <div class="min-h-0 flex-1 px-3 pb-3">{props.mosaic}</div>
    </div>
);
