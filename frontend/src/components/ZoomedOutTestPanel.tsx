import { For } from "solid-js";
import {
    DEFAULT_ZOOMED_OUT_TUNING,
    ZOOMED_OUT_LOOKS,
    ZoomedOutLook,
    ZoomedOutTuning
} from "../utils/zoomedOutNames";

const LOOK_LABELS: Record<ZoomedOutLook, string> = {
    grow: "Header grows",
    off: "Off"
};

type Slider = {
    key: keyof ZoomedOutTuning;
    label: string;
    min: number;
    max: number;
    step: number;
    format: (value: number) => string;
};

const SLIDERS: Slider[] = [
    {
        key: "enterZoom",
        label: "Header on below zoom",
        min: 0.2,
        max: 1,
        step: 0.01,
        format: (v) => v.toFixed(2)
    },
    {
        key: "nameMinPx",
        label: "Name never under",
        min: 8,
        max: 18,
        step: 0.5,
        format: (v) => `${v}px`
    },
    {
        key: "maxHeaderScale",
        label: "Header at most",
        min: 1,
        max: 3,
        step: 0.05,
        format: (v) => `×${v.toFixed(2)} the card's header`
    }
];

/**
 * TRIAL panel for the zoomed-out names (utils/zoomedOutNames.ts): the live zoom,
 * on/off, and the three numbers Rourke is tuning. Screen space, bottom centre;
 * remove once the values are settled.
 */
export const ZoomedOutTestPanel = (props: {
    zoom: number;
    headerOn: boolean;
    lodOn: boolean;
    look: ZoomedOutLook;
    onLookChange: (look: ZoomedOutLook) => void;
    tuning: ZoomedOutTuning;
    onTuningChange: (tuning: ZoomedOutTuning) => void;
}) => (
    <div
        class="absolute bottom-4 left-1/2 z-40 flex -translate-x-1/2 flex-col gap-1.5 rounded-lg border border-darius-border bg-darius-card/95 px-2.5 py-2 text-xs text-darius-text-secondary shadow-lg"
        onMouseDown={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
    >
        <div class="flex items-center gap-2">
            <span class="font-mono text-sm text-darius-text-primary">
                zoom {props.zoom.toFixed(3)}
            </span>
            <span classList={{ "text-darius-ember": props.headerOn }}>
                header {props.headerOn ? "on" : "off"}
            </span>
            <span classList={{ "text-darius-ember": props.lodOn }}>
                mosaic {props.lodOn ? "on" : "off"}
            </span>
            <span class="ml-auto flex gap-1">
                <For each={ZOOMED_OUT_LOOKS}>
                    {(look) => (
                        <button
                            type="button"
                            class="rounded-md px-2 py-0.5 transition-colors"
                            classList={{
                                "bg-darius-purple/40 text-darius-text-primary":
                                    props.look === look,
                                "hover:text-darius-text-primary": props.look !== look
                            }}
                            onClick={() => props.onLookChange(look)}
                        >
                            {LOOK_LABELS[look]}
                        </button>
                    )}
                </For>
            </span>
        </div>
        <For each={SLIDERS}>
            {(slider) => (
                <label class="flex items-center gap-2">
                    <span class="w-36 shrink-0">{slider.label}</span>
                    <input
                        type="range"
                        class="w-40"
                        min={slider.min}
                        max={slider.max}
                        step={slider.step}
                        value={props.tuning[slider.key]}
                        onInput={(e) =>
                            props.onTuningChange({
                                ...props.tuning,
                                [slider.key]: Number(e.currentTarget.value)
                            })
                        }
                    />
                    <span class="w-48 font-mono text-darius-text-primary">
                        {slider.format(props.tuning[slider.key])}
                    </span>
                </label>
            )}
        </For>
        <button
            type="button"
            class="self-start rounded-md px-1.5 py-0.5 hover:text-darius-text-primary"
            onClick={() => props.onTuningChange({ ...DEFAULT_ZOOMED_OUT_TUNING })}
        >
            Reset to defaults
        </button>
    </div>
);
