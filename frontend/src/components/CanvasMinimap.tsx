import {
    Index,
    Show,
    createMemo,
    createSignal,
    onCleanup,
    type Accessor
} from "solid-js";
import { ChevronDown, ChevronUp } from "lucide-solid";
import type { Viewport } from "../utils/schemas";
import {
    centreOn,
    clipToFrame,
    minimapExtent,
    minimapFrame,
    rectToMap,
    toWorld,
    viewportRect,
    type NavItem,
    type WorldRect
} from "../utils/canvasNav";

export type MinimapPerson = {
    id: string;
    name: string;
    color: string;
    viewport: Viewport;
    live: boolean;
    note: string;
};

type CanvasMinimapProps = {
    items: Accessor<NavItem[]>;
    people: Accessor<MinimapPerson[]>;
    viewport: Accessor<Viewport>;
    container: Accessor<{ width: number; height: number }>;
    onPan: (viewport: Viewport) => void;
    onPanEnd: (viewport: Viewport) => void;
    onFlyTo: (item: NavItem) => void;
    onFlyToViewport: (viewport: Viewport) => void;
    onHover: (rect: WorldRect | null) => void;
    markedIds?: Accessor<ReadonlySet<string>>;
    markedGroups?: Accessor<ReadonlySet<string>>;
};

const COLLAPSED_KEY = "canvasNav.minimapCollapsed";
const CLICK_SLOP_PX = 4;
const loadCollapsed = () => {
    try {
        return localStorage.getItem(COLLAPSED_KEY) === "true";
    } catch {
        return false;
    }
};

const contains = (rect: WorldRect, point: { x: number; y: number }) =>
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height;

const truncate = (text: string, width: number) => {
    const chars = Math.floor(width / 5.6);
    if (chars < 3) return "";
    return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
};

