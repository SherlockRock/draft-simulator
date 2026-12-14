import {
    Show,
    For,
    createSignal,
    createMemo,
    createEffect,
    Accessor,
    JSX
} from "solid-js";
import { Trash2, Settings } from "lucide-solid";
import { GameTypeChip } from "./GameTypeChip";
import { scaledStrokePx } from "../utils/viewport";
import { resizeHandleWorldPx } from "../utils/resizeHandle";
import { ResizeGrip } from "./ResizeGrip";
import { CanvasDraft, CanvasGroup, AnchorType } from "../utils/schemas";
import {
    GRID_HEADER_HEIGHT,
    GridItem,
    isGridGroup,
    cellToPosition,
    rowsOfItems,
    MIN_GROUP_WIDTH,
    MIN_GROUP_HEIGHT,
    DEFAULT_GROUP_WIDTH,
    DEFAULT_GROUP_HEIGHT
} from "../utils/gridLayout";
import { hintRowOffsets, rowMetricsAt } from "../utils/gridRows";
import { containerContentsLabel, isContainerEmpty } from "../utils/containerContents";
import { GROUP_BORDER_WIDTH, cardWidth } from "../utils/helpers";
import { groupInsetPx } from "../utils/canvasTree";
import type { CardLayout } from "../utils/canvasCardLayout";
import {
    ZoomedOutBandDetail,
    ZoomedOutBandName,
    ZoomedOutGroupBand
} from "./ZoomedOutGroupBand";

type CustomGroupContainerProps = {
    isSelected?: () => boolean;
    group: CanvasGroup;
    drafts: CanvasDraft[];
    /**
     * Direct child GROUPS. `drafts` cannot stand in for them and neither can
     * `gridItems`, which `Canvas.tsx` passes as `[]` for every free-layout
     * container — exactly where a Group-only container is most visible.
     */
    childGroupCount: number;
    /** Direct child notes, counted independently of Cards and nested Groups. */
    childAnnotationCount: number;
    zoom: Accessor<number>;
    /** Zoomed out: a name band replaces the header (utils/zoomedOutNames.ts). */
    zoomedOutName?: Accessor<boolean>;
    isPanning: boolean;
    onGroupMouseDown: (groupId: string, e: MouseEvent) => void;
    onBodyMouseDown: (e: MouseEvent) => void;
    onDeleteGroup: (groupId: string) => void;
    onEditDisabledChampions: (groupId: string) => void;
    onRenameGroup: (groupId: string, newName: string) => void;
    onResizeGroup: (
        groupId: string,
        width: number,
        height: number,
        positionX?: number,
        leftEdgeDelta?: number
    ) => void;
    onResizeEnd: (
        groupId: string,
        width: number,
        height: number,
        positionX?: number,
        leftEdgeDelta?: number
    ) => void;
    canEdit: () => boolean;
    isConnectionMode: boolean;
    isDragTarget: boolean;
    // A member of this group is being dragged (intra-group drag) — the
    // grid hints should show even though the group isn't the drag target.
    isDragSource: boolean;
    isExitingSource: boolean;
    // Children as footprint stamps, and the column count they were stamped
    // against. Both come from the parent rather than being recomputed here:
    // this overlay is what the user aims at, so it must not be able to disagree
    // with the resolver about which columns exist. It used to carry its own
    // inlined `max(gridCols + 1, colsFromWidth(...))`, which is now one term
    // short of `effectiveGridCols`.
    gridItems: GridItem[];
    gridCols: number;
    contentMinWidth: number;
    contentMinHeight: number;
    maxLeftEdgeDelta: number;
    onSelectAnchor?: (groupId: string, anchorType: AnchorType) => void;
    isGroupSelected?: boolean;
    sourceAnchor?: { type: AnchorType } | null;
    editingGroupId?: Accessor<string | null>;
    onEditingComplete?: () => void;
    cardLayout: () => CardLayout;
    children: JSX.Element;
};

// The resize clamp and the sizing rule must agree, or a container could be
// auto-sized below the smallest size the user can drag it back to (5a-0).
const MIN_WIDTH = MIN_GROUP_WIDTH;
const MIN_HEIGHT = MIN_GROUP_HEIGHT;
export const CUSTOM_GROUP_HEADER_HEIGHT = GRID_HEADER_HEIGHT;
const HEADER_HEIGHT = CUSTOM_GROUP_HEADER_HEIGHT;
const PADDING = 16;

