import { describe, expect, it } from "vitest";
import {
    MIN_EXTENT,
    MINIMAP_MAX_HEIGHT,
    MINIMAP_LABEL_CHAR_W,
    MINIMAP_LABEL_HEIGHT,
    MINIMAP_MIN_HEIGHT,
    MINIMAP_PAD,
    MINIMAP_WIDTH,
    buildNavIndex,
    centreOn,
    clipToFrame,
    fitViewport,
    layoutMinimapLabels,
    minimapExtent,
    minimapFrame,
    rectsIntersect,
    rectToMap,
    relativeTime,
    scoreNavItem,
    searchNavIndex,
    toMap,
    toWorld,
    unionRect,
    viewportRect,
    type MinimapFrame,
    type MinimapLabel,
    type NavItem,
    type WorldRect
} from "./canvasNav";
import type { CanvasTree } from "./canvasTree";
import {
    GROUP_BORDER_WIDTH,
    SERIES_CARD_GAP,
    SERIES_GAME_CONTROLS_HEIGHT,
    SERIES_HEADER_HEIGHT,
    SERIES_PADDING_X,
    SERIES_PADDING_Y,
    cardHeight,
    cardWidth,
    getSeriesGroupDimensions
} from "./helpers";
import type { CanvasDraft, CanvasGroup } from "./schemas";

const LAYOUT = "wide";
const WIDTH = cardWidth(LAYOUT);
const HEIGHT = cardHeight(LAYOUT);

const card = (id: string, overrides: Partial<CanvasDraft> = {}): CanvasDraft => ({
    draft_id: id,
    positionX: 0,
    positionY: 0,
    group_id: null,
    source_type: "canvas",
    Draft: { id, name: id, picks: Array(20).fill(""), type: "canvas" },
    ...overrides
});

const group = (id: string, overrides: Partial<CanvasGroup> = {}): CanvasGroup => ({
    id,
    canvas_id: "canvas-1",
    name: id,
    type: "custom",
    positionX: 0,
    positionY: 0,
    metadata: {},
    ...overrides
});

const tree = (drafts: CanvasDraft[], groups: CanvasGroup[] = []): CanvasTree => ({
    drafts,
    groups,
    annotations: []
});

const item = (overrides: Partial<NavItem> = {}): NavItem => ({
    id: "id",
    kind: "draft",
    label: "Game 1",
    teams: null,
    path: [],
    ancestorIds: [],
    bounds: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
    depth: 0,
    ...overrides
});

const expectInsideFrame = (
    frame: Pick<MinimapFrame, "width" | "height">,
    rect: WorldRect
) => {
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(frame.width);
    expect(rect.y + rect.height).toBeLessThanOrEqual(frame.height);
};

