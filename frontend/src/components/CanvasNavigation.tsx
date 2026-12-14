import {
    Show,
    createEffect,
    createMemo,
    createSignal,
    on,
    onCleanup,
    onMount,
    type Accessor
} from "solid-js";
import type { CanvasChanges } from "@draft-sim/shared-types";
import { useQuery } from "@tanstack/solid-query";
import { Compass } from "lucide-solid";
import type { Viewport } from "../utils/schemas";
import type { CardLayout } from "../utils/canvasCardLayout";
import type { CanvasTree } from "../utils/canvasTree";
import {
    buildNavIndex,
    fitViewport,
    relativeTime,
    type NavItem,
    type WorldRect
} from "../utils/canvasNav";
import {
    fetchCanvasUsers,
    markAllCanvasChangesSeen,
    markCanvasChangesSeen
} from "../utils/actions";
import {
    advanceDwell,
    changeMeta,
    isLookedAt,
    resolveChanges,
    withSeen,
    worldViewRect,
    type ChangeState
} from "../utils/canvasChanges";
import { presenceColor } from "../utils/presence";
import { useCanvasSocket } from "../providers/CanvasSocketProvider";
import { CanvasMinimap, type MinimapPerson } from "./CanvasMinimap";
import { CanvasGoToPalette, type PaletteSection } from "./CanvasGoToPalette";

const FLASH_MS = 1800;

export type CanvasNavigationProps = {
    canvasId: Accessor<string>;
    tree: Accessor<CanvasTree>;
    cardLayout: Accessor<CardLayout>;
    viewport: Accessor<Viewport>;
    setViewport: (viewport: Viewport) => void;
    persistViewport: (viewport: Viewport) => void;
    flyTo: (viewport: Viewport) => void;
    selfId: Accessor<string | undefined>;
    isLocalMode: Accessor<boolean>;
    /** The canvas load's "changed since your last visit" (undefined between loads). */
    changes: Accessor<CanvasChanges | null | undefined>;
};

type Highlight = { rect: WorldRect; kind: "hover" | "flash" };

