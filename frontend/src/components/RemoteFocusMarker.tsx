import type { Component } from "solid-js";
import type { RemoteFocus } from "../hooks/useInputFocusPresence";

/**
 * A co-coach's open champion input: a ring in their presence colour, drawn over
 * the host (a draft slot or a pool role row) and pointer-transparent, so it
 * never changes the host's layout or swallows a click.
 *
 * The colour alone says who it is most of the time (Rourke, 2026-12-13), so the
 * name tag only shows while the host is hovered. It sits just outside the
 * host's outer edge, vertically centred, so it never covers a neighbouring pick.
 * `tagVisibleClass` must be a literal Tailwind string naming the host's hover
 * group (e.g. "hidden group-hover/lane-slot:block") so the class is generated.
 */
export const RemoteFocusMarker: Component<{
    focus: RemoteFocus;
    /** Which side of the host the tag sits on (the outer edge). */
    tagSide: "left" | "right";
    tagVisibleClass: string;
    rounded: string;
    tagScale: number;
}> = (props) => {
    const lead = () => props.focus.coaches[0];
    const label = () =>
        props.focus.coaches.length > 1
            ? `${lead().name} +${props.focus.coaches.length - 1}`
            : lead().name;
    return (
        <div
            class={`pointer-events-none absolute -inset-[3px] z-[6] ${props.rounded}`}
            style={{
                "box-shadow": `0 0 0 2px ${lead().color}, 0 0 10px 1px ${lead().color}66`
            }}
            data-remote-focus={props.focus.coaches.map((c) => c.userId).join(" ")}
        >
            <div
                data-remote-focus-tag
                class={`absolute top-1/2 max-w-32 truncate whitespace-nowrap rounded-full px-1.5 text-[10px] font-semibold leading-4 text-darius-bg shadow ${props.tagVisibleClass}`}
                classList={{
                    "right-full mr-1": props.tagSide === "left",
                    "left-full ml-1": props.tagSide === "right"
                }}
                style={{
                    "background-color": lead().color,
                    transform: `translateY(-50%) scale(${props.tagScale})`,
                    "transform-origin": props.tagSide === "left" ? "100% 50%" : "0 50%"
                }}
            >
                {label()}
            </div>
        </div>
    );
};
