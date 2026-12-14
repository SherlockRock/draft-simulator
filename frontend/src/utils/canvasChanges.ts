import type { Viewport } from "./schemas";
import { relativeTime, type NavItem, type WorldRect } from "./canvasNav";

/**
 * "Changed since your last visit" on the client: which changed drafts the
 * member is looking at, and for how long. The server decides what changed
 * (backend/services/canvasChanges.js); this only clears drafts that sat on
 * screen for DWELL_MS, at any zoom (Rourke, 2026-12-13).
 */

export const DWELL_MS = 1500;

/** Share of a card that must be on screen for it to count as looked at. */
const VISIBLE_SHARE = 0.6;

/** The world rectangle the screen shows. */
export const worldViewRect = (
    viewport: Viewport,
    size: { width: number; height: number }
): WorldRect => ({
    x: viewport.x,
    y: viewport.y,
    width: size.width / viewport.zoom,
    height: size.height / viewport.zoom
});

const overlapArea = (a: WorldRect, b: WorldRect) => {
    const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return width > 0 && height > 0 ? width * height : 0;
};

/**
 * Whether a card is being looked at: most of it is on screen, or (zoomed far
 * in on one card) it fills most of the screen.
 */
export const isLookedAt = (bounds: WorldRect, view: WorldRect): boolean => {
    const overlap = overlapArea(bounds, view);
    if (overlap === 0) return false;
    const cardArea = bounds.width * bounds.height;
    const viewArea = view.width * view.height;
    return (
        (cardArea > 0 && overlap / cardArea >= VISIBLE_SHARE) ||
        (viewArea > 0 && overlap / viewArea >= VISIBLE_SHARE)
    );
};

/**
 * One step of the dwell clock. `since` maps a draft id to when it came into
 * view; ids out of view are dropped, ids newly in view start now. Returns the
 * next map, the ids whose dwell is complete (removed from the map), and when
 * the next one completes (null when nothing is in view).
 */
export const advanceDwell = (
    since: ReadonlyMap<string, number>,
    inView: ReadonlySet<string>,
    now: number,
    dwellMs = DWELL_MS
): { since: Map<string, number>; due: string[]; nextAt: number | null } => {
    const next = new Map<string, number>();
    const due: string[] = [];
    let nextAt: number | null = null;
    for (const id of inView) {
        const start = since.get(id) ?? now;
        if (now - start >= dwellMs) {
            due.push(id);
            continue;
        }
        next.set(id, start);
        const at = start + dwellMs;
        if (nextAt === null || at < nextAt) nextAt = at;
    }
    return { since: next, due, nextAt };
};

/** A card's latest change event: someone's content edit, or its arrival here. */
export type CardEvent = { at: number; iso: string; editorId: string | null };

/** The minimal card shape this module reads (a canvas store CanvasDraft). */
export type ChangeCard = {
    draft_id: string;
    createdAt?: string;
    added_by?: string | null;
    Draft: { last_edited_at?: string | null; last_edited_by?: string | null };
};

const parse = (value: string | null | undefined): number | null => {
    if (!value) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
};

/**
 * The latest change to a card: its last content edit, or a co-coach putting
 * it on the canvas, whichever is later. Null when neither is known.
 */
export const cardEvent = (card: ChangeCard): CardEvent | null => {
    const editAt = parse(card.Draft.last_edited_at);
    const addedAt = card.added_by ? parse(card.createdAt) : null;
    if (addedAt !== null && (editAt === null || addedAt > editAt)) {
        return {
            at: addedAt,
            iso: card.createdAt as string,
            editorId: card.added_by ?? null
        };
    }
    if (editAt === null) return null;
    return {
        at: editAt,
        iso: card.Draft.last_edited_at as string,
        editorId: card.Draft.last_edited_by ?? null
    };
};

/** The member's change state: the cutoff and per-draft seen edit times. */
export type ChangeState = { since: string; seen: Record<string, string> };

/**
 * Changed = someone else's latest event is later than both the cutoff and
 * the edit time last seen on screen. A null editor is a league sync.
 */
export const isChanged = (
    event: CardEvent | null,
    draftId: string,
    state: ChangeState,
    selfId: string | undefined
): boolean => {
    if (!event || (event.editorId !== null && event.editorId === selfId)) return false;
    const since = parse(state.since) ?? Infinity;
    const seen = parse(state.seen[draftId]) ?? -Infinity;
    return event.at > since && event.at > seen;
};

export type ResolvedChange = { item: NavItem; event: CardEvent };

/** The changed drafts on the canvas, newest first, each with its nav item. */
export const resolveChanges = (
    cards: readonly ChangeCard[],
    items: readonly NavItem[],
    state: ChangeState | null,
    selfId: string | undefined
): ResolvedChange[] => {
    if (!state) return [];
    const drafts = new Map<string, NavItem>();
    for (const item of items) if (item.kind === "draft") drafts.set(item.id, item);
    const result: ResolvedChange[] = [];
    for (const card of cards) {
        const event = cardEvent(card);
        if (!isChanged(event, card.draft_id, state, selfId)) continue;
        const item = drafts.get(card.draft_id);
        if (item && event) result.push({ item, event });
    }
    return result.sort((a, b) => b.event.at - a.event.at);
};

/** "Alex · 2h ago", or "League sync · 2h ago" when nobody made the edit. */
export const changeMeta = (
    event: CardEvent,
    nameOf: (userId: string) => string | undefined,
    now: number
): string => {
    const who =
        event.editorId === null ? "League sync" : (nameOf(event.editorId) ?? "Someone");
    return `${who} · ${relativeTime(event.at, now)}`;
};

/** Record drafts as seen at these edit times (the later time wins). */
export const withSeen = (
    state: ChangeState,
    seen: readonly { id: string; at: string }[]
): ChangeState => {
    const next = { ...state.seen };
    for (const { id, at } of seen) {
        const current = parse(next[id]);
        const incoming = parse(at);
        if (incoming !== null && (current === null || incoming > current)) next[id] = at;
    }
    return { ...state, seen: next };
};
