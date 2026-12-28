import type { CanvasDraft, CanvasGroup, Viewport } from "./schemas";
import type { CardLayout } from "./canvasCardLayout";
import {
    cardHeight,
    cardWidth,
    getSeriesDraftWorldPosition,
    getSeriesGroupDimensions
} from "./helpers";
import { ancestorsOf, nodeSize, type CanvasTree } from "./canvasTree";
import { getDraftWorldPosition, sortedSeriesDrafts } from "./canvasWorldPosition";
import { resolveTeamNames } from "./teamNames";
import { clampZoom } from "./viewport";

/** Shared world-space index for the Go to palette and minimap. */

export type WorldRect = { x: number; y: number; width: number; height: number };

export type NavItemKind = "group" | "series" | "draft";

export type NavItem = {
    /** Group id, or the Card's `draft_id`. */
    id: string;
    kind: NavItemKind;
    /** What the thing is called: group name, or the draft's own name. */
    label: string;
    /** Team names when known ("T1 vs G2"), else null. */
    teams: string | null;
    /** Enclosing group names, outermost first. */
    path: string[];
    /** Enclosing group ids, outermost first. */
    ancestorIds: string[];
    bounds: WorldRect;
    depth: number;
};

const teamsLabel = (left?: string, right?: string): string | null => {
    // Default side labels are not useful search terms, for groups or drafts.
    const real = (name?: string) =>
        name && name !== "Team 1" && name !== "Team 2" ? name : undefined;
    left = real(left);
    right = real(right);
    if (left && right) return `${left} vs ${right}`;
    return left ?? right ?? null;
};

const groupTeams = (group: CanvasGroup): string | null => {
    const team1 = group.Team1?.name?.trim() || group.metadata.blueTeamName?.trim();
    const team2 = group.Team2?.name?.trim() || group.metadata.redTeamName?.trim();
    return teamsLabel(team1 || undefined, team2 || undefined);
};

const draftTeams = (card: CanvasDraft, group: CanvasGroup | undefined): string | null => {
    const names = resolveTeamNames(card, group);
    return teamsLabel(names.left, names.right);
};

/**
 * Per-rebuild lookups, so the index is O(nodes × depth) rather than O(N²).
 *
 * `buildNavIndex` reruns on every tree change, including every mousemove of a
 * drag, and `childCardsOf` / `ancestorsOf` each scan the whole store. These
 * reproduce their results exactly; any id the fast path cannot vouch for
 * (a duplicate, or a Card `draft_id` that is also a Group id) falls back to
 * the canonical walk in canvasTree.ts.
 */
const navLookups = (tree: CanvasTree) => {
    // First-wins, like `groupById` (Array.find).
    const firstGroupById = new Map<string, CanvasGroup>();
    for (const group of tree.groups) {
        if (!firstGroupById.has(group.id)) firstGroupById.set(group.id, group);
    }
    const draftIdCount = new Map<string, number>();
    const cardsByGroup = new Map<string, CanvasDraft[]>();
    for (const card of tree.drafts) {
        draftIdCount.set(card.draft_id, (draftIdCount.get(card.draft_id) ?? 0) + 1);
        const groupId = card.group_id ?? null;
        if (groupId === null) continue;
        const list = cardsByGroup.get(groupId);
        if (list) list.push(card);
        else cardsByGroup.set(groupId, [card]);
    }

    /** `ancestorsOf(tree, group.id)` for a Group, nearest first. */
    const groupAncestors = (group: CanvasGroup): CanvasGroup[] => {
        if (firstGroupById.get(group.id) !== group) return ancestorsOf(tree, group.id);
        const out: CanvasGroup[] = [];
        const seen = new Set<string>([group.id]);
        let parentId = group.parent_group_id ?? null;
        while (parentId !== null && !seen.has(parentId)) {
            const parent = firstGroupById.get(parentId);
            if (!parent) break;
            out.push(parent);
            seen.add(parentId);
            parentId = parent.parent_group_id ?? null;
        }
        return out;
    };

    /** A Card's ancestors are its Group plus that Group's: cached per Group. */
    const chainCache = new Map<string, CanvasGroup[]>();
    const cardAncestors = (card: CanvasDraft): CanvasGroup[] => {
        if (
            firstGroupById.has(card.draft_id) ||
            (draftIdCount.get(card.draft_id) ?? 0) > 1
        ) {
            return ancestorsOf(tree, card.draft_id);
        }
        const groupId = card.group_id ?? null;
        if (groupId === null) return [];
        const cached = chainCache.get(groupId);
        if (cached) return cached;
        const parent = firstGroupById.get(groupId);
        const chain = parent ? [parent, ...groupAncestors(parent)] : [];
        chainCache.set(groupId, chain);
        return chain;
    };

    /** A series game's index in play order, as `getDraftWorldPosition` finds it. */
    const seriesIndexCache = new Map<string, Map<string, number>>();
    const seriesIndexOf = (groupId: string, card: CanvasDraft): number => {
        let indexByDraftId = seriesIndexCache.get(groupId);
        if (!indexByDraftId) {
            indexByDraftId = new Map();
            const sorted = sortedSeriesDrafts(cardsByGroup.get(groupId) ?? []);
            sorted.forEach((sibling, index) => {
                if (!indexByDraftId?.has(sibling.Draft.id)) {
                    indexByDraftId?.set(sibling.Draft.id, index);
                }
            });
            seriesIndexCache.set(groupId, indexByDraftId);
        }
        return Math.max(0, indexByDraftId.get(card.Draft.id) ?? -1);
    };

    const childCount = (groupId: string): number =>
        cardsByGroup.get(groupId)?.length ?? 0;

    return { groupAncestors, cardAncestors, seriesIndexOf, childCount };
};

