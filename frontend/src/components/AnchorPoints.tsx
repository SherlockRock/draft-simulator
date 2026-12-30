import { AnchorType } from "../utils/schemas";
import { anchorDotAttrs, selectNearestAnchorDot } from "./anchorDotHit";

type AnchorPointProps = {
    onSelectAnchor: (anchorType: AnchorType) => void;
    width: () => number;
    height: () => number;
    zoom: number;
    selected: () => boolean;
    sourceAnchor: () => { type: AnchorType } | null;
};

export const AnchorPoints = (props: AnchorPointProps) => {
    const anchorSize = () => Math.max(6, 8 / props.zoom);
    const anchorClass = (type: AnchorType) =>
        `pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full border border-darius-border/70 shadow-[0_0_0_1px_rgba(26,16,24,0.55)] transition-colors ${
            props.selected() && props.sourceAnchor()?.type === type
                ? "bg-darius-purple-bright"
                : "bg-darius-ember hover:bg-darius-crimson"
        }`;

    return (
        // z-30: above everything else that covers a card's or note's edges:
        // CanvasCard's low-zoom mosaic layer (z-10) and zoomed-out name header
        // (z-20, later in the DOM, so a tie would lose). Below the card's
        // "In progress" badge (z-40). The layer itself stays click-through;
        // only the dots catch the mouse.
        <div class="pointer-events-none absolute inset-0 z-30">
            {/* Top anchor */}
            <div
                class={anchorClass("top")}
                style={{
                    width: `${anchorSize()}px`,
                    height: `${anchorSize()}px`,
                    left: `${props.width() / 2}px`,
                    top: "0px"
                }}
                {...anchorDotAttrs("item", "top")}
                onMouseDown={selectNearestAnchorDot}
                on:anchorselect={() => props.onSelectAnchor("top")}
                onMouseLeave={(e) => {
                    e.currentTarget.style.width = `${anchorSize()}px`;
                    e.currentTarget.style.height = `${anchorSize()}px`;
                }}
            />

            {/* Bottom anchor */}
            <div
                class={anchorClass("bottom")}
                style={{
                    width: `${anchorSize()}px`,
                    height: `${anchorSize()}px`,
                    left: `${props.width() / 2}px`,
                    top: `${props.height()}px`
                }}
                {...anchorDotAttrs("item", "bottom")}
                onMouseDown={selectNearestAnchorDot}
                on:anchorselect={() => props.onSelectAnchor("bottom")}
                onMouseLeave={(e) => {
                    e.currentTarget.style.width = `${anchorSize()}px`;
                    e.currentTarget.style.height = `${anchorSize()}px`;
                }}
            />

            {/* Left anchor */}
            <div
                class={anchorClass("left")}
                style={{
                    width: `${anchorSize()}px`,
                    height: `${anchorSize()}px`,
                    left: "0px",
                    top: `${props.height() / 2}px`
                }}
                {...anchorDotAttrs("item", "left")}
                onMouseDown={selectNearestAnchorDot}
                on:anchorselect={() => props.onSelectAnchor("left")}
                onMouseLeave={(e) => {
                    e.currentTarget.style.width = `${anchorSize()}px`;
                    e.currentTarget.style.height = `${anchorSize()}px`;
                }}
            />

            {/* Right anchor */}
            <div
                class={anchorClass("right")}
                style={{
                    width: `${anchorSize()}px`,
                    height: `${anchorSize()}px`,
                    left: `${props.width()}px`,
                    top: `${props.height() / 2}px`
                }}
                {...anchorDotAttrs("item", "right")}
                onMouseDown={selectNearestAnchorDot}
                on:anchorselect={() => props.onSelectAnchor("right")}
                onMouseLeave={(e) => {
                    e.currentTarget.style.width = `${anchorSize()}px`;
                    e.currentTarget.style.height = `${anchorSize()}px`;
                }}
            />
        </div>
    );
};
