import {
    For,
    JSX,
    Show,
    createEffect,
    createMemo,
    createSignal,
    on,
    onCleanup,
    onMount
} from "solid-js";
import { ChevronRight } from "lucide-solid";

/**
 * The floating toolbar: one row of actions for the current selection (or the
 * item hovered for 800 ms).
 *
 * Rendered in SCREEN space as a sibling of `.canvas-world`, so it is the same
 * size at every zoom and costs one small layer however many cards are on
 * screen. Canvas owns what is targeted and what each action does; this only
 * places the row next to a container-relative screen rect.
 */

export type ScreenRect = { left: number; top: number; width: number; height: number };

export type ToolbarMenuItem = {
    id: string;
    label: string;
    onSelect: () => void;
};

export type ToolbarAction = {
    id: string;
    label: string;
    icon?: JSX.Element;
    onClick?: () => void;
    /** A drag handle: a left press starts the gesture (the toolbar steps
     *  aside while it runs). Takes the place of `onClick`. */
    onDragStart?: (e: MouseEvent) => void;
    /** A submenu opened under the row instead of a click action. */
    /** A submenu under the row. `items` runs only when it opens. */
    menu?: { items: () => ToolbarMenuItem[]; empty: string; heading: string };
    disabled?: boolean;
    danger?: boolean;
    /** Show the text beside the icon (default: icon only, text as tooltip). */
    showLabel?: boolean;
    /** Tooltip; defaults to the label. Use it to mention a shortcut. */
    title?: string;
    separatorBefore?: boolean;
};

type SelectionToolbarProps = {
    anchor: ScreenRect;
    heading?: string | null;
    actions: ToolbarAction[];
    /** Changes whenever the target changes, so an open submenu closes. */
    targetKey: string;
    onPointerEnter?: () => void;
    onPointerLeave?: () => void;
};

const GAP_PX = 10;
const EDGE_PX = 8;

