import { createMemo, For, Show, type Accessor } from "solid-js";
import { unionRect, type WorldRect } from "../utils/canvasSelection";

export type RemoteSelectionOverlayProps = {
    // Caller resolves presence names/colors (presenceColor(userId)) and skips missing items.
    selections: Accessor<
        {
            userId: string;
            name: string;
            color: string;
            rects: WorldRect[];
        }[]
    >;
    zoom: Accessor<number>;
};

// Mount inside .canvas-world: pan is inherited from that one transformed plane.
// Only this root reads zoom. Stroke and label scaling inherit one CSS variable,
// so zoom does not create per-item reactive subscriptions or style writes.
export const RemoteSelectionOverlay = (props: RemoteSelectionOverlayProps) => (
    <div
        class="pointer-events-none absolute left-0 top-0 z-40 h-0 w-0"
        aria-hidden="true"
        style={{ "--remote-selection-inverse-zoom": 1 / props.zoom() }}
    >
        <For each={props.selections()}>
            {(selection) => {
                const bounds = createMemo(() => unionRect(selection.rects));
                const outlines = createMemo(() => {
                    const union = bounds();
                    return selection.rects.length > 40
                        ? union
                            ? [union]
                            : []
                        : selection.rects;
                });
                return (
                    <div style={{ color: selection.color }}>
                        <For each={outlines()}>
                            {(rect) => (
                                <div
                                    class="absolute border-solid"
                                    style={{
                                        left: `${rect.x}px`,
                                        top: `${rect.y}px`,
                                        width: `${rect.width}px`,
                                        height: `${rect.height}px`,
                                        "border-color": "currentColor",
                                        "border-width":
                                            "calc(2px * var(--remote-selection-inverse-zoom))"
                                    }}
                                />
                            )}
                        </For>
                        <Show when={bounds()}>
                            {(rect) => (
                                <div
                                    class="absolute max-w-40 truncate whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium text-darius-bg shadow"
                                    style={{
                                        left: `${rect().x}px`,
                                        top: `${rect().y}px`,
                                        "background-color": selection.color,
                                        transform:
                                            "scale(var(--remote-selection-inverse-zoom)) translateY(-100%)",
                                        "transform-origin": "0 0"
                                    }}
                                >
                                    {selection.name}
                                </div>
                            )}
                        </Show>
                    </div>
                );
            }}
        </For>
    </div>
);
