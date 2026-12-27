import { HEADER_HEIGHT_EM, ZOOMED_OUT_CZ_CLASS } from "../utils/zoomedOutNames";

/**
 * The zoomed-out header (see utils/zoomedOutNames.ts): the draft name only,
 * over the card's own header, with the mosaic left as it is.
 *
 * Purely an overlay: the card's real header and slots stay mounted underneath,
 * so editing, the picker and the splash images are untouched and zooming back
 * in costs nothing. It takes no events of its own; a press bubbles to the card
 * root, so it selects and drags exactly like the card.
 *
 * The font is the smallest of three, all CSS so a zoom step runs no Solid code:
 * - `--zo-name` on screen (`--cz` is the quantised zoom, set on
 *   ZOOMED_OUT_CZ_CLASS; `--zo-name` lives on the world layer, from the tuning
 *   in Canvas.tsx);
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
        class={`${ZOOMED_OUT_CZ_CLASS} absolute inset-x-0 top-0 z-20 overflow-hidden rounded-t-xl border-b border-darius-border/80 bg-darius-card-hover px-[0.7em] pb-[0.4em] pt-[0.45em]`}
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