export const buildNavIndex = (tree: CanvasTree, layout: CardLayout): NavItem[] => {
    const items: NavItem[] = [];
    // Last-wins, as before; only a duplicate group id can tell the two apart.
    const groupsById = new Map(tree.groups.map((g) => [g.id, g]));
    const lookups = navLookups(tree);

    for (const group of tree.groups) {
        const ancestors = lookups.groupAncestors(group).reverse();
        const size =
            group.type === "series"
                ? getSeriesGroupDimensions(lookups.childCount(group.id), layout)
                : nodeSize(tree, { kind: "group", id: group.id, group }, layout);
        items.push({
            id: group.id,
            kind: group.type === "series" ? "series" : "group",
            label: group.name,
            teams: groupTeams(group),
            path: ancestors.map((a) => a.name),
            ancestorIds: ancestors.map((a) => a.id),
            bounds: {
                x: group.positionX,
                y: group.positionY,
                width: size.width,
                height: size.height
            },
            depth: ancestors.length
        });
    }

    const width = cardWidth(layout);
    const height = cardHeight(layout);
    for (const card of tree.drafts) {
        const group = card.group_id ? groupsById.get(card.group_id) : undefined;
        const position =
            group?.type === "series"
                ? getSeriesDraftWorldPosition(
                      group,
                      lookups.seriesIndexOf(group.id, card),
                      layout
                  )
                : getDraftWorldPosition(card, group, [], layout);
        // Copied: the cached chain is shared by every Card in the Group.
        const ancestors = [...lookups.cardAncestors(card)].reverse();
        items.push({
            id: card.draft_id,
            kind: "draft",
            label: card.Draft.name,
            teams: draftTeams(card, group),
            path: ancestors.map((a) => a.name),
            ancestorIds: ancestors.map((a) => a.id),
            bounds: { x: position.x, y: position.y, width, height },
            depth: ancestors.length
        });
    }
    return items;
};

/** Smallest rect containing every rect; null for none. */
export const unionRect = (rects: WorldRect[]): WorldRect | null => {
    if (rects.length === 0) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const r of rects) {
        minX = Math.min(minX, r.x);
        minY = Math.min(minY, r.y);
        maxX = Math.max(maxX, r.x + r.width);
        maxY = Math.max(maxY, r.y + r.height);
    }
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
};

/** The world rect a viewport shows in a container of the given size. */
export const viewportRect = (
    vp: Viewport,
    container: { width: number; height: number }
): WorldRect => ({
    x: vp.x,
    y: vp.y,
    width: container.width / vp.zoom,
    height: container.height / vp.zoom
});

export const rectsIntersect = (a: WorldRect, b: WorldRect): boolean =>
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height;

export const MIN_EXTENT = { width: 8000, height: 5000 };
export const MINIMAP_WIDTH = 260;
export const MINIMAP_MIN_HEIGHT = 120;
export const MINIMAP_MAX_HEIGHT = 220;
export const MINIMAP_PAD = 8;

/** Approximate metrics for the minimap's 9px / 600 labels. */
export const MINIMAP_LABEL_CHAR_W = 5.2;
export const MINIMAP_LABEL_HEIGHT = 10;

export type MinimapLabel = {
    id: string;
    kind: NavItemKind;
    text: string;
    x: number;
    /** Text baseline; its estimated box extends 9px above and 1px below. */
    y: number;
    width: number;
};

