import {
    For,
    Show,
    createEffect,
    createMemo,
    createSignal,
    createUniqueId,
    on,
    onCleanup,
    onMount,
    untrack,
    type Accessor,
    type JSX
} from "solid-js";
import { Folder, LayoutGrid, Search, Swords } from "lucide-solid";
import type { Viewport } from "../utils/schemas";
import { searchNavIndex, type NavItem } from "../utils/canvasNav";

export type PaletteSection = {
    title: string;
    rows: NavItem[];
    /** A small button at the right of the section header. */
    action?: { label: string; onClick: () => void };
};

type CanvasGoToPaletteProps = {
    items: Accessor<NavItem[]>;
    viewport: Accessor<Viewport>;
    onPreview: (item: NavItem) => void;
    onHover: (item: NavItem | null) => void;
    onCommit: (item: NavItem) => void;
    onCancel: (origin: Viewport | null) => void;
    leadingSections?: Accessor<PaletteSection[]>;
    rowMeta?: (item: NavItem) => JSX.Element | null;
};

export const CanvasGoToPalette = (props: CanvasGoToPaletteProps) => {
    let inputRef: HTMLInputElement | undefined;
    let panelRef: HTMLDivElement | undefined;
    const listId = `canvas-goto-${createUniqueId()}`;
    // Snapshot once per open, before any arrow-key previews move the viewport.
    const origin = untrack(() => ({ ...props.viewport() }));
    let moved = false;
    const [query, setQuery] = createSignal("");
    const [selected, setSelected] = createSignal(-1);
    const sections = createMemo<PaletteSection[]>(() => {
        const q = query().trim();
        if (q) return [{ title: "Results", rows: searchNavIndex(props.items(), q) }];
        const structure = props
            .items()
            .filter((item) => item.kind !== "draft" && item.depth === 0)
            .sort((a, b) => a.label.localeCompare(b.label));
        return [
            ...(props.leadingSections?.() ?? []),
            ...(structure.length ? [{ title: "Groups", rows: structure }] : [])
        ];
    });
    // Drafts are reachable only by typing; an empty list must not read as "empty canvas".
    const draftCount = createMemo(
        () => props.items().filter((item) => item.kind === "draft").length
    );
    // Assign global indices once, including duplicate items in extension sections.
    const indexedSections = createMemo(() => {
        let index = 0;
        return sections().map((section) => ({
            title: section.title,
            action: section.action,
            rows: section.rows.map((item) => ({ item, index: index++ }))
        }));
    });
    const flat = createMemo(() => indexedSections().flatMap((section) => section.rows));
    const activeIndex = () => (selected() < flat().length ? selected() : -1);
    createEffect(on(query, () => setSelected(-1), { defer: true }));

    const cancel = () => props.onCancel(moved ? origin : null);
    const select = (index: number) => {
        const rows = flat();
        if (!rows.length) return;
        const next = Math.max(0, Math.min(rows.length - 1, index));
        setSelected(next);
        moved = true;
        props.onPreview(rows[next].item);
        document
            .getElementById(`${listId}-${next}`)
            ?.scrollIntoView?.({ block: "nearest" });
    };
    const onKeyDown = (event: KeyboardEvent) => {
        event.stopPropagation();
        if (event.key === "ArrowDown") {
            event.preventDefault();
            select(activeIndex() + 1);
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            select(activeIndex() - 1);
        } else if (event.key === "Enter") {
            event.preventDefault();
            const row = flat()[Math.max(0, activeIndex())];
            if (row) props.onCommit(row.item);
        } else if (event.key === "Escape") {
            event.preventDefault();
            cancel();
        }
    };
    onMount(() => {
        const previousFocus = document.activeElement;
        inputRef?.focus();
        const onOutside = (event: PointerEvent) => {
            if (event.target instanceof Node && !panelRef?.contains(event.target))
                cancel();
        };
        document.addEventListener("pointerdown", onOutside);
        onCleanup(() => {
            document.removeEventListener("pointerdown", onOutside);
            if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
                previousFocus.focus();
        });
    });

    const kindIcon = (item: NavItem) => {
        if (item.kind === "series")
            return <Swords size={14} class="text-darius-crimson" />;
        if (item.kind === "group")
            return <Folder size={14} class="text-darius-purple-bright" />;
        return <LayoutGrid size={14} class="text-darius-text-secondary" />;
    };

    return (
        <div
            class="pointer-events-auto absolute inset-0 z-50 flex items-start justify-center bg-darius-bg/30 pt-[12vh]"
            onKeyDown={onKeyDown}
            onKeyUp={(event) => event.stopPropagation()}
            onKeyPress={(event) => event.stopPropagation()}
        >
            <div
                ref={panelRef}
                class="flex max-h-[70vh] w-[min(600px,calc(100%-32px))] flex-col overflow-hidden rounded-xl border border-darius-border bg-darius-card shadow-[0_16px_40px_rgba(0,0,0,0.6)]"
            >
                <div class="flex items-center gap-2 border-b border-darius-border px-3 py-2.5">
                    <Search size={16} class="text-darius-text-secondary" />
                    <input
                        ref={inputRef}
                        type="text"
                        role="combobox"
                        aria-label="Go to a team, series, group or draft"
                        aria-expanded="true"
                        aria-autocomplete="list"
                        aria-controls={listId}
                        aria-activedescendant={
                            activeIndex() >= 0 ? `${listId}-${activeIndex()}` : undefined
                        }
                        value={query()}
                        placeholder="Go to a team, series, group or draft…"
                        class="min-w-0 flex-1 bg-transparent text-sm text-darius-text-primary placeholder:text-darius-text-secondary/70 focus:outline-none"
                        onInput={(event) => {
                            setQuery(event.currentTarget.value);
                            props.onHover(null);
                        }}
                    />
                    <kbd class="rounded border border-darius-border px-1.5 text-[10px] text-darius-text-secondary">
                        Esc
                    </kbd>
                </div>
                <div
                    id={listId}
                    role="listbox"
                    aria-label="Canvas destinations"
                    class="custom-scrollbar min-h-0 flex-1 overflow-y-auto py-1"
                >
                    <For each={indexedSections()}>
                        {(section) => (
                            <div role="group" aria-label={section.title} class="py-1">
                                <div class="flex items-center justify-between px-3 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-darius-text-secondary">
                                    <span>{section.title}</span>
                                    <Show when={section.action}>
                                        {(action) => (
                                            <button
                                                type="button"
                                                class="rounded px-1.5 py-0.5 normal-case tracking-normal text-darius-text-secondary transition-colors hover:bg-darius-card-hover hover:text-darius-text-primary"
                                                onMouseDown={(event) =>
                                                    event.preventDefault()
                                                }
                                                onClick={() => action().onClick()}
                                            >
                                                {action().label}
                                            </button>
                                        )}
                                    </Show>
                                </div>
                                <For each={section.rows}>
                                    {({ item, index }) => (
                                        <button
                                            id={`${listId}-${index}`}
                                            type="button"
                                            role="option"
                                            tabIndex={-1}
                                            aria-selected={activeIndex() === index}
                                            class="flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors"
                                            classList={{
                                                "bg-darius-purple/30":
                                                    activeIndex() === index,
                                                "hover:bg-darius-card-hover":
                                                    activeIndex() !== index
                                            }}
                                            onMouseDown={(event) =>
                                                event.preventDefault()
                                            }
                                            onMouseEnter={() => props.onHover(item)}
                                            onMouseLeave={() => props.onHover(null)}
                                            onClick={() => props.onCommit(item)}
                                        >
                                            <span class="shrink-0">{kindIcon(item)}</span>
                                            <span class="flex min-w-0 flex-1 flex-col">
                                                <span class="flex min-w-0 items-baseline gap-2">
                                                    <span class="truncate text-sm text-darius-text-primary">
                                                        {item.label}
                                                    </span>
                                                    <Show
                                                        when={
                                                            item.teams &&
                                                            !item.label.includes(
                                                                item.teams
                                                            )
                                                        }
                                                    >
                                                        <span class="truncate text-xs text-darius-text-secondary">
                                                            {item.teams}
                                                        </span>
                                                    </Show>
                                                </span>
                                                <Show when={item.path.length > 0}>
                                                    <span class="truncate text-[11px] text-darius-text-secondary/80">
                                                        {item.path.join(" › ")}
                                                    </span>
                                                </Show>
                                            </span>
                                            <span class="shrink-0">
                                                {props.rowMeta?.(item)}
                                            </span>
                                        </button>
                                    )}
                                </For>
                            </div>
                        )}
                    </For>
                    <Show when={flat().length === 0}>
                        <div class="px-3 py-6 text-center text-sm text-darius-text-secondary">
                            <Show
                                when={query().trim()}
                                fallback={
                                    draftCount() > 0
                                        ? `Type to search ${draftCount()} ${draftCount() === 1 ? "draft" : "drafts"}`
                                        : "Nothing on this canvas yet."
                                }
                            >
                                Nothing called “{query().trim()}” on this canvas.
                            </Show>
                        </div>
                    </Show>
                </div>
                <div class="border-t border-darius-border px-3 py-1.5 text-[11px] text-darius-text-secondary">
                    ↑↓ preview · Enter go · Esc back
                </div>
            </div>
        </div>
    );
};
