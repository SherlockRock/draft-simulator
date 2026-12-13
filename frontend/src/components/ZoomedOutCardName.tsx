import {
    HEADER_HEIGHT_EM,
    HEADER_MAX_SHARE,
    NAME_MIN_PX,
    TEAMS_MIN_PX
} from "../utils/zoomedOutNames";

type ZoomedOutCardNameProps = {
    name: string;
    blueTeamName: string;
    redTeamName: string;
    /** The card's world size, which caps the text so the header stays small. */
    cardWidthPx: number;
    cardHeightPx: number;
};

/**
 * The zoomed-out header of a draft card (see utils/zoomedOutNames.ts).
 *
 * Purely an overlay: the card's real header and slots stay mounted underneath,
 * so editing, the picker and the splash images are untouched and zooming back
 * in costs nothing. It takes no events of its own; a press bubbles to the card
 * root, so it selects and drags exactly like the card.
 *
 * The font is the smallest of three, all CSS so a zoom step runs no Solid code:
 * - NAME_MIN_PX on screen (`--cz` is the quantised zoom from the world layer);
 * - what the card's width holds (~9 glyphs at 0.11 of it);
 * - what keeps the header within HEADER_MAX_SHARE of the card's height, so the
 *   picks stay visible.
 * Everything inside is in `em` of that size, so the padding scales with it.
 */
export const ZoomedOutCardName = (props: ZoomedOutCardNameProps) => (
    <div
        data-zoomed-out-name="header"
        class="absolute inset-x-0 top-0 z-20 overflow-hidden rounded-t-xl border-b border-darius-border/80 bg-darius-card-hover px-[0.7em] pb-[0.4em] pt-[0.45em] shadow-[0_6px_16px_rgba(15,23,42,0.45)]"
        style={{
            "font-size": `min(calc(${NAME_MIN_PX}px / var(--cz, 1)), ${props.cardWidthPx * 0.11}px, ${(props.cardHeightPx * HEADER_MAX_SHARE) / HEADER_HEIGHT_EM}px)`,
            "max-height": `${HEADER_MAX_SHARE * 100}%`
        }}
    >
        <div class="truncate font-bold leading-[1.2] text-darius-text-primary">
            {props.name}
        </div>
        <div
            class="mt-[0.25em] grid grid-cols-2 gap-[0.6em] text-center font-semibold leading-[1.2]"
            style={{ "font-size": `${TEAMS_MIN_PX / NAME_MIN_PX}em` }}
        >
            <span class="truncate text-darius-purple-bright">{props.blueTeamName}</span>
            <span class="truncate text-darius-crimson">{props.redTeamName}</span>
        </div>
    </div>
);
