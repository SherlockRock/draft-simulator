import { describe, expect, it } from "vitest";
import { buildNavIndex, type NavItem } from "./canvasNav";
import type { CardLayout } from "./canvasCardLayout";
import { ancestorsOf, childCardsOf, nodeSize, type CanvasTree } from "./canvasTree";
import { getDraftWorldPosition } from "./canvasWorldPosition";
import { cardHeight, cardWidth } from "./helpers";
import type { CanvasDraft, CanvasGroup } from "./schemas";
import { resolveTeamNames } from "./teamNames";

/**
 * `buildNavIndex` used to call `childCardsOf` and `ancestorsOf` per node, each
 * a scan of the whole store, so a drag over 300 Cards rebuilt it in O(N²) on
 * every mousemove. The fast version must produce the same items. This is the
 * old implementation verbatim, kept here as the oracle.
 */
const teamsLabel = (left?: string, right?: string): string | null => {
    const real = (name?: string) =>
        name && name !== "Team 1" && name !== "Team 2" ? name : undefined;
    left = real(left);
    right = real(right);
    if (left && right) return `${left} vs ${right}`;
    return left ?? right ?? null;
};

const referenceBuildNavIndex = (tree: CanvasTree, layout: CardLayout): NavItem[] => {
    const items: NavItem[] = [];
    const groupsById = new Map(tree.groups.map((g) => [g.id, g]));
    for (const group of tree.groups) {
        const ancestors = ancestorsOf(tree, group.id).reverse();
        const size = nodeSize(tree, { kind: "group", id: group.id, group }, layout);
        const team1 = group.Team1?.name?.trim() || group.metadata.blueTeamName?.trim();
        const team2 = group.Team2?.name?.trim() || group.metadata.redTeamName?.trim();
        items.push({
            id: group.id,
            kind: group.type === "series" ? "series" : "group",
            label: group.name,
            teams: teamsLabel(team1 || undefined, team2 || undefined),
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
        const siblings = group ? childCardsOf(tree, group.id) : [];
        const position = getDraftWorldPosition(card, group, siblings, layout);
        const ancestors = ancestorsOf(tree, card.draft_id).reverse();
        const names = resolveTeamNames(card, group);
        items.push({
            id: card.draft_id,
            kind: "draft",
            label: card.Draft.name,
            teams: teamsLabel(names.left, names.right),
            path: ancestors.map((a) => a.name),
            ancestorIds: ancestors.map((a) => a.id),
            bounds: { x: position.x, y: position.y, width, height },
            depth: ancestors.length
        });
    }
    return items;
};

/** Park–Miller, so a failure names a reproducible seed. */
const rng = (seed: number) => {
    let state = seed % 2147483647 || 1;
    const next = () => {
        state = (state * 16807) % 2147483647;
        return state / 2147483647;
    };
    const int = (n: number) => Math.floor(next() * n);
    const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)];
    return { next, int, pick };
};

const makeGroup = (id: string, overrides: Partial<CanvasGroup> = {}): CanvasGroup => ({
    id,
    canvas_id: "canvas-1",
    name: `name-${id}`,
    type: "custom",
    positionX: 0,
    positionY: 0,
    metadata: {},
    ...overrides
});

const makeCard = (id: string, overrides: Partial<CanvasDraft> = {}): CanvasDraft => ({
    draft_id: id,
    positionX: 0,
    positionY: 0,
    group_id: null,
    source_type: "canvas",
    Draft: { id, name: `draft-${id}`, picks: Array(20).fill(""), type: "canvas" },
    ...overrides
});

type TreeOptions = {
    groups: number;
    cards: number;
    /** Allow orphans, cycles, duplicate ids and card/group id collisions. */
    hostile: boolean;
};