export const CustomGroupContainer = (props: CustomGroupContainerProps) => {
    const [isEditing, setIsEditing] = createSignal(false);
    const [editName, setEditName] = createSignal(props.group.name);
    const [localWidth, setLocalWidth] = createSignal<number | null>(null);
    const [localHeight, setLocalHeight] = createSignal<number | null>(null);
    const [isResizeClamped, setIsResizeClamped] = createSignal(false);

    createEffect(() => {
        if (props.editingGroupId?.() === props.group.id) {
            setEditName(props.group.name);
            setIsEditing(true);
        }
    });

    const showBand = () => (props.zoomedOutName?.() ?? false) && !isEditing();
    const groupWidth = () => localWidth() ?? props.group.width ?? DEFAULT_GROUP_WIDTH;
    const groupHeight = () => localHeight() ?? props.group.height ?? DEFAULT_GROUP_HEIGHT;

    const handleNameClick = () => {
        if (!props.canEdit()) return;
        setEditName(props.group.name);
        setIsEditing(true);
    };

    const handleNameBlur = () => {
        const newName = editName().trim();
        if (newName && newName !== props.group.name) {
            props.onRenameGroup(props.group.id, newName);
        }
        setIsEditing(false);
        props.onEditingComplete?.();
    };

    const handleNameKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            (e.target as HTMLInputElement).blur();
        } else if (e.key === "Escape") {
            setEditName(props.group.name);
            setIsEditing(false);
            props.onEditingComplete?.();
        }
    };

    const effectiveMinWidth = () => Math.max(MIN_WIDTH, props.contentMinWidth);
    const effectiveMinHeight = () => Math.max(MIN_HEIGHT, props.contentMinHeight);

    const handleResizeMouseDown = (e: MouseEvent, edge: "left" | "right") => {
        if (e.button !== 0) return;
        if (!props.canEdit()) return;
        e.preventDefault();
        e.stopPropagation();

        const startX = e.clientX;
        const startY = e.clientY;
        const startWidth = groupWidth();
        const startHeight = groupHeight();
        const startPositionX = props.group.positionX;
        const startMaxLeftEdgeDelta = props.maxLeftEdgeDelta;
        const zoom = props.zoom();

        const handleMouseMove = (moveEvent: MouseEvent) => {
            const deltaX = (moveEvent.clientX - startX) / zoom;
            const deltaY = (moveEvent.clientY - startY) / zoom;
            const rawWidth = edge === "left" ? startWidth - deltaX : startWidth + deltaX;
            const rawHeight = startHeight + deltaY;
            const minW =
                edge === "left"
                    ? Math.max(MIN_WIDTH, startWidth - startMaxLeftEdgeDelta)
                    : effectiveMinWidth();
            const minH = effectiveMinHeight();
            const newWidth = Math.max(minW, rawWidth);
            const newHeight = Math.max(minH, rawHeight);
            const widthDelta = startWidth - newWidth;
            const newPositionX =
                edge === "left" ? startPositionX + widthDelta : undefined;
            const leftEdgeDelta = edge === "left" ? widthDelta : undefined;
            setIsResizeClamped(rawWidth < minW || rawHeight < minH);
            setLocalWidth(newWidth);
            setLocalHeight(newHeight);
            props.onResizeGroup(
                props.group.id,
                newWidth,
                newHeight,
                newPositionX,
                leftEdgeDelta
            );
        };

        const handleMouseUp = () => {
            const finalWidth = groupWidth();
            const finalHeight = groupHeight();
            const finalPositionX =
                edge === "left" ? startPositionX + (startWidth - finalWidth) : undefined;
            const finalLeftEdgeDelta =
                edge === "left" ? startWidth - finalWidth : undefined;
            setIsResizeClamped(false);
            setLocalWidth(null);
            setLocalHeight(null);
            props.onResizeEnd(
                props.group.id,
                finalWidth,
                finalHeight,
                finalPositionX,
                finalLeftEdgeDelta
            );
            window.removeEventListener("mousemove", handleMouseMove);
            window.removeEventListener("mouseup", handleMouseUp);
        };

        window.addEventListener("mousemove", handleMouseMove);
        window.addEventListener("mouseup", handleMouseUp);
    };

    /**
     * What this container holds, of all three kinds. The three empty-state surfaces
     * below used to read `props.drafts.length` alone, so a container holding
     * only nested Groups or notes drew a dashed border, reported "0 drafts" and
     * replaced the children with "Drag drafts here".
     */
    const contents = createMemo(() => ({
        drafts: props.drafts.length,
        groups: props.childGroupCount,
        annotations: props.childAnnotationCount
    }));

    const isGrid = () => isGridGroup(props.group);

    /**
     * Drop-hint rectangles: every row BAND the group currently shows, crossed
     * with its columns.
     *
     * §6.0a rule 2 — a hint is `{ top, height }` from the row model, not
     * `cellToPosition(row).y` and one card. A row holding a series is much
     * taller than a card, and a uniform hint would both sit in the wrong place
     * and promise the wrong size for the drop about to happen.
     *
     * `hintRowOffsets` supplies the occupied rows, every interior gap row, and
     * the growth rows that fit `groupHeight()` — which tracks a LIVE resize,
     * because `handleResizeGroup` writes height on every mousemove and the
     * resolver reads the same store value, so the hints and the drop cannot
     * disagree.
     *
     * Columns still come from the parent's `effectiveGridCols`, for the same
     * store-width reason; the x axis is untouched by §6.0a.
     */
    const hintCells = createMemo<{ left: number; top: number; height: number }[]>(() => {
        if (!isGrid()) return [];
        const layout = props.cardLayout();
        const bands = hintRowOffsets(
            rowsOfItems([...props.gridItems], layout),
            groupHeight(),
            layout
        );
        const out: { left: number; top: number; height: number }[] = [];
        for (const band of bands) {
            for (let col = 0; col < props.gridCols; col++) {
                out.push({
                    left: cellToPosition({ row: 0, col }, layout).x,
                    top: band.offset,
                    height: band.height
                });
            }
        }
        return out;
    });

    /**
     * The row bands this container's labels and hints share. Recomputed from
     * the items rather than passed in, so the labels cannot drift from the
     * hints drawn beside them.
     */
    const rowBands = createMemo(() =>
        isGrid() ? rowsOfItems([...props.gridItems], props.cardLayout()) : []
    );

    // Resize-clamped wins over drag-target, matching the order the two ring-2
    // classList entries used to resolve in.
    const highlightOutline = createMemo((): JSX.CSSProperties => {
        const color = props.isSelected?.()
            ? "rgb(155 80 192)"
            : isResizeClamped()
              ? "rgb(239 68 68 / 0.3)" // red-500/30
              : props.isDragTarget
                ? "rgb(155 80 192 / 0.3)" // purple-bright/30
                : null;
        if (color === null) return {};
        return {
            "outline-style": "solid",
            "outline-color": color,
            "outline-width": `${scaledStrokePx(props.isSelected?.() ? 3 : 2, props.zoom())}px`
        };
    });

    return (
        <div
            data-group-id={props.group.id}
            class="group-container absolute z-20 rounded-xl border-2 bg-darius-card/90 shadow-xl"
            classList={{
                "border-darius-border":
                    !props.isDragTarget && !props.isExitingSource && !isResizeClamped(),
                "border-red-500": isResizeClamped(),
                "border-darius-purple-bright": props.isDragTarget,
                "border-darius-border opacity-75": props.isExitingSource,
                "border-dashed": isContainerEmpty(contents())
            }}
            style={{
                // World coordinates — .canvas-world applies the viewport transform.
                left: `${props.group.positionX}px`,
                top: `${props.group.positionY}px`,
                width: `${groupWidth()}px`,
                height: `${groupHeight()}px`,
                // Floored outline, for the same reason as the card's highlight
                // ring: a Tailwind ring is a world-space box-shadow, so it
                // painted at 2 * zoom device px and dropped out below ~1px.
                // The structural `border-2` is deliberately NOT compensated — it
                // reads as part of the group rather than as an affordance, and
                // scaling it would change how the canvas looks at every zoom.
                ...highlightOutline()
            }}
        >
            {/* Zoomed out, a band replaces the header: the header plus, for a
                grid, its top padding (all the layout reserves above row 0).
                A rename in progress keeps the real header. */}
            <Show when={showBand()}>
                <ZoomedOutGroupBand
                    bandPx={groupInsetPx(props.group) - GROUP_BORDER_WIDTH}
                    widthPx={groupWidth()}
                    onMouseDown={(e) => props.onGroupMouseDown(props.group.id, e)}
                >
                    <ZoomedOutBandName>{props.group.name}</ZoomedOutBandName>
                    <ZoomedOutBandDetail class="text-darius-text-secondary">
                        {containerContentsLabel(contents())}
                    </ZoomedOutBandDetail>
                </ZoomedOutGroupBand>
            </Show>
            {/* Header */}
            <div
                class="flex items-center justify-between rounded-t-xl border-b border-darius-border/80 bg-darius-bg/70 px-3"
                classList={{ invisible: showBand() }}
                style={{
                    height: `${HEADER_HEIGHT}px`,
                    cursor: props.canEdit() ? "move" : "default"
                }}
                onMouseDown={(e) => {
                    if (!isEditing()) {
                        props.onGroupMouseDown(props.group.id, e);
                    }
                }}
            >
                <div class="flex min-w-0 flex-1 items-center gap-2">
                    <Show
                        when={isEditing()}
                        fallback={
                            <span
                                class="cursor-text truncate font-semibold text-darius-text-primary"
                                onClick={handleNameClick}
                            >
                                {props.group.name}
                            </span>
                        }
                    >
                        <input
                            type="text"
                            value={editName()}
                            onInput={(e) => setEditName(e.currentTarget.value)}
                            onBlur={handleNameBlur}
                            onKeyDown={handleNameKeyDown}
                            class="w-full select-text rounded border border-darius-border bg-darius-card px-1 font-semibold text-darius-text-primary outline-none focus:border-darius-purple-bright"
                            autofocus
                        />
                    </Show>
                    <span class="flex-shrink-0 text-xs text-darius-text-secondary">
                        {containerContentsLabel(contents())}
                    </span>
                    {/* Only when tagged — an untagged custom group looks as before. */}
                    <GameTypeChip gameType={props.group.metadata.gameType} />
                </div>

                <Show when={props.canEdit()}>
                    <div class="flex items-center gap-1">
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                props.onEditDisabledChampions(props.group.id);
                            }}
                            class="rounded p-1 text-darius-purple-bright transition-colors hover:bg-darius-card-hover hover:text-darius-text-primary"
                            title="Disabled champions"
                        >
                            <Settings size={16} />
                        </button>
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                props.onDeleteGroup(props.group.id);
                            }}
                            class="rounded p-1 text-darius-text-secondary transition-colors hover:bg-darius-card-hover hover:text-darius-crimson"
                            title="Delete group"
                        >
                            <Trash2 size={16} />
                        </button>
                    </div>
                </Show>
            </div>

            {/* Drag-time grid cell hints (under the cards) */}
            <Show when={isGrid() && (props.isDragTarget || props.isDragSource)}>
                <div class="pointer-events-none absolute inset-0">
                    <For each={hintCells()}>
                        {(hint) => (
                            <div
                                class="absolute rounded-lg border-2 border-dashed border-darius-border/40"
                                style={{
                                    left: `${hint.left}px`,
                                    top: `${hint.top}px`,
                                    width: `${cardWidth(props.cardLayout())}px`,
                                    height: `${hint.height}px`
                                }}
                            />
                        )}
                    </For>
                </div>
            </Show>

            {/* Row / column labels rendered just outside the container edges.
                Hidden zoomed out: at ~3px on screen they are only noise. */}
            <Show when={isGrid() && !props.zoomedOutName?.()}>
                <For each={props.group.metadata.colLabels ?? []}>
                    {(label, i) => (
                        <Show when={label.trim().length > 0}>
                            <div
                                class="pointer-events-none absolute -top-6 truncate text-center text-xs font-semibold text-darius-text-secondary"
                                style={{
                                    left: `${cellToPosition({ row: 0, col: i() }, props.cardLayout()).x}px`,
                                    width: `${cardWidth(props.cardLayout())}px`
                                }}
                            >
                                {label}
                            </div>
                        </Show>
                    )}
                </For>
                <For each={props.group.metadata.rowLabels ?? []}>
                    {(label, i) => (
                        <Show when={label.trim().length > 0}>
                            <div
                                class="pointer-events-none absolute -ml-2 max-w-32 -translate-x-full truncate text-right text-xs font-semibold text-darius-text-secondary"
                                style={{
                                    left: "0px",
                                    // Centred on the row's BAND, and looked up
                                    // by LATTICE INDEX — `rowMetricsAt` resolves
                                    // an occupied row, an interior gap row and a
                                    // row past the end alike. Indexing
                                    // `rowBands()` positionally would point at
                                    // the wrong row the moment a row is empty,
                                    // and a label for a row that has since
                                    // emptied would vanish or stack at 0.
                                    top: `${(() => {
                                        const band = rowMetricsAt(
                                            rowBands(),
                                            i(),
                                            props.cardLayout()
                                        );
                                        return band.offset + band.height / 2;
                                    })()}px`
                                }}
                            >
                                {label}
                            </div>
                        </Show>
                    )}
                </For>
            </Show>

            {/* Content area */}
            <div
                class="relative"
                classList={{
                    "cursor-grab": !props.isPanning,
                    "cursor-grabbing": props.isPanning
                }}
                style={{
                    height: `${groupHeight() - HEADER_HEIGHT}px`,
                    padding: `${PADDING}px`
                }}
                onMouseDown={(e) => {
                    const target = e.target;
                    if (
                        !(target instanceof Element) ||
                        !target.closest(
                            '[data-canvas-slot-root="true"], [data-canvas-drag-root="true"], input, button, select, textarea'
                        )
                    ) {
                        props.onBodyMouseDown(e);
                    }
                }}
            >
                <Show
                    when={!isContainerEmpty(contents())}
                    fallback={
                        <div class="flex h-full items-center justify-center text-sm text-darius-text-secondary">
                            Drag drafts here
                        </div>
                    }
                >
                    {props.children}
                </Show>
            </div>

            {/* Group anchor points for connections */}
            <Show when={props.isConnectionMode && props.onSelectAnchor}>
                <GroupAnchorPoints
                    groupId={props.group.id}
                    width={groupWidth()}
                    height={groupHeight()}
                    zoom={props.zoom()}
                    onSelectAnchor={props.onSelectAnchor!}
                    isSelected={props.isGroupSelected ?? false}
                    sourceAnchor={props.sourceAnchor ?? null}
                />
            </Show>

            {/* Resize handle — in grid mode, resizing taller exposes empty rows */}
            <Show when={props.canEdit()}>
                {/*
                  Both grips are screen-constant now, via the same rule the
                  annotation's uses. They were a fixed `h-4 w-4`, which is 16
                  WORLD px and therefore 1.6 screen px at MIN_ZOOM — not a
                  pointer target at all. A container is far larger than its
                  shortest side's cap, so in practice this is purely the zoom
                  rule.
                */}
                <ResizeGrip
                    corner="sw"
                    size={resizeHandleWorldPx(
                        props.zoom(),
                        Math.min(groupWidth(), groupHeight())
                    )}
                    onMouseDown={(e) => handleResizeMouseDown(e, "left")}
                />
                <ResizeGrip
                    corner="se"
                    size={resizeHandleWorldPx(
                        props.zoom(),
                        Math.min(groupWidth(), groupHeight())
                    )}
                    onMouseDown={(e) => handleResizeMouseDown(e, "right")}
                />
            </Show>
        </div>
    );
};