export const CanvasMinimap = (props: CanvasMinimapProps) => {
    let svgRef: SVGSVGElement | undefined;
    const [collapsed, setCollapsed] = createSignal(loadCollapsed());
    const [hoverItem, setHoverItem] = createSignal<NavItem | null>(null);

    // Content projections never read a viewport: panning only updates overlays.
    const frame = createMemo(() => minimapFrame(minimapExtent(props.items())));
    const blocks = createMemo(() =>
        props.items().map((item) => {
            const rect = rectToMap(frame(), item.bounds);
            return {
                item,
                rect: {
                    ...rect,
                    width: Math.max(2, rect.width),
                    height: Math.max(2, rect.height)
                }
            };
        })
    );
    const groups = createMemo(() =>
        blocks()
            .filter((block) => block.item.kind !== "draft")
            .sort((a, b) => a.item.depth - b.item.depth)
    );
    const drafts = createMemo(() =>
        blocks().filter((block) => block.item.kind === "draft")
    );
    const itemAt = (point: { x: number; y: number }): NavItem | null => {
        // Hit the rendered blocks, including the minimum-sized draft targets.
        const draft = drafts().findLast((block) => contains(block.rect, point));
        if (draft) return draft.item;
        return groups().findLast((block) => contains(block.rect, point))?.item ?? null;
    };
    const clearHover = () => {
        setHoverItem(null);
        props.onHover(null);
    };
    onCleanup(clearHover);

    const local = (event: PointerEvent) => {
        const rect = svgRef?.getBoundingClientRect();
        return {
            x: event.clientX - (rect?.left ?? 0),
            y: event.clientY - (rect?.top ?? 0)
        };
    };
    let press: {
        pointerId: number;
        x: number;
        y: number;
        dragging: boolean;
        last: Viewport | null;
    } | null = null;
    const onPointerDown = (event: PointerEvent) => {
        if (event.button !== 0 || press) return;
        event.preventDefault();
        svgRef?.setPointerCapture(event.pointerId);
        press = {
            pointerId: event.pointerId,
            ...local(event),
            dragging: false,
            last: null
        };
    };
    const onPointerMove = (event: PointerEvent) => {
        const point = local(event);
        if (!press) {
            const item = itemAt(point);
            if (item !== hoverItem()) {
                setHoverItem(item);
                props.onHover(item?.bounds ?? null);
            }
            return;
        }
        if (event.pointerId !== press.pointerId) return;
        if (
            !press.dragging &&
            Math.hypot(point.x - press.x, point.y - press.y) <= CLICK_SLOP_PX
        )
            return;
        press.dragging = true;
        clearHover();
        const next = centreOn(
            props.viewport(),
            toWorld(frame(), point.x, point.y),
            props.container()
        );
        press.last = next;
        props.onPan(next);
    };
    const finishPress = (event: PointerEvent, cancelled = false) => {
        if (!press || event.pointerId !== press.pointerId) return;
        const { dragging, last } = press;
        press = null;
        if (svgRef?.hasPointerCapture(event.pointerId))
            svgRef.releasePointerCapture(event.pointerId);
        clearHover();
        if (dragging) {
            if (last) props.onPanEnd(last);
        } else if (!cancelled) {
            const point = local(event);
            const item = itemAt(point);
            if (item) props.onFlyTo(item);
            else
                props.onFlyToViewport(
                    centreOn(
                        props.viewport(),
                        toWorld(frame(), point.x, point.y),
                        props.container()
                    )
                );
        }
    };
    const own = createMemo(() =>
        rectToMap(frame(), viewportRect(props.viewport(), props.container()))
    );

    return (
        <div class="relative overflow-hidden rounded-lg border border-darius-border bg-darius-bg/95 shadow-xl">
            <button
                type="button"
                class="flex w-full items-center justify-between gap-4 px-2 py-1 text-[11px] text-darius-text-secondary hover:bg-darius-card-hover hover:text-darius-text-primary"
                aria-label={collapsed() ? "Expand minimap" : "Collapse minimap"}
                aria-expanded={!collapsed()}
                onClick={() => {
                    const next = !collapsed();
                    setCollapsed(next);
                    clearHover();
                    try {
                        localStorage.setItem(COLLAPSED_KEY, String(next));
                    } catch {
                        // This preference is optional when storage is unavailable.
                    }
                }}
            >
                <span>Minimap</span>
                <Show when={collapsed()} fallback={<ChevronDown size={12} />}>
                    <ChevronUp size={12} />
                </Show>
            </button>
            <Show when={!collapsed()}>
                <div class="relative">
                    <svg
                        ref={svgRef}
                        width={frame().width}
                        height={frame().height}
                        role="img"
                        aria-label="Canvas minimap. Drag to pan, click a draft or group to go there."
                        class="block cursor-pointer touch-none select-none overflow-hidden"
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={(event) => finishPress(event)}
                        onPointerCancel={(event) => finishPress(event, true)}
                        onLostPointerCapture={(event) => finishPress(event, true)}
                        onPointerLeave={() => {
                            if (!press) clearHover();
                        }}
                    >
                        <Index each={groups()}>
                            {(block) => (
                                <g style={{ "pointer-events": "none" }}>
                                    <rect
                                        {...block().rect}
                                        rx={2}
                                        fill={
                                            block().item.kind === "series"
                                                ? "rgba(224,56,72,0.16)"
                                                : "rgba(155,80,192,0.14)"
                                        }
                                        stroke={
                                            props.markedGroups?.().has(block().item.id)
                                                ? "#F06830"
                                                : block().item.kind === "series"
                                                  ? "rgba(224,56,72,0.6)"
                                                  : "rgba(155,80,192,0.55)"
                                        }
                                        stroke-width={
                                            props.markedGroups?.().has(block().item.id)
                                                ? 1.5
                                                : 1
                                        }
                                    />
                                    <Show
                                        when={
                                            block().item.depth === 0 &&
                                            block().rect.height >= 12 &&
                                            block().rect.width >= 22
                                        }
                                    >
                                        <text
                                            x={block().rect.x + 3}
                                            y={block().rect.y + 9}
                                            font-size="9"
                                            font-weight="600"
                                            fill="#F0E8E0"
                                        >
                                            {truncate(
                                                block().item.label,
                                                block().rect.width - 6
                                            )}
                                        </text>
                                    </Show>
                                </g>
                            )}
                        </Index>
                        <Index each={drafts()}>
                            {(block) => (
                                <rect
                                    {...block().rect}
                                    fill={
                                        props.markedIds?.().has(block().item.id)
                                            ? "#F06830"
                                            : "rgba(184,168,176,0.5)"
                                    }
                                    style={{ "pointer-events": "none" }}
                                />
                            )}
                        </Index>
                        <Index each={props.people()}>
                            {(person) => {
                                const clipped = createMemo(() =>
                                    clipToFrame(
                                        frame(),
                                        rectToMap(
                                            frame(),
                                            viewportRect(
                                                person().viewport,
                                                props.container()
                                            )
                                        )
                                    )
                                );
                                const marker = createMemo(() => {
                                    const clip = clipped();
                                    return clip.kind === "outside" ? clip.marker : null;
                                });
                                const visibleRect = createMemo(() => {
                                    const clip = clipped();
                                    return clip.kind === "outside" ? null : clip.rect;
                                });
                                return (
                                    <g style={{ "pointer-events": "none" }}>
                                        <title>
                                            {person().name} · {person().note}
                                        </title>
                                        <Show when={marker()}>
                                            {(point) => (
                                                <circle
                                                    cx={point().x}
                                                    cy={point().y}
                                                    r={3}
                                                    fill={person().color}
                                                />
                                            )}
                                        </Show>
                                        <Show when={visibleRect()}>
                                            {(rect) => (
                                                <>
                                                    <rect
                                                        {...rect()}
                                                        fill={
                                                            person().live
                                                                ? person().color
                                                                : "none"
                                                        }
                                                        fill-opacity={0.1}
                                                        stroke={person().color}
                                                        stroke-width={1.5}
                                                        stroke-dasharray={
                                                            person().live
                                                                ? undefined
                                                                : "3 2"
                                                        }
                                                        opacity={person().live ? 1 : 0.75}
                                                    />
                                                    <text
                                                        x={Math.max(
                                                            2,
                                                            Math.min(
                                                                frame().width - 100,
                                                                rect().x + 2
                                                            )
                                                        )}
                                                        y={Math.max(
                                                            10,
                                                            Math.min(
                                                                frame().height - 3,
                                                                rect().y +
                                                                    rect().height +
                                                                    9
                                                            )
                                                        )}
                                                        font-size="9"
                                                        font-weight="600"
                                                        fill={person().color}
                                                    >
                                                        {truncate(
                                                            `${person().name.split(" ")[0]} · ${person().note}`,
                                                            100
                                                        )}
                                                    </text>
                                                </>
                                            )}
                                        </Show>
                                    </g>
                                );
                            }}
                        </Index>
                        <rect
                            {...own()}
                            fill="rgba(240,232,224,0.06)"
                            stroke="#F0E8E0"
                            stroke-width={1.5}
                            style={{ "pointer-events": "none" }}
                        />
                    </svg>
                    <Show when={hoverItem()}>
                        {(item) => (
                            <div class="pointer-events-none absolute left-1 top-1 max-w-[calc(100%-8px)] truncate rounded bg-darius-bg/95 px-1.5 py-0.5 text-[11px] text-darius-text-primary">
                                {[...item().path, item().label].join(" › ")}
                                <Show when={item().teams}>
                                    <span class="text-darius-text-secondary">
                                        {" "}
                                        · {item().teams}
                                    </span>
                                </Show>
                            </div>
                        )}
                    </Show>
                </div>
            </Show>
        </div>
    );
};