const randomTree = (seed: number, options: TreeOptions): CanvasTree => {
    const r = rng(seed);
    const groups: CanvasGroup[] = [];
    // A guaranteed chain five deep, so nesting depth is always exercised.
    for (let depth = 0; depth < 5; depth++) {
        groups.push(
            makeGroup(`chain-${depth}`, {
                parent_group_id: depth === 0 ? null : `chain-${depth - 1}`,
                type: depth === 4 && r.next() < 0.5 ? "series" : "custom",
                positionX: r.int(4000) - 2000,
                positionY: r.int(4000) - 2000,
                width: r.next() < 0.2 ? undefined : 200 + r.int(1200),
                height: r.next() < 0.2 ? undefined : 200 + r.int(900)
            })
        );
    }
    for (let i = 0; i < options.groups; i++) {
        const existing = groups.map((g) => g.id);
        let parent: string | null = r.next() < 0.3 ? null : r.pick(existing);
        if (options.hostile && r.next() < 0.08) parent = `missing-${r.int(5)}`;
        groups.push(
            makeGroup(`g${i}`, {
                parent_group_id: parent,
                type: r.next() < 0.4 ? "series" : "custom",
                positionX: r.int(8000) - 4000,
                positionY: r.int(8000) - 4000,
                width: r.next() < 0.2 ? undefined : 200 + r.int(1200),
                height: r.next() < 0.2 ? undefined : 200 + r.int(900),
                metadata:
                    r.next() < 0.3 ? { blueTeamName: "T1", redTeamName: " G2 " } : {}
            })
        );
    }
    if (options.hostile) {
        // A cycle (a -> b -> a) with a child hanging off it, and a self-parent.
        groups.push(makeGroup("cyc-a", { parent_group_id: "cyc-b" }));
        groups.push(makeGroup("cyc-b", { parent_group_id: "cyc-a", type: "series" }));
        groups.push(makeGroup("cyc-child", { parent_group_id: "cyc-a" }));
        groups.push(makeGroup("self", { parent_group_id: "self" }));
        // A duplicate group id with a different parent and type.
        const twin = r.pick(groups);
        groups.push(
            makeGroup(twin.id, {
                parent_group_id: null,
                type: twin.type === "series" ? "custom" : "series",
                name: "twin",
                positionX: 77
            })
        );
    }
    const groupIds = groups.map((g) => g.id);
    const drafts: CanvasDraft[] = [];
    for (let i = 0; i < options.cards; i++) {
        let groupId: string | null = r.next() < 0.25 ? null : r.pick(groupIds);
        if (options.hostile && r.next() < 0.05) groupId = `missing-${r.int(5)}`;
        if (options.hostile && r.next() < 0.03) groupId = "";
        const seriesRoll = r.next();
        const seriesIndex =
            seriesRoll < 0.15 ? null : seriesRoll < 0.25 ? undefined : r.int(6);
        const id = `c${i}`;
        const card = makeCard(id, {
            group_id: groupId,
            positionX: r.int(1000),
            positionY: r.int(1000),
            team1Name: r.next() < 0.2 ? "DK" : undefined
        });
        card.Draft.seriesIndex = seriesIndex;
        drafts.push(card);
    }
    if (options.hostile && drafts.length > 2) {
        // Duplicate placement id, a shared Draft.id, and a draft_id that is
        // also a group id.
        const dup = r.pick(drafts);
        drafts.push(makeCard(dup.draft_id, { group_id: r.pick(groupIds) }));
        const shared = makeCard("shared-draft", { group_id: drafts[0].group_id });
        shared.Draft.id = drafts[0].Draft.id;
        drafts.push(shared);
        drafts.push(makeCard(r.pick(groupIds), { group_id: r.pick(groupIds) }));
    }
    return { groups, drafts, annotations: [] };
};

const LAYOUTS: CardLayout[] = ["vertical", "horizontal", "wide"];

describe("buildNavIndex equivalence with the per-node scan", () => {
    it("matches on 200 random well-formed trees with nesting five deep", () => {
        for (let seed = 1; seed <= 200; seed++) {
            const tree = randomTree(seed, {
                groups: 1 + (seed % 25),
                cards: seed % 60,
                hostile: false
            });
            const layout = LAYOUTS[seed % LAYOUTS.length];
            const actual = buildNavIndex(tree, layout);
            expect(actual, `seed ${seed}`).toEqual(referenceBuildNavIndex(tree, layout));
            // The five-deep chain really is five deep.
            expect(actual.find((i) => i.id === "chain-4")?.depth).toBe(4);
            for (const item of actual.filter((i) => i.kind === "draft")) {
                expect(item.depth).toBeLessThanOrEqual(tree.groups.length);
            }
        }
    });

    it("matches on 200 random trees with orphans, cycles, duplicate and colliding ids", () => {
        for (let seed = 1001; seed <= 1200; seed++) {
            const tree = randomTree(seed, {
                groups: 1 + (seed % 20),
                cards: 3 + (seed % 50),
                hostile: true
            });
            const layout = LAYOUTS[seed % LAYOUTS.length];
            expect(buildNavIndex(tree, layout), `seed ${seed}`).toEqual(
                referenceBuildNavIndex(tree, layout)
            );
        }
    });

    it("matches on a 1,500-Card tree and does not share ancestor arrays between items", () => {
        const tree = randomTree(42, { groups: 150, cards: 1500, hostile: false });
        const actual = buildNavIndex(tree, "wide");
        expect(actual).toEqual(referenceBuildNavIndex(tree, "wide"));
        const grouped = actual.filter((i) => i.kind === "draft" && i.depth > 0);
        expect(grouped.length).toBeGreaterThan(1);
        const [first, ...rest] = grouped;
        first.path.push("mutated");
        first.ancestorIds.push("mutated");
        expect(rest.some((i) => i.path.includes("mutated"))).toBe(false);
        expect(rest.some((i) => i.ancestorIds.includes("mutated"))).toBe(false);
    });
});
