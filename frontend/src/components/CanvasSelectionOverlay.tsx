import { Show, type Accessor } from "solid-js";
import type { SelectionScreenRect } from "../hooks/useCanvasSelection";

export const CanvasSelectionOverlay = (props: {
    bounds: Accessor<SelectionScreenRect | null>;
}) => (
    <Show when={props.bounds()}>
        {(rect) => (
            <div
                class="pointer-events-none absolute z-40 border border-darius-purple-bright bg-darius-purple/15"
                style={{
                    left: `${rect().left}px`,
                    top: `${rect().top}px`,
                    width: `${rect().width}px`,
                    height: `${rect().height}px`
                }}
            />
        )}
    </Show>
);