export const GroupAnchorPoints = (props: {
    groupId: string;
    width: number;
    height: number;
    zoom: number;
    onSelectAnchor: (groupId: string, anchorType: AnchorType) => void;
    isSelected: boolean;
    sourceAnchor: { type: AnchorType } | null;
}) => {
    const anchorSize = () => Math.max(8, 10 / props.zoom);

    const anchorClass = (type: AnchorType) =>
        `pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full border border-darius-border/70 shadow-[0_0_0_1px_rgba(26,16,24,0.55)] ${
            props.isSelected && props.sourceAnchor?.type === type
                ? "bg-darius-purple-bright"
                : "bg-darius-ember hover:bg-darius-crimson"
        }`;

    return (
        // z-20: above the zoomed-out name band (z-10), which would otherwise
        // cover the top anchor's lower half.
        <div class="pointer-events-none absolute inset-0 z-20">
            {/* Top */}
            <div
                class={anchorClass("top")}
                style={{
                    width: `${anchorSize()}px`,
                    height: `${anchorSize()}px`,
                    left: `${props.width / 2}px`,
                    top: "0px"
                }}
                onMouseDown={(e) => {
                    e.stopPropagation();
                    props.onSelectAnchor(props.groupId, "top");
                }}
            />
            {/* Bottom */}
            <div
                class={anchorClass("bottom")}
                style={{
                    width: `${anchorSize()}px`,
                    height: `${anchorSize()}px`,
                    left: `${props.width / 2}px`,
                    top: `${props.height}px`
                }}
                onMouseDown={(e) => {
                    e.stopPropagation();
                    props.onSelectAnchor(props.groupId, "bottom");
                }}
            />
            {/* Left */}
            <div
                class={anchorClass("left")}
                style={{
                    width: `${anchorSize()}px`,
                    height: `${anchorSize()}px`,
                    left: "0px",
                    top: `${props.height / 2}px`
                }}
                onMouseDown={(e) => {
                    e.stopPropagation();
                    props.onSelectAnchor(props.groupId, "left");
                }}
            />
            {/* Right */}
            <div
                class={anchorClass("right")}
                style={{
                    width: `${anchorSize()}px`,
                    height: `${anchorSize()}px`,
                    left: `${props.width}px`,
                    top: `${props.height / 2}px`
                }}
                onMouseDown={(e) => {
                    e.stopPropagation();
                    props.onSelectAnchor(props.groupId, "right");
                }}
            />
        </div>
    );
};