/** Screen-space navigation, outside the canvas world and its card render paths. */
export const CanvasNavigation = (props: CanvasNavigationProps) => {
    let rootRef: HTMLDivElement | undefined;
    const [size, setSize] = createSignal({ width: 0, height: 0 });
    onMount(() => {
        if (!rootRef) return;
        const element = rootRef;
        const measure = () =>
            setSize({ width: element.clientWidth, height: element.clientHeight });
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        onCleanup(() => observer.disconnect());
    });
    const items = createMemo(() => buildNavIndex(props.tree(), props.cardLayout()));
    const { presenceUsers, remoteViewportOf } = useCanvasSocket();
    const usersQuery = useQuery(() => ({
        queryKey: ["canvasUsers", props.canvasId()],
        enabled: !props.isLocalMode() && props.canvasId() !== "",
        queryFn: () => fetchCanvasUsers(props.canvasId()),
        staleTime: 30_000,
        refetchInterval: 60_000
    }));
    const [now, setNow] = createSignal(Date.now());
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    onCleanup(() => clearInterval(clock));
    const people = createMemo<MinimapPerson[]>(() => {
        if (props.isLocalMode()) return [];
        const self = props.selfId();
        const online = new Set(presenceUsers().map((user) => user.userId));
        const result: MinimapPerson[] = [];
        for (const user of presenceUsers()) {
            if (user.userId === self) continue;
            const viewport = remoteViewportOf(user.userId);
            if (!viewport) continue;
            result.push({
                id: user.userId,
                name: user.displayName,
                color: presenceColor(user.userId),
                viewport,
                live: true,
                note: "here now"
            });
        }
        for (const user of usersQuery.data ?? []) {
            if (user.id === self || online.has(user.id) || !user.lastViewport) continue;
            const lastAccessed = Date.parse(user.lastAccessedAt);
            result.push({
                id: user.id,
                name: user.display_name ?? user.name,
                color: presenceColor(user.id),
                viewport: user.lastViewport,
                live: false,
                note: Number.isFinite(lastAccessed)
                    ? relativeTime(lastAccessed, now())
                    : "earlier"
            });
        }
        return result;
    });

    const [highlight, setHighlight] = createSignal<Highlight | null>(null);
    let flashTimer: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => clearTimeout(flashTimer));
    const hover = (rect: WorldRect | null) => {
        if (!rect) {
            if (highlight()?.kind === "hover") setHighlight(null);
            return;
        }
        clearTimeout(flashTimer);
        setHighlight({ rect, kind: "hover" });
    };
    const onGo = (item: NavItem) => {
        // Selection hooks in here later, for both palette and minimap commits.
        props.flyTo(fitViewport(item.bounds, size()));
        clearTimeout(flashTimer);
        setHighlight({ rect: item.bounds, kind: "flash" });
        flashTimer = setTimeout(() => setHighlight(null), FLASH_MS);
    };
    const screen = (rect: WorldRect) => {
        const viewport = props.viewport();
        return {
            left: `${(rect.x - viewport.x) * viewport.zoom - 6}px`,
            top: `${(rect.y - viewport.y) * viewport.zoom - 6}px`,
            width: `${rect.width * viewport.zoom + 12}px`,
            height: `${rect.height * viewport.zoom + 12}px`
        };
    };

    const [paletteOpen, setPaletteOpen] = createSignal(false);
    let paletteOrigin: Viewport | null = null;
    let previewMoved = false;
    const openPalette = () => {
        if (paletteOpen()) return;
        paletteOrigin = { ...props.viewport() };
        previewMoved = false;
        setPaletteOpen(true);
    };
    const cancelPalette = (origin: Viewport | null) => {
        setPaletteOpen(false);
        hover(null);
        if (origin) props.flyTo(origin);
    };
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform + navigator.userAgent);
    const shortcut = isMac ? "⌘K" : "Ctrl K";
    onMount(() => {
        const onKey = (event: KeyboardEvent) => {
            if (
                (event.ctrlKey || event.metaKey) &&
                !event.shiftKey &&
                !event.altKey &&
                event.key.toLowerCase() === "k"
            ) {
                event.preventDefault();
                event.stopPropagation();
                if (event.repeat) return;
                if (paletteOpen()) cancelPalette(previewMoved ? paletteOrigin : null);
                else openPalette();
            }
        };
        window.addEventListener("keydown", onKey, true);
        onCleanup(() => window.removeEventListener("keydown", onKey, true));
    });

    // ---- Changed since your last visit -------------------------------------
    // The canvas load carries this member's cutoff and seen times; socket
    // snapshots replace the canvas payload without them, so keep our own copy
    // for this canvas. What changed is worked out live from the drafts' edit
    // stamps, so an off-screen edit by someone else lights up without a reload.
    const [changeState, setChangeState] = createSignal<ChangeState | null>(null);
    createEffect(
        on(
            () => props.canvasId(),
            () => setChangeState(null)
        )
    );
    createEffect(() => {
        const payload = props.changes();
        if (payload === undefined || changeState() !== null) return;
        setChangeState(payload);
    });
    const changes = createMemo(() =>
        props.isLocalMode()
            ? []
            : resolveChanges(props.tree().drafts, items(), changeState(), props.selfId())
    );
    const changedIds = createMemo<ReadonlySet<string>>(
        () => new Set(changes().map(({ item }) => item.id))
    );
    const changedGroups = createMemo<ReadonlySet<string>>(
        () => new Set(changes().flatMap(({ item }) => item.ancestorIds))
    );
    const clearChanges = (ids: string[]) => {
        const eventOf = new Map(changes().map(({ item, event }) => [item.id, event.iso]));
        const seen = ids.flatMap((id) => {
            const at = eventOf.get(id);
            return at ? [{ id, at }] : [];
        });
        if (seen.length === 0) return;
        setChangeState((prev) => (prev ? withSeen(prev, seen) : prev));
        void markCanvasChangesSeen(props.canvasId(), seen).catch(() => {
            // Best effort: the draft only shows as changed again on reload.
        });
    };
    const markAllSeen = () => {
        const latest = changes().reduce<string | null>(
            (max, { event }) =>
                max === null || Date.parse(event.iso) > Date.parse(max) ? event.iso : max,
            null
        );
        if (latest) setChangeState((prev) => (prev ? { since: latest, seen: {} } : prev));
        void markAllCanvasChangesSeen(props.canvasId())
            .then(({ since }) =>
                setChangeState((prev) =>
                    prev && Date.parse(since) > Date.parse(prev.since)
                        ? { since, seen: {} }
                        : prev
                )
            )
            .catch(() => {});
    };
    const changeSections = (): PaletteSection[] =>
        changes().length === 0
            ? []
            : [
                  {
                      title: `Changes (${changes().length})`,
                      rows: changes().map(({ item }) => item),
                      action: { label: "Mark all seen", onClick: markAllSeen }
                  }
              ];
    const changeById = createMemo(
        () => new Map(changes().map(({ event, item }) => [item.id, event]))
    );
    const nameOf = (userId: string) =>
        presenceUsers().find((user) => user.userId === userId)?.displayName ??
        (() => {
            const user = usersQuery.data?.find((member) => member.id === userId);
            return user ? (user.display_name ?? user.name) : undefined;
        })();
    const changeRowMeta = (item: NavItem) => {
        const event = changeById().get(item.id);
        if (!event) return null;
        return (
            <span class="flex items-center gap-1.5 text-[11px] text-darius-ember">
                <span class="h-1.5 w-1.5 rounded-full bg-darius-ember" />
                {changeMeta(event, nameOf, now())}
            </span>
        );
    };
    // Dwell: a changed draft mostly on screen for DWELL_MS clears, at any
    // zoom. Paused while the palette is open, so browsing its Changes list
    // with the arrow keys doesn't pull rows out from under the cursor.
    let dwellSince = new Map<string, number>();
    let dwellTimer: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => clearTimeout(dwellTimer));
    const [dwellTick, setDwellTick] = createSignal(0);
    createEffect(() => {
        dwellTick();
        clearTimeout(dwellTimer);
        const current = changes();
        const box = size();
        if (paletteOpen() || current.length === 0 || box.width === 0) {
            dwellSince = new Map();
            return;
        }
        const view = worldViewRect(props.viewport(), box);
        const inView = new Set(
            current
                .filter(({ item }) => isLookedAt(item.bounds, view))
                .map(({ item }) => item.id)
        );
        const step = advanceDwell(dwellSince, inView, Date.now());
        dwellSince = step.since;
        if (step.due.length > 0) clearChanges(step.due);
        if (step.nextAt !== null) {
            dwellTimer = setTimeout(
                () => setDwellTick((n) => n + 1),
                Math.max(0, step.nextAt - Date.now())
            );
        }
    });

    return (
        <div
            ref={rootRef}
            class="pointer-events-none absolute inset-0 z-[35] overflow-hidden"
        >
            {/* Key on the highlight, not its projection: a flight must not restart the flash. */}
            <Show when={highlight()} keyed>
                {(current) => (
                    <div
                        class="absolute rounded-xl border-2"
                        classList={{
                            "border-darius-ember shadow-[0_0_0_4px_rgba(240,104,48,0.25),0_0_32px_rgba(240,104,48,0.45)] canvas-nav-flash":
                                current.kind === "flash",
                            "border-darius-purple-bright/90 shadow-[0_0_0_3px_rgba(155,80,192,0.25)]":
                                current.kind === "hover"
                        }}
                        style={screen(current.rect)}
                    />
                )}
            </Show>
            <div class="pointer-events-auto absolute bottom-4 right-4 flex flex-col items-end gap-2">
                <Show when={size().width > 0}>
                    <CanvasMinimap
                        items={items}
                        people={people}
                        markedIds={changedIds}
                        markedGroups={changedGroups}
                        viewport={props.viewport}
                        container={size}
                        onPan={props.setViewport}
                        onPanEnd={props.persistViewport}
                        onFlyTo={onGo}
                        onFlyToViewport={props.flyTo}
                        onHover={hover}
                    />
                </Show>
                <div class="flex items-center gap-2">
                    <Show when={changes().length > 0}>
                        <button
                            type="button"
                            class="flex items-center gap-1.5 rounded-lg border border-darius-ember/50 bg-darius-bg/95 px-3 py-2 text-xs text-darius-text-primary shadow-lg transition-colors hover:bg-darius-card-hover"
                            onClick={openPalette}
                            title="Changed since your last visit"
                        >
                            <span class="h-2 w-2 rounded-full bg-darius-ember" />
                            {changes().length}{" "}
                            {changes().length === 1 ? "change" : "changes"}
                        </button>
                    </Show>
                    <button
                        type="button"
                        class="flex items-center gap-1.5 rounded-lg border border-darius-border bg-darius-bg/95 px-3 py-2 text-xs text-darius-text-primary shadow-lg transition-colors hover:bg-darius-card-hover"
                        onClick={openPalette}
                        title={`Go to… (${shortcut})`}
                    >
                        <Compass size={14} />
                        Go to
                        <kbd class="ml-1 rounded border border-darius-border px-1 text-[10px] text-darius-text-secondary">
                            {shortcut}
                        </kbd>
                    </button>
                </div>
            </div>
            <Show when={paletteOpen()}>
                <CanvasGoToPalette
                    items={items}
                    viewport={props.viewport}
                    onPreview={(item) => {
                        previewMoved = true;
                        props.flyTo(fitViewport(item.bounds, size()));
                        hover(item.bounds);
                    }}
                    onHover={(item) => hover(item?.bounds ?? null)}
                    onCommit={(item) => {
                        setPaletteOpen(false);
                        onGo(item);
                    }}
                    onCancel={cancelPalette}
                    leadingSections={changeSections}
                    rowMeta={changeRowMeta}
                />
            </Show>
        </div>
    );
};