describe("buildNavIndex", () => {
    it("indexes loose drafts and offsets grouped drafts by the group's absolute position", () => {
        const items = buildNavIndex(
            tree(
                [
                    card("loose", { positionX: -400, positionY: 90 }),
                    card("inside", { group_id: "g", positionX: 40, positionY: 70 })
                ],
                [
                    group("g", {
                        positionX: 1000,
                        positionY: 600,
                        width: 2000,
                        height: 1200
                    })
                ]
            ),
            LAYOUT
        );
        expect(items).toHaveLength(3);
        expect(items.find((i) => i.id === "loose")).toEqual(
            item({
                id: "loose",
                label: "loose",
                bounds: { x: -400, y: 90, width: WIDTH, height: HEIGHT }
            })
        );
        expect(items.find((i) => i.id === "inside")?.bounds).toEqual({
            x: 1040,
            y: 670,
            width: WIDTH,
            height: HEIGHT
        });
        expect(items.find((i) => i.id === "g")).toMatchObject({
            kind: "group",
            bounds: { x: 1000, y: 600, width: 2000, height: 1200 }
        });
    });

    it("positions series games by seriesIndex rather than array order or stored position", () => {
        const games = [2, 0, 1].map((seriesIndex) => {
            const game = card(`game-${seriesIndex}`, {
                group_id: "series",
                positionX: 9999,
                positionY: -9999
            });
            game.Draft.seriesIndex = seriesIndex;
            return game;
        });
        const items = buildNavIndex(
            tree(games, [
                group("series", {
                    type: "series",
                    positionX: 1000,
                    positionY: 600
                })
            ]),
            LAYOUT
        );
        for (let index = 0; index < 3; index++) {
            expect(items.find((i) => i.id === `game-${index}`)?.bounds).toEqual({
                x: 1000 + SERIES_PADDING_X + index * (WIDTH + SERIES_CARD_GAP),
                y:
                    600 +
                    GROUP_BORDER_WIDTH +
                    SERIES_HEADER_HEIGHT +
                    SERIES_PADDING_Y +
                    SERIES_GAME_CONTROLS_HEIGHT,
                width: WIDTH,
                height: HEIGHT
            });
        }
        expect(items.find((i) => i.id === "series")).toMatchObject({
            kind: "series",
            bounds: { x: 1000, y: 600, ...getSeriesGroupDimensions(3, LAYOUT) }
        });
    });

    it("records outermost-first paths, ancestors and depths without adding parent positions twice", () => {
        const items = buildNavIndex(
            tree(
                [card("game", { group_id: "child", positionX: 40, positionY: 90 })],
                [
                    group("root", { name: "Scrims", positionX: 9000, positionY: 8000 }),
                    group("child", {
                        name: "Week 3",
                        parent_group_id: "root",
                        positionX: 1000,
                        positionY: 600
                    })
                ]
            ),
            LAYOUT
        );
        expect(items.find((i) => i.id === "root")).toMatchObject({
            path: [],
            ancestorIds: [],
            depth: 0
        });
        expect(items.find((i) => i.id === "child")).toMatchObject({
            path: ["Scrims"],
            ancestorIds: ["root"],
            depth: 1,
            bounds: { x: 1000, y: 600 }
        });
        expect(items.find((i) => i.id === "game")).toMatchObject({
            path: ["Scrims", "Week 3"],
            ancestorIds: ["root", "child"],
            depth: 2,
            bounds: { x: 1040, y: 690 }
        });
    });

    it("labels teams from linked entities, metadata and card overrides with side swaps", () => {
        const game = card("game", { group_id: "series", team1Name: " DK " });
        game.Draft.blueSideTeam = 2;
        const items = buildNavIndex(
            tree(
                [game],
                [
                    group("series", {
                        type: "series",
                        Team1: { id: "t1", owner_id: null, name: " T1 ", region: "KR" },
                        metadata: { blueTeamName: "Ignored", redTeamName: " G2 " }
                    })
                ]
            ),
            LAYOUT
        );
        expect(items.find((i) => i.id === "series")?.teams).toBe("T1 vs G2");
        expect(items.find((i) => i.id === "game")?.teams).toBe("G2 vs DK");
    });

    it("drops Team 1 and Team 2 placeholders on groups and drafts", () => {
        const items = buildNavIndex(
            tree(
                [
                    card("loose", { team1Name: "Team 1", team2Name: "Team 2" }),
                    card("default", { group_id: "series" }),
                    card("named", { team1Name: "Team 1", team2Name: "G2" })
                ],
                [
                    group("series", {
                        type: "series",
                        metadata: { blueTeamName: "Team 1", redTeamName: "Team 2" }
                    })
                ]
            ),
            LAYOUT
        );
        expect(items.filter((i) => i.id !== "named").every((i) => i.teams === null)).toBe(
            true
        );
        expect(items.find((i) => i.id === "named")?.teams).toBe("G2");
    });
});

