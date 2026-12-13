import { Show } from "solid-js";
import { NAME_MIN_PX, ZoomedOutCardMode } from "../utils/zoomedOutNames";

type ZoomedOutCardNameProps = {
    mode: Exclude<ZoomedOutCardMode, null>;
    name: string;
    blueTeamName: string;
    redTeamName: string;
    /** The card's world width, which caps the text so it always fits. */
    cardWidthPx: number;
};

/**
 * The zoomed-out face of a draft card (see utils/zoomedOutNames.ts).
 *
 * Purely an overlay: the card's real header and slots stay mounted underneath,
 * so editing, the picker and the splash images are untouched and zooming back
 * in costs nothing. It takes no events of its own; a press bubbles to the card
 * root, so it selects and drags exactly like the card.
 *
 * All sizing is CSS against `--cz` (the quantised zoom, set on the world layer)
 * and `--cw` (this card's width), so a zoom step re-renders no Solid code here.
 * Everything inside is in `em` of the name size, so padding grows with it.
 */
export const ZoomedOutCardName = (props: ZoomedOutCardNameProps) => (
    <Show
        when={props.mode === "tile"}
        fallback={
            <div
                data-zoomed-out-name="header"
                class="absolute inset-x-0 top-0 z-20 overflow-hidden rounded-t-xl border-b border-darius-border/80 bg-darius-card-hover px-[0.75em] pb-[0.6em] pt-[0.7em] shadow-[0_6px_16px_rgba(15,23,42,0.45)]"
                style={{
                    "--cw": `${props.cardWidthPx}px`,
                    // Never under NAME_MIN_PX on screen, never wider than the card
                    // can hold (~9 average glyphs at 0.11 of its width).
                    "font-size": `min(calc(${NAME_MIN_PX}px / var(--cz, 1)), calc(var(--cw) * 0.11))`,
                    "max-height": "100%"
                }}
            >
                <div class="line-clamp-2 break-words font-bold leading-[1.2] text-darius-text-primary">
                    {props.name}
                </div>
                <div class="mt-[0.45em] grid grid-cols-2 gap-[0.6em] text-center text-[0.85em] font-semibold leading-[1.2]">
                    <span class="truncate text-darius-purple-bright">
                        {props.blueTeamName}
                    </span>
                    <span class="truncate text-darius-crimson">{props.redTeamName}</span>
                </div>
            </div>
        }
    >
        <div
            data-zoomed-out-name="tile"
            class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-[0.5em] overflow-hidden rounded-xl bg-darius-card-hover px-[0.6em] text-center"
            style={{
                "--cw": `${props.cardWidthPx}px`,
                "font-size": "calc(var(--cw) * 0.1)"
            }}
        >
            <div class="line-clamp-3 break-words font-bold leading-[1.15] text-darius-text-primary">
                {props.name}
            </div>
            <div class="line-clamp-2 break-words text-[0.62em] font-semibold leading-[1.25]">
                <span class="text-darius-purple-bright">{props.blueTeamName}</span>
                <span class="text-darius-text-secondary"> vs </span>
                <span class="text-darius-crimson">{props.redTeamName}</span>
            </div>
        </div>
    </Show>
);
