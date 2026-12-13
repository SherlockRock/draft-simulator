import type { CanvasChange } from "@draft-sim/shared-types";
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

/** "Alex · 2h ago", or "League sync · 2h ago" when nobody made the edit. */
export const changeMeta = (change: CanvasChange, now: number): string => {
    const who =
        change.editorId === null ? "League sync" : (change.editorName ?? "A co-coach");
    const at = Date.parse(change.at);
    return Number.isFinite(at) ? `${who} · ${relativeTime(at, now)}` : who;
};

/** The changes still on the canvas, newest first, each with its nav item. */
export const resolveChanges = (
    changes: readonly CanvasChange[],
    items: readonly NavItem[],
    cleared: ReadonlySet<string>
): { change: CanvasChange; item: NavItem }[] => {
    const drafts = new Map<string, NavItem>();
    for (const item of items) if (item.kind === "draft") drafts.set(item.id, item);
    const result: { change: CanvasChange; item: NavItem }[] = [];
    for (const change of changes) {
        if (cleared.has(change.draftId)) continue;
        const item = drafts.get(change.draftId);
        if (item) result.push({ change, item });
    }
    return result;
};
