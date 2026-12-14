import {
    Component,
    For,
    Show,
    createEffect,
    createMemo,
    createSignal,
    on,
    onCleanup
} from "solid-js";
import { Portal } from "solid-js/web";
import { LANES, type Lane } from "@draft-sim/shared-types";
import { RoleIcon } from "./RoleIcon";
import { laneRole } from "../utils/draftLanes";
import { ROLE_LABELS } from "../utils/championRoles";
import { Crown, X } from "lucide-solid";
import { getSplashUrl, resolveChampion } from "../utils/constants";
import type { SlotPhase } from "../utils/canvasSearch";
import type { RemoteFocus } from "../hooks/useInputFocusPresence";
import { RemoteFocusMarker } from "./RemoteFocusMarker";
import BlankSquare from "/src/assets/BlankSquare.webp";

export type SlotDisplayMode = "full" | "compact" | "wide-art";

type CanvasSlotProps = {
    /** Champion id ("" = empty). Legacy name values resolve via resolveChampion. */
    pick: string;
    label: string;
    displayMode?: SlotDisplayMode;
    side?: "team1" | "team2";
    disabled: boolean;
    /** This slot is the picker's current advance target. */
    isPickerTarget: boolean;
    /** Search match highlight; picks and bans styled distinctly. */
    searchHighlight?: SlotPhase | null;
    lane?: Lane | null;
    canEditLane?: boolean;
    onLaneChange?: (lane: Lane | null) => void;
    /** Co-coaches whose champion picker is open on this slot. */
    remoteFocus?: RemoteFocus | null;
    /** World-space scale for the name tag, so it stays legible zoomed out. */
    remoteFocusTagScale?: number;
    /**
     * Line width in world px for the focus ring and the first-pick underline:
     * scaledStrokePx(2, zoom), so neither thins below a visible screen width
     * when zoomed out.
     */
    strokePx?: number;
    /** Series games: this slot is the game's first pick (gold underline). */
    firstPick?: boolean;
    /** Series games: the winning side's first ban, which carries the crown. */
    winner?: boolean;
    onOpen: () => void;
    onClear: () => void;
};

/** Gold shared by the first-pick underline here and on the mosaic tile. */
export const FIRST_PICK_GOLD = "#F5B841";

/**
 * A thin gold line along the bottom of the series game's first-pick slot: enough
 * to find the first pick while reading the picks, without changing the slot.
 *
 * While a co-coach's focus ring is on the slot, the line is drawn above the ring
 * and lifted just clear of its inner edge (`liftPx` = the ring's width), so the
 * first pick stays readable while someone is picking there. Its thickness is
 * `heightPx` (the zoom-scaled stroke), so it doesn't vanish when zoomed out.
 */
const FirstPickUnderline: Component<{ heightPx: number; liftPx?: number }> = (props) => (
    <div
        data-first-pick-mark="slot"
        aria-hidden="true"
        class="pointer-events-none absolute inset-x-1.5 rounded-full"
        classList={{
            "bottom-px z-[3]": props.liftPx === undefined,
            "z-[7]": props.liftPx !== undefined
        }}
        style={{
            "background-color": FIRST_PICK_GOLD,
            height: `${props.heightPx}px`,
            bottom: props.liftPx !== undefined ? `${props.liftPx + 1}px` : undefined
        }}
    />
);

const SlotTint: Component<{
    isPickerTarget: boolean;
    searchHighlight: SlotPhase | null;
}> = (props) => (
    <Show when={props.isPickerTarget || props.searchHighlight !== null}>
        <div
            class="pointer-events-none absolute inset-0 z-[2]"
            classList={{
                "bg-darius-ember/25":
                    props.isPickerTarget || props.searchHighlight === "pick",
                "bg-darius-crimson/25":
                    !props.isPickerTarget && props.searchHighlight === "ban"
            }}
        />
    </Show>
);