/** Place content labels outside their map-space boxes, giving priority to parents. */
export const layoutMinimapLabels = (
    groups: { item: NavItem; rect: WorldRect }[],
    frame: { width: number; height: number }
): MinimapLabel[] => {
    const labels: MinimapLabel[] = [];
    const occupied: WorldRect[] = [];
    const sorted = [...groups].sort(
        (a, b) =>
            a.item.depth - b.item.depth ||
            b.rect.width * b.rect.height - a.rect.width * a.rect.height ||
            a.item.label.localeCompare(b.item.label) ||
            a.item.id.localeCompare(b.item.id)
    );
    for (const { item, rect } of sorted) {
        const budget = Math.min(Math.max(rect.width, 48), 120, frame.width - 4);
        const chars = Math.floor(budget / MINIMAP_LABEL_CHAR_W);
        if (chars < 3 || !item.label) continue;
        let text = item.label;
        if (text.length > chars) {
            if (chars - 1 < 3) continue;
            text = `${text.slice(0, chars - 1)}…`;
        }
        const width = text.length * MINIMAP_LABEL_CHAR_W;
        const x = Math.max(2, Math.min(frame.width - width - 2, rect.x));
        for (const y of [rect.y - 2, rect.y + rect.height + 9]) {
            const box = { x, y: y - 9, width, height: MINIMAP_LABEL_HEIGHT };
            if (box.y < 0 || box.y + box.height > frame.height) continue;
            if (occupied.some((other) => rectsIntersect(box, other))) continue;
            labels.push({ id: item.id, kind: item.kind, text, x, y, width });
            // Reserve a 2px gap on each side for the next label and its halo.
            occupied.push({
                x: box.x - 2,
                y: box.y - 2,
                width: box.width + 4,
                height: box.height + 4
            });
            break;
        }
    }
    return labels;
};

/** Content alone determines the map extent, so panning never rescales it. */
export const minimapExtent = (items: NavItem[], floor = MIN_EXTENT): WorldRect => {
    const content = unionRect(items.map((item) => item.bounds));
    if (!content) {
        return {
            x: -floor.width / 2,
            y: -floor.height / 2,
            width: floor.width,
            height: floor.height
        };
    }
    const margin = Math.max(content.width, content.height) * 0.04;
    const width = Math.max(floor.width, content.width + margin * 2);
    const height = Math.max(floor.height, content.height + margin * 2);
    return {
        x: content.x + content.width / 2 - width / 2,
        y: content.y + content.height / 2 - height / 2,
        width,
        height
    };
};

export type MinimapFrame = {
    width: number;
    height: number;
    /** World units per map pixel; uniform on both axes. */
    scale: number;
    /** World coordinates corresponding to the map's top-left corner. */
    originX: number;
    originY: number;
};

export const minimapFrame = (extent: WorldRect): MinimapFrame => {
    const width = MINIMAP_WIDTH;
    const height = Math.max(
        MINIMAP_MIN_HEIGHT,
        Math.min(MINIMAP_MAX_HEIGHT, Math.round((width * extent.height) / extent.width))
    );
    const scale = Math.max(
        extent.width / (width - MINIMAP_PAD * 2),
        extent.height / (height - MINIMAP_PAD * 2)
    );
    return {
        width,
        height,
        scale,
        originX: extent.x + extent.width / 2 - (width * scale) / 2,
        originY: extent.y + extent.height / 2 - (height * scale) / 2
    };
};

export const toMap = (frame: MinimapFrame, wx: number, wy: number) => ({
    x: (wx - frame.originX) / frame.scale,
    y: (wy - frame.originY) / frame.scale
});

export const toWorld = (frame: MinimapFrame, mx: number, my: number) => ({
    x: mx * frame.scale + frame.originX,
    y: my * frame.scale + frame.originY
});

export const rectToMap = (frame: MinimapFrame, rect: WorldRect): WorldRect => ({
    ...toMap(frame, rect.x, rect.y),
    width: rect.width / frame.scale,
    height: rect.height / frame.scale
});

export type ClippedMapRect =
    | { kind: "inside" | "partial"; rect: WorldRect }
    | { kind: "outside"; marker: { x: number; y: number } };

