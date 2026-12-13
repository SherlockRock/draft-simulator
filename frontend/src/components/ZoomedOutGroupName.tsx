import { JSX } from "solid-js";
import { GROUP_NAME_MIN_PX } from "../utils/zoomedOutNames";

type ZoomedOutGroupNameProps = {
    name: string;
    /** A second, smaller run after the name: teams + score, or a count. */
    detail?: JSX.Element;
    /** Extra world px to clear above the box (a grid's column labels). */
    liftPx?: number;
    onMouseDown?: (e: MouseEvent) => void;
};

/**
 * A group's or series' name while zoomed out (utils/zoomedOutNames.ts): it sits
 * just ABOVE the box, outside it, so it never covers the cards' own zoomed-out
 * names, and it keeps a constant on-screen size via `--cz`. Like a frame title
 * in a design tool. It is a drag/select handle for the group, same as the header.
 */
export const ZoomedOutGroupName = (props: ZoomedOutGroupNameProps) => (
    <div
        data-zoomed-out-name="group"
        class="absolute left-0 flex max-w-full items-baseline gap-[0.5em] truncate whitespace-nowrap rounded-[0.35em] bg-darius-bg/85 px-[0.45em] py-[0.15em] leading-[1.25]"
        style={{
            "font-size": `calc(${GROUP_NAME_MIN_PX}px / var(--cz, 1))`,
            bottom: `calc(100% + ${props.liftPx ?? 0}px + 0.3em)`,
            cursor: "move"
        }}
        onMouseDown={(e) => props.onMouseDown?.(e)}
    >
        <span class="min-w-0 truncate font-semibold text-darius-text-primary">
            {props.name}
        </span>
        {props.detail}
    </div>
);