describe("search", () => {
    it("requires every token, allowing matches across label, teams and path", () => {
        const game = item({ teams: "T1 vs G2", path: ["Scrims"] });
        expect(scoreNavItem(game, "  GAME g2 scrims ")).toBe(6 + 5 + 2);
        expect(scoreNavItem(game, "game missing")).toBeNull();
        expect(searchNavIndex([game], "game missing")).toEqual([]);
    });

    it("ranks label above teams above path", () => {
        const path = item({ id: "path", path: ["T1"] });
        const teams = item({ id: "teams", teams: "T1 vs G2" });
        const label = item({ id: "label", label: "T1" });
        expect(searchNavIndex([path, teams, label], "t1").map((i) => i.id)).toEqual([
            "label",
            "teams",
            "path"
        ]);
    });

    it("doubles word-start matches, including later occurrences of a token", () => {
        const middle = item({ id: "middle", label: "Megame" });
        const start = item({ id: "start", label: "Next game" });
        expect(searchNavIndex([middle, start], "game").map((i) => i.id)).toEqual([
            "start",
            "middle"
        ]);
        expect(scoreNavItem(item({ label: "Megame game" }), "game")).toBe(6);
    });

    it("gives groups and series the container bump", () => {
        const draft = item();
        const custom = item({ kind: "group" });
        const series = item({ kind: "series" });
        expect(scoreNavItem(custom, "game")).toBe(6.5);
        expect(scoreNavItem(series, "game")).toBe(6.5);
        expect(searchNavIndex([draft, custom], "game")).toEqual([custom, draft]);
    });

    it("breaks score ties by depth then alphabetically and limits results to 50", () => {
        const deep = item({ label: "Game A", depth: 2 });
        const beta = item({ label: "Game B" });
        const alpha = item({ label: "Game A" });
        expect(searchNavIndex([deep, beta, alpha], "game")).toEqual([alpha, beta, deep]);
        const many = Array.from({ length: 60 }, (_, i) => item({ id: String(i) }));
        expect(searchNavIndex(many, "game")).toHaveLength(50);
        expect(searchNavIndex(many, "game", 3)).toHaveLength(3);
    });

    it("returns no matches for an empty query", () => {
        expect(searchNavIndex([item({ kind: "group" })], " \t ")).toEqual([]);
        expect(scoreNavItem(item(), "")).toBeNull();
    });
});

describe("viewport helpers", () => {
    it("centres a small target and caps fit zoom at 1", () => {
        const vp = fitViewport(
            { x: 1000, y: 500, width: 200, height: 100 },
            { width: 800, height: 600 }
        );
        expect(vp.zoom).toBe(1);
        expect(vp.x + 800 / 2 / vp.zoom).toBe(1100);
        expect(vp.y + 600 / 2 / vp.zoom).toBe(550);
    });

    it("zooms out to fit large targets within the padding", () => {
        const vp = fitViewport(
            { x: -1000, y: 500, width: 4000, height: 1000 },
            { width: 1000, height: 600 },
            50
        );
        expect(vp.zoom).toBeCloseTo(900 / 4000);
        expect(vp.x + 500 / vp.zoom).toBeCloseTo(1000);
        expect(vp.y + 300 / vp.zoom).toBeCloseTo(1000);
    });

    it("keeps zoom while centring a point and converts a viewport to world bounds", () => {
        const vp = centreOn(
            { x: 0, y: 0, zoom: 0.5 },
            { x: 2000, y: 1500 },
            { width: 1000, height: 600 }
        );
        expect(vp).toEqual({ x: 1000, y: 900, zoom: 0.5 });
        expect(viewportRect(vp, { width: 1000, height: 600 })).toEqual({
            x: 1000,
            y: 900,
            width: 2000,
            height: 1200
        });
    });
});

describe("rect helpers", () => {
    it("unions rectangles including negative coordinates", () => {
        expect(unionRect([])).toBeNull();
        expect(
            unionRect([
                { x: 0, y: 0, width: 10, height: 10 },
                { x: -5, y: 20, width: 10, height: 10 }
            ])
        ).toEqual({ x: -5, y: 0, width: 15, height: 30 });
    });

    it("detects overlap, excluding edge contact", () => {
        const a = { x: 0, y: 0, width: 10, height: 10 };
        expect(rectsIntersect(a, { ...a, x: 9 })).toBe(true);
        expect(rectsIntersect(a, { ...a, x: 10 })).toBe(false);
        expect(rectsIntersect(a, { ...a, y: 11 })).toBe(false);
    });
});

