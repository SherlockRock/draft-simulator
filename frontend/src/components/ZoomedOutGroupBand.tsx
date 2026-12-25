import { JSX } from "solid-js";
import { ZOOMED_OUT_CZ_CLASS, zoomedOutBandFont } from "../utils/zoomedOutNames";

type ZoomedOutGroupBandProps = {
    /** World px, from the top of the box's padding box down to the first child. */
    bandPx: number;
    /** The box's width in world px (caps the font so ~9 glyphs always fit). */
    widthPx: number;
    /** Tailwind rounding for the top corners: the box's radius less its border. */
    roundedClass?: string;
    /**
     * Fill the positioned parent instead of `bandPx` (a pool's header, whose
     * height is intrinsic); `bandPx` then only caps the font.
     */
    fillParent?: boolean;
    /** Omit to let a press bubble to the box (pools). */
    onMouseDown?: (e: MouseEvent) => void;
    children: JSX.Element;
};

/**
 * A group's, series' or pool's name while zoomed out (utils/zoomedOutNames.ts).
 *
 * Like the card's ZoomedOutNameHeader it REPLACES the header in the box rather
 * than sitting beside it: an opaque band over the space the layout already
 * reserves above the first child (for a series: the header plus the per-game
 * panels). The caller hides what is underneath (`invisible`), so the covered
 * buttons leave the tab order. Nothing is drawn outside the box, so the
 * toolbar, co-coach tags, marquee and neighbours never meet it.
 *
 * z-10: above the header and the custom-group content area, below the group's
 * connection anchors (z-20) and below any card.
 */
export const ZoomedOutGroupBand = (props: ZoomedOutGroupBandProps) => (
    <div
        data-zoomed-out-name="band"
        // `visible`: a pool's band lives inside its `invisible` header.
        class={`${ZOOMED_OUT_CZ_CLASS} visible absolute inset-x-0 top-0 z-10 flex items-center overflow-hidden border-b border-darius-border bg-darius-bg px-[0.7em] leading-[1.25] ${
            props.roundedClass ?? "rounded-t-[10px]"
        }`}
        style={{
            height: props.fillParent ? undefined : `${props.bandPx}px`,
            bottom: props.fillParent ? "0px" : undefined,
            "font-size": zoomedOutBandFont(props.bandPx, props.widthPx),
            cursor: props.onMouseDown ? "move" : undefined
        }}
        onMouseDown={(e) => props.onMouseDown?.(e)}
    >
        <div class="flex min-w-0 flex-1 items-baseline gap-[0.5em] whitespace-nowrap">
            {props.children}
        </div>
    </div>
);

/** The name: truncates, but only after every `ZoomedOutBandDetail` has given way. */
export const ZoomedOutBandName = (props: { children: JSX.Element }) => (
    <span class="min-w-0 shrink truncate font-semibold text-darius-text-primary">
        {props.children}
    </span>
);

/** A secondary run (teams, a count, status): gives way before the name does. */
export const ZoomedOutBandDetail = (props: {
    class?: string;
    /** Font size (and chip shape); defaults to three quarters of the name. */
    sizeClass?: string;
    children: JSX.Element;
}) => (
    <span
        class={`min-w-0 truncate ${props.sizeClass ?? "text-[0.75em]"} ${props.class ?? ""}`}
        style={{ "flex-shrink": 100 }}
    >
        {props.children}
    </span>
);