export const SelectionToolbar = (props: SelectionToolbarProps) => {
    let ref: HTMLDivElement | undefined;
    const [size, setSize] = createSignal({ width: 0, height: 0 });
    const [container, setContainer] = createSignal({ width: 0, height: 0 });
    const [openMenu, setOpenMenu] = createSignal<string | null>(null);

    createEffect(
        on(
            () => props.targetKey,
            () => setOpenMenu(null),
            { defer: true }
        )
    );

    onMount(() => {
        if (!ref) return;
        const el = ref;
        const parent = el.parentElement;
        const measure = () => {
            setSize({ width: el.offsetWidth, height: el.offsetHeight });
            if (parent)
                setContainer({ width: parent.clientWidth, height: parent.clientHeight });
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        if (parent) observer.observe(parent);
        onCleanup(() => observer.disconnect());
    });

    // Above the target, centred; below it when there is no room above; pinned
    // inside the canvas so a target hanging off an edge keeps a reachable bar.
    const position = createMemo(() => {
        const a = props.anchor;
        const s = size();
        const c = container();
        const aboveTop = a.top - GAP_PX - s.height;
        const top =
            aboveTop >= EDGE_PX
                ? aboveTop
                : Math.min(a.top + a.height + GAP_PX, c.height - s.height - EDGE_PX);
        const centred = a.left + a.width / 2 - s.width / 2;
        const left = Math.max(EDGE_PX, Math.min(centred, c.width - s.width - EDGE_PX));
        return { left, top: Math.max(EDGE_PX, top) };
    });

    // Fully off screen: hide rather than pin a bar for something you can't see.
    const offscreen = createMemo(() => {
        const a = props.anchor;
        const c = container();
        return (
            a.left + a.width < 0 ||
            a.top + a.height < 0 ||
            a.left > c.width ||
            a.top > c.height
        );
    });

    const activeMenu = createMemo(() => {
        const menu = props.actions.find((action) => action.id === openMenu())?.menu;
        return menu ? { ...menu, items: menu.items() } : null;
    });

    return (
        <div
            ref={ref}
            data-selection-toolbar="true"
            role="toolbar"
            aria-label={props.heading ?? "Selection actions"}
            class="absolute z-[45] flex max-w-[min(32rem,calc(100%-1rem))] select-none flex-col gap-1 rounded-xl border border-darius-border bg-darius-card p-1 shadow-[0_10px_30px_rgba(0,0,0,0.55)]"
            classList={{ invisible: offscreen() || size().width === 0 }}
            style={{ left: `${position().left}px`, top: `${position().top}px` }}
            // The canvas' own mousedown starts a marquee and clears the
            // selection; neither should happen from a press on the toolbar.
            onMouseDown={(e) => e.stopPropagation()}
            onPointerEnter={() => props.onPointerEnter?.()}
            onPointerLeave={() => props.onPointerLeave?.()}
            onContextMenu={(e) => e.preventDefault()}
            onWheel={(e) => e.stopPropagation()}
        >
            <div class="flex flex-wrap items-center gap-0.5">
                <Show when={props.heading}>
                    {(heading) => (
                        <span class="max-w-48 truncate whitespace-nowrap px-2 text-xs font-semibold text-darius-text-secondary">
                            {heading()}
                        </span>
                    )}
                </Show>
                <For each={props.actions}>
                    {(action) => (
                        <>
                            <Show when={action.separatorBefore}>
                                <span class="mx-0.5 h-5 w-px bg-darius-border" />
                            </Show>
                            <button
                                type="button"
                                title={action.title ?? action.label}
                                aria-label={action.label}
                                aria-haspopup={action.menu ? "menu" : undefined}
                                aria-expanded={
                                    action.menu ? openMenu() === action.id : undefined
                                }
                                disabled={action.disabled}
                                data-toolbar-action={action.id}
                                onMouseDown={(e) => {
                                    if (!action.onDragStart || e.button !== 0) return;
                                    setOpenMenu(null);
                                    action.onDragStart(e);
                                }}
                                onClick={() => {
                                    if (action.menu) {
                                        setOpenMenu((id) =>
                                            id === action.id ? null : action.id
                                        );
                                        return;
                                    }
                                    setOpenMenu(null);
                                    action.onClick?.();
                                }}
                                class="flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                                classList={{
                                    "text-darius-crimson hover:bg-darius-crimson/15":
                                        !!action.danger,
                                    "text-darius-text-primary hover:bg-darius-card-hover":
                                        !action.danger,
                                    "bg-darius-purple/30": openMenu() === action.id,
                                    "cursor-move": !!action.onDragStart
                                }}
                            >
                                {action.icon}
                                <Show when={action.showLabel || !action.icon}>
                                    <span>{action.label}</span>
                                </Show>
                                <Show when={action.menu}>
                                    <ChevronRight size={12} class="opacity-60" />
                                </Show>
                            </button>
                        </>
                    )}
                </For>
            </div>
            <Show when={activeMenu()}>
                {(menu) => (
                    <div
                        role="menu"
                        aria-label={menu().heading}
                        class="flex max-h-64 flex-col gap-0.5 overflow-y-auto border-t border-darius-border px-0.5 pb-0.5 pt-1"
                    >
                        <span class="px-2 pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-darius-text-secondary">
                            {menu().heading}
                        </span>
                        <Show
                            when={menu().items.length > 0}
                            fallback={
                                <span class="px-2 py-1.5 text-xs text-darius-text-secondary">
                                    {menu().empty}
                                </span>
                            }
                        >
                            <For each={menu().items}>
                                {(item) => (
                                    <button
                                        type="button"
                                        role="menuitem"
                                        class="truncate rounded-md px-2 py-1.5 text-left text-xs text-darius-text-primary hover:bg-darius-card-hover"
                                        onClick={() => {
                                            setOpenMenu(null);
                                            item.onSelect();
                                        }}
                                    >
                                        {item.label}
                                    </button>
                                )}
                            </For>
                        </Show>
                    </div>
                )}
            </Show>
        </div>
    );
};
