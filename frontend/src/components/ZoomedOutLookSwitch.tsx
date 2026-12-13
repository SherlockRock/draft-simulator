import { For } from "solid-js";
import { ZOOMED_OUT_LOOKS, ZoomedOutLook } from "../utils/zoomedOutNames";

const LOOK_LABELS: Record<ZoomedOutLook, string> = {
    grow: "Header grows",
    tile: "Name tile",
    off: "Off"
};

const LOOK_HINTS: Record<ZoomedOutLook, string> = {
    grow: "Below zoom 0.8 the card name and teams never shrink under ~13px; the header grows over the picks as you zoom out",
    tile: "Below zoom 0.5 every card face becomes its name and teams",
    off: "Cards look as they did before"
};

/**
 * TRIAL switch between the two zoomed-out looks (utils/zoomedOutNames.ts).
 * Screen space, bottom centre; remove once a look is picked.
 */
export const ZoomedOutLookSwitch = (props: {
    look: ZoomedOutLook;
    onChange: (look: ZoomedOutLook) => void;
}) => (
    <div
        class="absolute bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1 rounded-lg border border-darius-border bg-darius-card/95 p-1 text-xs shadow-lg"
        onMouseDown={(e) => e.stopPropagation()}
    >
        <span class="px-1.5 text-darius-text-secondary">Zoomed out:</span>
        <For each={ZOOMED_OUT_LOOKS}>
            {(look) => (
                <button
                    type="button"
                    title={LOOK_HINTS[look]}
                    class="rounded-md px-2 py-1 transition-colors"
                    classList={{
                        "bg-darius-purple/40 text-darius-text-primary":
                            props.look === look,
                        "text-darius-text-secondary hover:text-darius-text-primary":
                            props.look !== look
                    }}
                    onClick={() => props.onChange(look)}
                >
                    {LOOK_LABELS[look]}
                </button>
            )}
        </For>
    </div>
);