describe("layoutMinimapLabels", () => {
    const frame = { width: 260, height: 160 };
    const block = (id: string, rect: WorldRect, overrides: Partial<NavItem> = {}) => ({
        item: item({ id, label: id, kind: "group", ...overrides }),
        rect
    });
    const labelBox = (label: MinimapLabel): WorldRect => ({
        x: label.x,
        y: label.y - 9,
        width: label.width,
        height: MINIMAP_LABEL_HEIGHT
    });

    it("places a label just above the box's top-left edge when there is room", () => {
        const [label] = layoutMinimapLabels(
            [block("Scrims", { x: 20, y: 30, width: 80, height: 40 })],
            frame
        );
        expect(label).toEqual({
            id: "Scrims",
            kind: "group",
            text: "Scrims",
            x: 20,
            y: 28,
            width: 6 * MINIMAP_LABEL_CHAR_W
        });
    });

    it("falls below a box touching the frame top", () => {
        const [label] = layoutMinimapLabels(
            [block("Series", { x: 20, y: 0, width: 80, height: 40 }, { kind: "series" })],
            frame
        );
        expect(label.y).toBe(49);
        expect(label.kind).toBe("series");
        expectInsideFrame(frame, labelBox(label));
    });

    it("skips the second close side-by-side label when both slots are blocked", () => {
        const labels = layoutMinimapLabels(
            [
                block("Alpha", { x: 20, y: 40, width: 20, height: 4 }),
                block("Bravo", { x: 30, y: 40, width: 20, height: 4 })
            ],
            { width: 260, height: 50 }
        );
        expect(labels.map((label) => label.id)).toEqual(["Alpha"]);
    });

    it("moves a nested child's colliding label below its box", () => {
        const labels = layoutMinimapLabels(
            [
                block("Child", { x: 25, y: 32, width: 30, height: 20 }, { depth: 1 }),
                block("Parent", { x: 20, y: 30, width: 100, height: 80 })
            ],
            frame
        );
        expect(labels.map((label) => [label.id, label.y])).toEqual([
            ["Parent", 28],
            ["Child", 61]
        ]);
        expect(rectsIntersect(labelBox(labels[0]), labelBox(labels[1]))).toBe(false);
    });

    it("truncates long names to the width budget with an ellipsis", () => {
        const name = "A very long series name that cannot fit";
        const [small] = layoutMinimapLabels(
            [block(name, { x: 20, y: 30, width: 10, height: 20 })],
            frame
        );
        expect(small.text).toBe(`${name.slice(0, 8)}…`);
        expect(small.width).toBeLessThanOrEqual(48);
        const [large] = layoutMinimapLabels(
            [block(name, { x: 20, y: 30, width: 200, height: 20 })],
            frame
        );
        expect(large.text.endsWith("…")).toBe(true);
        expect(large.width).toBeLessThanOrEqual(120);
    });

    it("clamps labels to the frame and drops truncations with fewer than three name characters", () => {
        const blocks = [
            block("Long group name", { x: 250, y: 30, width: 100, height: 20 })
        ];
        const [label] = layoutMinimapLabels(blocks, { width: 30, height: 80 });
        expect(label.text).toBe("Long…");
        expect(label.x + label.width).toBe(28);
        expectInsideFrame({ width: 30, height: 80 }, labelBox(label));
        expect(layoutMinimapLabels(blocks, { width: 20, height: 80 })).toEqual([]);
        const [left] = layoutMinimapLabels(
            [block("Left", { x: -10, y: 30, width: 100, height: 20 })],
            frame
        );
        expect(left.x).toBe(2);
    });

    it("orders by depth, descending area, then name, independently of input order", () => {
        const blocks = [
            block("Child", { x: 20, y: 120, width: 100, height: 80 }, { depth: 1 }),
            block("Small", { x: 260, y: 30, width: 30, height: 20 }),
            block("Zulu", { x: 140, y: 30, width: 80, height: 30 }),
            block("Alpha", { x: 20, y: 30, width: 80, height: 30 })
        ];
        const before = blocks.slice();
        const labels = layoutMinimapLabels(blocks, { width: 400, height: 220 });
        expect(labels.map((label) => label.id)).toEqual([
            "Alpha",
            "Zulu",
            "Small",
            "Child"
        ]);
        expect(
            layoutMinimapLabels([...blocks].reverse(), { width: 400, height: 220 })
        ).toEqual(labels);
        expect(blocks).toEqual(before);
    });

    it("keeps all labels inside the frame and separated in a fixed-seed 60-group fixture", () => {
        let seed = 42;
        const random = () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 2 ** 32;
        };
        const blocks = Array.from({ length: 60 }, (_, index) =>
            block(
                `Group ${index} with a longer name`,
                {
                    x: random() * 300 - 20,
                    y: random() * 190 - 15,
                    width: 4 + random() * 120,
                    height: 4 + random() * 60
                },
                { depth: index % 3 }
            )
        );
        const labels = layoutMinimapLabels(blocks, frame);
        expect(labels.length).toBeGreaterThan(4);
        for (const [index, label] of labels.entries()) {
            const box = labelBox(label);
            expectInsideFrame(frame, box);
            expect(label.width).toBeLessThanOrEqual(120);
            for (const other of labels.slice(index + 1)) {
                expect(
                    rectsIntersect(
                        {
                            x: box.x - 2,
                            y: box.y - 2,
                            width: box.width + 4,
                            height: box.height + 4
                        },
                        labelBox(other)
                    )
                ).toBe(false);
            }
        }
    });
});