export const CanvasSlot: Component<CanvasSlotProps> = (props) => {
    const isCompact = createMemo(() => props.displayMode === "compact");
    const isWideArt = createMemo(() => props.displayMode === "wide-art");
    const underlineLift = () => (props.remoteFocus ? (props.strokePx ?? 2) : undefined);

    const [laneMenuOpen, setLaneMenuOpen] = createSignal(false);
    const [laneMenuPosition, setLaneMenuPosition] = createSignal({ left: 0, top: 0 });
    let laneButton: HTMLButtonElement | undefined;
    let laneMenu: HTMLDivElement | undefined;

    const closeLaneMenu = () => setLaneMenuOpen(false);
    createEffect(on([() => props.pick, () => props.canEditLane], closeLaneMenu));
    createEffect(() => {
        if (!laneMenuOpen()) return;
        const outside = (event: PointerEvent) => {
            if (
                event.target instanceof Node &&
                !laneButton?.contains(event.target) &&
                !laneMenu?.contains(event.target)
            ) {
                closeLaneMenu();
            }
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closeLaneMenu();
            laneButton?.focus();
        };
        document.addEventListener("pointerdown", outside, true);
        document.addEventListener("keydown", escape, true);
        window.addEventListener("resize", closeLaneMenu);
        window.addEventListener("scroll", closeLaneMenu, true);
        queueMicrotask(() => laneMenu?.querySelector("button")?.focus());
        onCleanup(() => {
            document.removeEventListener("pointerdown", outside, true);
            document.removeEventListener("keydown", escape, true);
            window.removeEventListener("resize", closeLaneMenu);
            window.removeEventListener("scroll", closeLaneMenu, true);
        });
    });
    const toggleLaneMenu = (event: MouseEvent) => {
        event.stopPropagation();
        if (!props.canEditLane) return;
        const rect =
            event.currentTarget instanceof HTMLElement
                ? event.currentTarget.getBoundingClientRect()
                : null;
        if (!rect) return;
        setLaneMenuPosition({
            left: Math.max(8, Math.min(rect.left, window.innerWidth - 184)),
            top:
                rect.bottom + 224 < window.innerHeight
                    ? rect.bottom + 4
                    : Math.max(8, rect.top - 224)
        });
        setLaneMenuOpen((open) => !open);
    };
    const chooseLane = (lane: Lane | null) => {
        props.onLaneChange?.(lane);
        closeLaneMenu();
        laneButton?.focus();
    };

    const selectedChampion = createMemo(() =>
        props.pick !== "" ? (resolveChampion(props.pick) ?? null) : null
    );

    const retryChampionImage = (e: Event & { currentTarget: HTMLImageElement }) => {
        const img = e.currentTarget;
        if (img.dataset.retried === "true") return;
        img.dataset.retried = "true";
        const src = img.src;
        window.setTimeout(() => {
            img.src = "";
            img.src = src;
        }, 1500);
    };

    const openSlot = () => {
        if (!props.disabled) props.onOpen();
    };

    const clear = (e: MouseEvent) => {
        e.stopPropagation();
        props.onClear();
    };

    const stopMouseDown = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
    };

    return (
        <div
            data-canvas-slot-root="true"
            class="group/lane-slot relative flex min-h-0 w-full min-w-0"
            classList={{
                "h-full flex-1": !isCompact(),
                "cursor-not-allowed": props.disabled
            }}
            onMouseDown={(e) => e.stopPropagation()}
        >
            <Show
                when={isCompact()}
                fallback={
                    <Show
                        when={isWideArt()}
                        fallback={
                            /* ---- full ---- */
                            <div
                                class="relative flex h-full min-h-0 w-full min-w-0 items-center gap-2 overflow-hidden rounded-lg border bg-darius-bg px-2 py-1 text-left text-sm shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]"
                                onClick={openSlot}
                                classList={{
                                    "border-darius-border":
                                        !props.isPickerTarget && !props.searchHighlight,
                                    "cursor-pointer hover:border-darius-purple-bright/60":
                                        !props.disabled,
                                    "border-darius-ember/70 ring-2 ring-darius-ember":
                                        props.isPickerTarget,
                                    "border-darius-ember/80 ring-2 ring-darius-ember/90":
                                        !props.isPickerTarget &&
                                        props.searchHighlight === "pick",
                                    "border-darius-crimson/80 ring-2 ring-darius-crimson/90":
                                        !props.isPickerTarget &&
                                        props.searchHighlight === "ban"
                                }}
                            >
                                <SlotTint
                                    isPickerTarget={props.isPickerTarget}
                                    searchHighlight={props.searchHighlight ?? null}
                                />
                                <Show when={props.firstPick}>
                                    <FirstPickUnderline
                                        heightPx={props.strokePx ?? 2}
                                        liftPx={underlineLift()}
                                    />
                                </Show>
                                <div
                                    class="relative z-[3] flex min-w-0 flex-1 items-center gap-2"
                                    classList={{
                                        "flex-row-reverse": props.side === "team2"
                                    }}
                                >
                                    <Show
                                        when={selectedChampion()}
                                        fallback={
                                            <img
                                                src={BlankSquare}
                                                alt="blank"
                                                class="h-6 w-6 shrink-0 rounded-md opacity-70"
                                            />
                                        }
                                    >
                                        {(champ) => (
                                            <img
                                                src={champ().img}
                                                alt={champ().name}
                                                class="h-6 w-6 shrink-0 rounded-md"
                                                onError={retryChampionImage}
                                            />
                                        )}
                                    </Show>
                                    <Show when={props.winner}>
                                        <Crown
                                            size={14}
                                            data-winner-mark="slot"
                                            aria-label="Won"
                                            class="shrink-0 text-darius-ember"
                                        />
                                    </Show>
                                    <div
                                        class="h-6 min-w-0 flex-1 truncate px-1 leading-6"
                                        classList={{
                                            "text-right": props.side === "team2",
                                            "text-darius-text-primary":
                                                selectedChampion() !== null,
                                            "text-darius-text-secondary":
                                                selectedChampion() === null
                                        }}
                                    >
                                        {selectedChampion()?.name ?? props.label}
                                    </div>
                                </div>
                                <Show
                                    when={selectedChampion() !== null && !props.disabled}
                                >
                                    <button
                                        type="button"
                                        onMouseDown={stopMouseDown}
                                        onClick={clear}
                                        class="relative z-[4] flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-darius-text-primary transition-all hover:text-darius-purple-bright"
                                        classList={{
                                            "order-first": props.side === "team2"
                                        }}
                                        aria-label={`Clear ${props.label}`}
                                    >
                                        <X size={16} />
                                    </button>
                                </Show>
                            </div>
                        }
                    >
                        {/* ---- wide-art ---- */}
                        <div class="relative flex h-full min-h-0 w-full flex-1">
                            <div
                                class="relative flex h-full min-h-0 w-full flex-1 items-end overflow-hidden rounded-xl border-2 bg-darius-bg text-left transition-all"
                                onClick={openSlot}
                                classList={{
                                    "border-darius-border shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]":
                                        !props.isPickerTarget && !props.searchHighlight,
                                    "cursor-pointer hover:shadow-[0_12px_30px_rgba(0,0,0,0.3)]":
                                        !props.disabled,
                                    "border-darius-ember/70 ring-2 ring-darius-ember":
                                        props.isPickerTarget,
                                    "border-darius-ember/80 ring-2 ring-darius-ember/90":
                                        !props.isPickerTarget &&
                                        props.searchHighlight === "pick",
                                    "border-darius-crimson/80 ring-2 ring-darius-crimson/90":
                                        !props.isPickerTarget &&
                                        props.searchHighlight === "ban"
                                }}
                            >
                                <div class="absolute inset-0 bg-darius-bg" />
                                <Show when={selectedChampion()}>
                                    {(champ) => (
                                        <img
                                            src={getSplashUrl(champ().name)}
                                            alt={champ().name}
                                            class="absolute -inset-2 block h-[calc(100%+1rem)] w-[calc(100%+1rem)] max-w-none object-cover object-[center_25%]"
                                            onError={retryChampionImage}
                                            classList={{
                                                "-translate-x-[15%] scale-[1.25]":
                                                    props.side === "team1",
                                                "translate-x-[15%] scale-[1.25]":
                                                    props.side === "team2"
                                            }}
                                        />
                                    )}
                                </Show>
                                <div class="absolute inset-0 bg-darius-bg/35" />
                                {/* Series winner: the slot's top corner, straight
                                    above the B1 / R1 label (same px-3 inset). On red
                                    it steps inward past the clear button. */}
                                <Show when={props.winner}>
                                    <Crown
                                        size={18}
                                        data-winner-mark="slot"
                                        aria-label="Won"
                                        class="absolute top-2 z-[3] text-darius-ember drop-shadow-lg"
                                        classList={{
                                            "left-3": props.side !== "team2",
                                            "right-3":
                                                props.side === "team2" &&
                                                (selectedChampion() === null ||
                                                    props.disabled),
                                            "right-9":
                                                props.side === "team2" &&
                                                selectedChampion() !== null &&
                                                !props.disabled
                                        }}
                                    />
                                </Show>
                                <SlotTint
                                    isPickerTarget={props.isPickerTarget}
                                    searchHighlight={props.searchHighlight ?? null}
                                />
                                <Show when={props.firstPick}>
                                    <FirstPickUnderline
                                        heightPx={props.strokePx ?? 2}
                                        liftPx={underlineLift()}
                                    />
                                </Show>
                                <div
                                    class="relative z-[3] flex w-full items-end px-3 py-2"
                                    classList={{
                                        "flex-row-reverse": props.side === "team2"
                                    }}
                                >
                                    <div
                                        class="min-w-0 truncate drop-shadow-lg"
                                        classList={{
                                            "text-right": props.side === "team2",
                                            "text-base font-semibold tracking-wide text-darius-text-primary":
                                                selectedChampion() !== null,
                                            "text-sm font-semibold uppercase tracking-[0.2em] text-darius-text-secondary":
                                                selectedChampion() === null
                                        }}
                                    >
                                        {selectedChampion()?.name ?? props.label}
                                    </div>
                                </div>
                            </div>
                            <Show when={selectedChampion() !== null && !props.disabled}>
                                <button
                                    type="button"
                                    onMouseDown={stopMouseDown}
                                    onClick={clear}
                                    class="absolute right-2 top-2 z-[4] flex h-5 w-5 items-center justify-center rounded-full border border-darius-border/80 bg-darius-bg/85 bg-darius-card text-darius-text-primary"
                                    aria-label={`Clear ${props.label}`}
                                >
                                    <X size={12} />
                                </button>
                            </Show>
                        </div>
                    </Show>
                }
            >
                {/* ---- compact ---- */}
                <div class="relative">
                    <div
                        class="relative flex h-[30px] w-[30px] items-center justify-center overflow-hidden rounded-lg border bg-darius-bg p-[2px]"
                        onClick={openSlot}
                        classList={{
                            "border-darius-border/80":
                                !props.isPickerTarget && !props.searchHighlight,
                            "cursor-pointer": !props.disabled,
                            "border-darius-ember/70 ring-2 ring-darius-ember":
                                props.isPickerTarget,
                            "border-darius-ember/80 ring-2 ring-darius-ember/90":
                                !props.isPickerTarget && props.searchHighlight === "pick",
                            "border-darius-crimson/80 ring-2 ring-darius-crimson/90":
                                !props.isPickerTarget && props.searchHighlight === "ban"
                        }}
                    >
                        <Show
                            when={selectedChampion()}
                            fallback={
                                <img
                                    src={BlankSquare}
                                    alt="blank"
                                    class="h-full w-full rounded-md object-cover opacity-70"
                                />
                            }
                        >
                            {(champ) => (
                                <img
                                    src={champ().img}
                                    alt={champ().name}
                                    class="h-full w-full rounded-md object-cover"
                                    onError={retryChampionImage}
                                />
                            )}
                        </Show>
                        <SlotTint
                            isPickerTarget={props.isPickerTarget}
                            searchHighlight={props.searchHighlight ?? null}
                        />
                    </div>
                    <Show when={props.winner}>
                        <span
                            data-winner-mark="slot"
                            aria-label="Won"
                            class="pointer-events-none absolute -bottom-1 z-[3] flex h-3.5 w-3.5 items-center justify-center rounded-full bg-darius-bg text-darius-ember"
                            classList={{
                                "-left-1": props.side !== "team2",
                                "-right-1": props.side === "team2"
                            }}
                        >
                            <Crown size={9} />
                        </span>
                    </Show>
                    <Show when={selectedChampion() !== null && !props.disabled}>
                        <button
                            type="button"
                            onMouseDown={stopMouseDown}
                            onClick={clear}
                            class="absolute -right-1 -top-1 z-[3] flex h-3.5 w-3.5 items-center justify-center rounded-full border border-darius-border/80 bg-darius-bg bg-darius-card-hover text-darius-text-primary shadow-sm"
                            aria-label={`Clear ${props.label}`}
                        >
                            <X size={10} />
                        </button>
                    </Show>
                </div>
            </Show>
            <Show when={props.remoteFocus}>
                {(focus) => (
                    <RemoteFocusMarker
                        focus={focus()}
                        tagSide={props.side === "team2" ? "right" : "left"}
                        tagVisibleClass="hidden group-hover/lane-slot:block"
                        rounded={isWideArt() ? "rounded-xl" : "rounded-lg"}
                        tagScale={props.remoteFocusTagScale ?? 1}
                        strokePx={props.strokePx ?? 2}
                    />
                )}
            </Show>
            <Show when={props.pick !== "" && (props.lane || props.canEditLane)}>
                {/* Opposite the name, so it never covers it: team1 names sit
                    left, team2 names right (the inner edge either way). */}
                <div
                    class="absolute bottom-0.5 z-[5]"
                    classList={{
                        "right-0.5": props.side === "team1",
                        "left-0.5": props.side !== "team1"
                    }}
                >
                    <Show
                        when={props.canEditLane}
                        fallback={
                            <span class="flex rounded bg-slate-900/90 p-0.5">
                                <Show when={props.lane}>
                                    {(lane) => (
                                        <RoleIcon
                                            role={laneRole(lane())}
                                            active
                                            class={
                                                isCompact()
                                                    ? "h-2.5 w-2.5"
                                                    : "h-3.5 w-3.5"
                                            }
                                        />
                                    )}
                                </Show>
                            </span>
                        }
                    >
                        <button
                            ref={laneButton}
                            type="button"
                            aria-label={`Edit lane for ${selectedChampion()?.name ?? props.pick}`}
                            aria-haspopup="menu"
                            aria-expanded={laneMenuOpen()}
                            title={
                                props.lane
                                    ? ROLE_LABELS[laneRole(props.lane)]
                                    : "Set lane"
                            }
                            class="flex items-center justify-center rounded border bg-slate-900/95 p-0.5 text-slate-200 hover:border-purple-400 focus-visible:opacity-100 focus-visible:outline-purple-400"
                            classList={{
                                "border-slate-600": !!props.lane,
                                "border-dashed border-slate-500 opacity-0 group-hover/lane-slot:opacity-60":
                                    !props.lane
                            }}
                            onPointerDown={(event) => event.stopPropagation()}
                            onMouseDown={stopMouseDown}
                            onClick={toggleLaneMenu}
                        >
                            <Show
                                when={props.lane}
                                fallback={
                                    <span
                                        class={
                                            isCompact()
                                                ? "h-2.5 w-2.5 text-[9px] leading-none"
                                                : "h-3.5 w-3.5 text-xs leading-none"
                                        }
                                    >
                                        +
                                    </span>
                                }
                            >
                                {(lane) => (
                                    <RoleIcon
                                        role={laneRole(lane())}
                                        active
                                        class={
                                            isCompact() ? "h-2.5 w-2.5" : "h-3.5 w-3.5"
                                        }
                                    />
                                )}
                            </Show>
                        </button>
                    </Show>
                </div>
            </Show>
            <Show when={laneMenuOpen() && props.canEditLane}>
                <Portal>
                    <div
                        ref={laneMenu}
                        role="menu"
                        aria-label="Choose lane"
                        class="fixed z-[100] w-44 rounded-lg border border-purple-500/40 bg-slate-800 p-1 shadow-xl"
                        style={{
                            left: `${laneMenuPosition().left}px`,
                            top: `${laneMenuPosition().top}px`
                        }}
                        onPointerDown={(event) => event.stopPropagation()}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={(event) => event.stopPropagation()}
                        onWheel={(event) => event.stopPropagation()}
                    >
                        <For each={LANES}>
                            {(lane) => (
                                <button
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={props.lane === lane}
                                    class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-slate-200 hover:bg-slate-700 focus-visible:bg-slate-700 focus-visible:outline-purple-400"
                                    classList={{
                                        "bg-purple-500/20": props.lane === lane
                                    }}
                                    onClick={() => chooseLane(lane)}
                                >
                                    <RoleIcon
                                        role={laneRole(lane)}
                                        active
                                        class="h-3.5 w-3.5"
                                    />
                                    <span class="flex-1">
                                        {ROLE_LABELS[laneRole(lane)]}
                                    </span>
                                    <Show when={props.lane === lane}>
                                        <span aria-hidden="true">✓</span>
                                    </Show>
                                </button>
                            )}
                        </For>
                        <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={!props.lane}
                            class="mt-1 flex w-full justify-between rounded border-t border-slate-700 px-2 py-1.5 text-left text-xs text-slate-200 hover:bg-slate-700 focus-visible:bg-slate-700 focus-visible:outline-purple-400"
                            classList={{ "bg-purple-500/20": !props.lane }}
                            onClick={() => chooseLane(null)}
                        >
                            No lane{" "}
                            <Show when={!props.lane}>
                                <span aria-hidden="true">✓</span>
                            </Show>
                        </button>
                    </div>
                </Portal>
            </Show>
        </div>
    );
};