/** Clip viewport overlays; entirely off-map viewports get an inset edge marker. */
export const clipToFrame = (frame: MinimapFrame, mapRect: WorldRect): ClippedMapRect => {
    const x = Math.max(0, mapRect.x);
    const y = Math.max(0, mapRect.y);
    const right = Math.min(frame.width, mapRect.x + mapRect.width);
    const bottom = Math.min(frame.height, mapRect.y + mapRect.height);
    if (right <= x || bottom <= y) {
        const inset = 4;
        return {
            kind: "outside",
            marker: {
                x: Math.max(
                    inset,
                    Math.min(frame.width - inset, mapRect.x + mapRect.width / 2)
                ),
                y: Math.max(
                    inset,
                    Math.min(frame.height - inset, mapRect.y + mapRect.height / 2)
                )
            }
        };
    }
    const inside =
        mapRect.x >= 0 &&
        mapRect.y >= 0 &&
        mapRect.x + mapRect.width <= frame.width &&
        mapRect.y + mapRect.height <= frame.height;
    return {
        kind: inside ? "inside" : "partial",
        rect: { x, y, width: right - x, height: bottom - y }
    };
};

/** Max zoom a fly-to lands at: a lone draft fills the screen at 1, not 5. */
export const FIT_MAX_ZOOM = 1;

/**
 * The viewport that centres `bounds` in the container with `paddingPx` of
 * screen margin on every side, zoomed to fit but never past `maxZoom` (so a
 * small target lands at a readable size rather than blown up).
 */
export const fitViewport = (
    bounds: WorldRect,
    container: { width: number; height: number },
    paddingPx = 64,
    maxZoom = FIT_MAX_ZOOM
): Viewport => {
    const availW = Math.max(1, container.width - paddingPx * 2);
    const availH = Math.max(1, container.height - paddingPx * 2);
    const fit = Math.min(
        availW / Math.max(1, bounds.width),
        availH / Math.max(1, bounds.height)
    );
    const zoom = clampZoom(Math.min(maxZoom, fit));
    return {
        zoom,
        x: bounds.x + bounds.width / 2 - container.width / 2 / zoom,
        y: bounds.y + bounds.height / 2 - container.height / 2 / zoom
    };
};

/** Keep zoom, put `point` at the container centre. */
export const centreOn = (
    vp: Viewport,
    point: { x: number; y: number },
    container: { width: number; height: number }
): Viewport => ({
    zoom: vp.zoom,
    x: point.x - container.width / 2 / vp.zoom,
    y: point.y - container.height / 2 / vp.zoom
});

// ---------------------------------------------------------------------------
// Text matching
// ---------------------------------------------------------------------------

const normalise = (text: string): string => text.toLowerCase().normalize("NFKD");

/**
 * Score an item against a free-text query; null = no match.
 *
 * Every whitespace-separated token must appear somewhere in the label, the
 * teams or the path. Label hits outrank team hits outrank path hits, and a
 * word-start hit outranks a mid-word one, so "g2" ranks the "G2 series" above
 * a draft that merely sits inside it. Groups get a small bump: the thing
 * people usually mean by a name is the container.
 */
export const scoreNavItem = (item: NavItem, query: string): number | null => {
    const tokens = normalise(query).split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;
    const fields: [string, number][] = [
        [normalise(item.label), 3],
        [normalise(item.teams ?? ""), 2.5],
        [normalise(item.path.join(" › ")), 1]
    ];
    let total = 0;
    for (const token of tokens) {
        let best = 0;
        for (const [text, weight] of fields) {
            // A later occurrence may start a word even if the first does not.
            for (
                let at = text.indexOf(token);
                at !== -1;
                at = text.indexOf(token, at + 1)
            ) {
                const wordStart = at === 0 || /[\s›\-_/(·]/.test(text[at - 1] ?? "");
                best = Math.max(best, weight * (wordStart ? 2 : 1));
            }
        }
        if (best === 0) return null;
        total += best;
    }
    if (item.kind !== "draft") total += 0.5;
    return total;
};

export const searchNavIndex = (
    items: NavItem[],
    query: string,
    limit = 50
): NavItem[] => {
    const scored: { item: NavItem; score: number }[] = [];
    for (const item of items) {
        const score = scoreNavItem(item, query);
        if (score !== null) scored.push({ item, score });
    }
    scored.sort(
        (a, b) =>
            b.score - a.score ||
            a.item.depth - b.item.depth ||
            a.item.label.localeCompare(b.item.label)
    );
    return scored.slice(0, limit).map((s) => s.item);
};

/** "just now", "5m", "3h", "2d" — compact, for row metadata. */
export const relativeTime = (ms: number, now: number): string => {
    const seconds = Math.max(0, Math.round((now - ms) / 1000));
    if (seconds < 45) return "just now";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 36) return `${hours}h ago`;
    return `${Math.round(hours / 24)}d ago`;
};