describe("minimapExtent", () => {
    it("centres the floor-sized empty map at the origin and accepts a custom floor", () => {
        expect(minimapExtent([])).toEqual({ x: -4000, y: -2500, ...MIN_EXTENT });
        expect(minimapExtent([], { width: 100, height: 200 })).toEqual({
            x: -50,
            y: -100,
            width: 100,
            height: 200
        });
    });

    it("keeps 1 card centred and small within the floor-sized extent", () => {
        const [draft] = buildNavIndex(
            tree([card("one", { positionX: 2000, positionY: -900 })]),
            LAYOUT
        );
        const extent = minimapExtent([draft]);
        expect(extent).toEqual({
            x: 2000 + WIDTH / 2 - MIN_EXTENT.width / 2,
            y: -900 + HEIGHT / 2 - MIN_EXTENT.height / 2,
            ...MIN_EXTENT
        });
        const frame = minimapFrame(extent);
        const rect = rectToMap(frame, draft.bounds);
        expect(rect.width).toBeLessThanOrEqual(frame.width * 0.15);
        expect(rect.x + rect.width / 2).toBeCloseTo(frame.width / 2);
        expect(rect.y + rect.height / 2).toBeCloseTo(frame.height / 2);
    });

    it("fits all 10 real wide cards arranged in a grid with gaps", () => {
        const drafts = Array.from({ length: 10 }, (_, i) =>
            card(String(i), {
                positionX: -2000 + (i % 5) * (WIDTH + 180),
                positionY: -1000 + Math.floor(i / 5) * (HEIGHT + 240)
            })
        );
        const items = buildNavIndex(tree(drafts), LAYOUT);
        const frame = minimapFrame(minimapExtent(items));
        expect(items).toHaveLength(10);
        for (const i of items) expectInsideFrame(frame, rectToMap(frame, i.bounds));
    });

    it("fits 60 drafts across a realistic 16k by 11k canvas, including grouped cards", () => {
        const groups = [
            group("scrims", {
                positionX: -6000,
                positionY: -4000,
                width: 4500,
                height: 5400
            })
        ];
        const drafts = Array.from({ length: 60 }, (_, i) => {
            const grouped = i % 10 < 3 && i < 30;
            const x = -5800 + (i % 10) * 1700;
            const y = -3700 + Math.floor(i / 10) * 2050;
            return card(String(i), {
                group_id: grouped ? "scrims" : null,
                positionX: x - (grouped ? groups[0].positionX : 0),
                positionY: y - (grouped ? groups[0].positionY : 0)
            });
        });
        const items = buildNavIndex(tree(drafts, groups), LAYOUT);
        const extent = minimapExtent(items);
        const frame = minimapFrame(extent);
        expect(items.filter((i) => i.kind === "draft")).toHaveLength(60);
        expect(extent.width).toBeGreaterThan(MIN_EXTENT.width);
        expect(extent.height).toBeGreaterThan(MIN_EXTENT.height);
        for (const i of items) {
            const rect = rectToMap(frame, i.bounds);
            expectInsideFrame(frame, rect);
            if (i.kind === "draft") expect(rect.width).toBeGreaterThanOrEqual(1);
        }
    });

    it("adds 4% of the longer content side on every side before applying the floor", () => {
        expect(
            minimapExtent([
                item({ bounds: { x: -3000, y: 2000, width: 16000, height: 11000 } })
            ])
        ).toEqual({
            x: -3640,
            y: 1360,
            width: 17280,
            height: 12280
        });
    });

    it("does not change with local or remote viewports and grows for far-away content", () => {
        const items = buildNavIndex(tree([card("one")]), LAYOUT);
        const extent = minimapExtent(items);
        const frame = minimapFrame(extent);
        for (const viewport of [
            { x: -100000, y: 200000, zoom: 0.1 },
            { x: 100000, y: -200000, zoom: 5 }
        ]) {
            const overlay = rectToMap(
                frame,
                viewportRect(viewport, { width: 1920, height: 1080 })
            );
            expect(clipToFrame(frame, overlay).kind).toBe("outside");
            expect(minimapExtent(items)).toEqual(extent);
        }
        const far = buildNavIndex(
            tree([card("far", { positionX: 50000, positionY: -30000 })]),
            LAYOUT
        )[0];
        const grown = minimapExtent([...items, far]);
        expect(grown.width).toBeGreaterThan(extent.width);
        expect(grown.height).toBeGreaterThan(extent.height);
        const grownFrame = minimapFrame(grown);
        for (const i of [...items, far])
            expectInsideFrame(grownFrame, rectToMap(grownFrame, i.bounds));
    });
});

describe("minimapFrame", () => {
    it.each([
        { width: 20000, height: 1000, expected: MINIMAP_MIN_HEIGHT },
        { width: 1000, height: 20000, expected: MINIMAP_MAX_HEIGHT },
        { width: 8000, height: 5000, expected: 163 }
    ])(
        "uses a uniform scale, clamps height and centres a $width x $height extent",
        ({ width, height, expected }) => {
            const extent = { x: -4000, y: 1500, width, height };
            const frame = minimapFrame(extent);
            expect(frame.width).toBe(MINIMAP_WIDTH);
            expect(frame.height).toBe(expected);
            const rect = rectToMap(frame, extent);
            expect(rect.x + rect.width / 2).toBeCloseTo(frame.width / 2);
            expect(rect.y + rect.height / 2).toBeCloseTo(frame.height / 2);
            expect(rect.x).toBeGreaterThanOrEqual(MINIMAP_PAD - 1e-10);
            expect(rect.y).toBeGreaterThanOrEqual(MINIMAP_PAD - 1e-10);
            expect(rect.width / rect.height).toBeCloseTo(width / height);
        }
    );

    it("round-trips world and map coordinates", () => {
        const frame = minimapFrame({ x: -9000, y: 4000, width: 15000, height: 11000 });
        const point = toMap(frame, -500, 12345);
        const world = toWorld(frame, point.x, point.y);
        expect(world.x).toBeCloseTo(-500);
        expect(world.y).toBeCloseTo(12345);
    });
});

describe("clipToFrame", () => {
    const frame = minimapFrame(minimapExtent([]));

    it("keeps an inside rectangle, including one covering the whole frame", () => {
        const rect = { x: 20, y: 30, width: 40, height: 50 };
        expect(clipToFrame(frame, rect)).toEqual({ kind: "inside", rect });
        const full = { x: 0, y: 0, width: frame.width, height: frame.height };
        expect(clipToFrame(frame, full)).toEqual({ kind: "inside", rect: full });
    });

    it("intersects partially visible rectangles with the frame", () => {
        expect(clipToFrame(frame, { x: -20, y: -30, width: 100, height: 100 })).toEqual({
            kind: "partial",
            rect: { x: 0, y: 0, width: 80, height: 70 }
        });
        expect(clipToFrame(frame, { x: 250, y: 150, width: 100, height: 100 })).toEqual({
            kind: "partial",
            rect: { x: 250, y: 150, width: 10, height: frame.height - 150 }
        });
    });

    it.each([
        { rect: { x: -100, y: 40, width: 20, height: 20 }, marker: { x: 4, y: 50 } },
        {
            rect: { x: 400, y: 40, width: 20, height: 20 },
            marker: { x: frame.width - 4, y: 50 }
        },
        { rect: { x: 40, y: -100, width: 20, height: 20 }, marker: { x: 50, y: 4 } },
        {
            rect: { x: 40, y: 300, width: 20, height: 20 },
            marker: { x: 50, y: frame.height - 4 }
        },
        {
            rect: { x: 400, y: -100, width: 20, height: 20 },
            marker: { x: frame.width - 4, y: 4 }
        }
    ])(
        "marks an outside rectangle on the nearest inset edge: $marker",
        ({ rect, marker }) => {
            expect(clipToFrame(frame, rect)).toEqual({ kind: "outside", marker });
        }
    );
});

describe("relativeTime", () => {
    const now = 1000000000;
    it.each([
        [0, "just now"],
        [-1000, "just now"],
        [5 * 60000, "5m ago"],
        [3 * 3600000, "3h ago"],
        [2 * 86400000, "2d ago"]
    ])("formats an age of %d milliseconds", (age, expected) => {
        expect(relativeTime(now - age, now)).toBe(expected);
    });
});
