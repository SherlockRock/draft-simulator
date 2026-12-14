import { describe, expect, it } from "vitest";
import type { CanvasDraft, CanvasGroup } from "./schemas";
import { SCOPE_VALUES } from "./gameClassification";
import {
    bucketFor,
    classifySlot,
    computeMatchupScopeHint,
    computeSearchResults,
    isDraftInProgress,
    sortDraftMatches,
    teamSideInDraft,
    type DraftMatch,
    type SearchQuery
} from "./canvasSearch";
import { buildTeamKeyIndex, getOpponentOptions, getTeamOptions } from "./searchTeamKeys";

const identity = (value: string) => value;

/** The key an unlinked free-text name gets. */
const nameKey = (name: string): string => `name:${name.trim().toLowerCase()}`;

/** Search over `groups`, building the whole-canvas key index the way Canvas does. */
const search = (
    drafts: readonly CanvasDraft[],
    groups: readonly CanvasGroup[],
    query: SearchQuery,
    resolvePick: (pickValue: string) => string
) => computeSearchResults(drafts, groups, query, resolvePick, buildTeamKeyIndex(groups));

const searchHint = (
    drafts: readonly CanvasDraft[],
    groups: readonly CanvasGroup[],
    query: SearchQuery,
    resolvePick: (pickValue: string) => string
) =>
    computeMatchupScopeHint(
        drafts,
        groups,
        query,
        resolvePick,
        buildTeamKeyIndex(groups)
    );

const sideOf = (draft: CanvasDraft, group: CanvasGroup | undefined, key: string) =>
    teamSideInDraft(draft, group, key, buildTeamKeyIndex(group ? [group] : []));

const optionLabels = (
    groups: readonly CanvasGroup[],
    scope: SearchQuery["scope"] = "all"
) => getTeamOptions(buildTeamKeyIndex(groups), groups, scope).map((o) => o.label);

const championOnly = (championId: string): SearchQuery => ({
    championId,
    teamKey: null,
    opponentKey: null,
    bucket: null,
    scope: "all"
});

const matchup = (
    team: string,
    opponent: string,
    overrides: Partial<SearchQuery> = {}
): SearchQuery => ({
    championId: null,
    teamKey: nameKey(team),
    opponentKey: nameKey(opponent),
    bucket: null,
    scope: "all",
    ...overrides
});

const emptyPicks = (): string[] => Array.from({ length: 20 }, () => "");

/** All 20 slots filled with unique filler; overrides set specific indices. */
const fullPicks = (overrides: Record<number, string> = {}): string[] => {
    const picks = Array.from({ length: 20 }, (_, i) => `Filler${i}`);
    for (const [index, value] of Object.entries(overrides)) {
        picks[Number(index)] = value;
    }
    return picks;
};

type InnerDraft = CanvasDraft["Draft"];

const makeDraft = (
    id: string,
    picks: string[],
    extra: Partial<Omit<InnerDraft, "picks">> & { group_id?: string | null } = {}
): CanvasDraft => {
    const { group_id, ...inner } = extra;
    return {
        draft_id: id,
        positionX: 0,
        positionY: 0,
        group_id: group_id ?? null,
        Draft: { id, name: id, type: "canvas", picks, ...inner }
    };
};

const makeGroup = (
    id: string,
    metadata: CanvasGroup["metadata"] = {},
    teams: { Team1?: CanvasGroup["Team1"]; Team2?: CanvasGroup["Team2"] } = {},
    type: CanvasGroup["type"] = "series"
): CanvasGroup => ({
    id,
    canvas_id: "canvas-1",
    name: id,
    type,
    positionX: 0,
    positionY: 0,
    metadata,
    ...(teams.Team1 !== undefined ? { Team1: teams.Team1 } : {}),
    ...(teams.Team2 !== undefined ? { Team2: teams.Team2 } : {})
});

const makeTeam = (id: string, name: string): CanvasGroup["Team1"] => ({
    id,
    owner_id: "owner-1",
    name,
    region: "NA"
});

describe("classifySlot", () => {
    it("classifies the four index ranges", () => {
        expect(classifySlot(0)).toEqual({ phase: "ban", side: "blue" });
        expect(classifySlot(4)).toEqual({ phase: "ban", side: "blue" });
        expect(classifySlot(5)).toEqual({ phase: "ban", side: "red" });
        expect(classifySlot(9)).toEqual({ phase: "ban", side: "red" });
        expect(classifySlot(10)).toEqual({ phase: "pick", side: "blue" });
        expect(classifySlot(14)).toEqual({ phase: "pick", side: "blue" });
        expect(classifySlot(15)).toEqual({ phase: "pick", side: "red" });
        expect(classifySlot(19)).toEqual({ phase: "pick", side: "red" });
    });
});

describe("isDraftInProgress", () => {
    it("uses completed flag when present (versus-imported drafts)", () => {
        expect(
            isDraftInProgress(makeDraft("a", emptyPicks(), { completed: false }))
        ).toBe(true);
        expect(isDraftInProgress(makeDraft("b", emptyPicks(), { completed: true }))).toBe(
            false
        );
    });

    it("falls back to empty pick slots for manual drafts", () => {
        expect(isDraftInProgress(makeDraft("a", fullPicks()))).toBe(false);
        expect(isDraftInProgress(makeDraft("b", fullPicks({ 12: "" })))).toBe(true);
        // Empty BAN slots alone do not mean in progress
        expect(isDraftInProgress(makeDraft("c", fullPicks({ 0: "", 7: "" })))).toBe(
            false
        );
    });
});

describe("computeSearchResults — champion-only", () => {
    it("matches picks and bans with slot classification", () => {
        const drafts = [
            makeDraft("d1", fullPicks({ 2: "Jinx", 16: "Jinx" })),
            makeDraft("d2", fullPicks({ 11: "Jinx" })),
            makeDraft("d3", fullPicks())
        ];
        const results = search(drafts, [], championOnly("Jinx"), identity);

        expect(results.buckets).toBeNull();
        expect(results.matches.map((m) => m.draftId)).toEqual(["d1", "d2"]);
        expect(results.matches[0].slots).toEqual([
            { index: 2, phase: "ban", side: "blue", bucket: null },
            { index: 16, phase: "pick", side: "red", bucket: null }
        ]);
        expect(results.matches[1].slots).toEqual([
            { index: 11, phase: "pick", side: "blue", bucket: null }
        ]);
    });

    it("resolves legacy pick values through the injected resolver", () => {
        const legacyResolver = (value: string) => (value === "222" ? "Jinx" : value);
        const drafts = [makeDraft("d1", fullPicks({ 13: "222" }))];
        const results = search(drafts, [], championOnly("Jinx"), legacyResolver);
        expect(results.matches).toHaveLength(1);
        expect(results.matches[0].slots[0].index).toBe(13);
    });

    it("never matches empty slots even if the resolver would map them", () => {
        const sloppyResolver = () => "Jinx";
        const drafts = [makeDraft("d1", emptyPicks())];
        const results = search(drafts, [], championOnly("Jinx"), sloppyResolver);
        expect(results.matches).toHaveLength(0);
    });

    it("flags in-progress matches and carries groupId", () => {
        const drafts = [
            makeDraft("d1", fullPicks({ 10: "Jinx", 14: "" }), { group_id: "g1" })
        ];
        const results = search(drafts, [makeGroup("g1")], championOnly("Jinx"), identity);
        expect(results.matches[0].inProgress).toBe(true);
        expect(results.matches[0].groupId).toBe("g1");
        expect(results.matches[0].outcome).toBeNull();
    });
});

describe("teamSideInDraft", () => {
    const group = makeGroup("g1", { blueTeamName: "T1", redTeamName: "GenG" });

    it("maps team1/team2 through blueSideTeam (default team1 = blue)", () => {
        const game1 = makeDraft("d1", fullPicks(), { group_id: "g1" });
        expect(sideOf(game1, group, nameKey("T1"))).toBe("blue");
        expect(sideOf(game1, group, nameKey("GenG"))).toBe("red");

        const game2 = makeDraft("d2", fullPicks(), { group_id: "g1", blueSideTeam: 2 });
        expect(sideOf(game2, group, nameKey("T1"))).toBe("red");
        expect(sideOf(game2, group, nameKey("GenG"))).toBe("blue");
    });

    it("keys unlinked names case-insensitively with trimming", () => {
        const padded = makeGroup("g1", { blueTeamName: " T1 ", redTeamName: "GENG" });
        const game = makeDraft("d1", fullPicks(), { group_id: "g1" });
        expect(sideOf(game, padded, nameKey("t1"))).toBe("blue");
        expect(sideOf(game, padded, nameKey("  geng  "))).toBe("red");
        expect(nameKey("  geng  ")).toBe("name:geng");
    });

    it("returns null for missing group or unknown team", () => {
        const game = makeDraft("d1", fullPicks());
        expect(sideOf(game, undefined, nameKey("T1"))).toBeNull();
        expect(sideOf(game, group, nameKey("DRX"))).toBeNull();
        expect(sideOf(game, makeGroup("g2"), nameKey("T1"))).toBeNull();
    });
});

describe("bucketFor", () => {
    it("classifies all four combinations", () => {
        expect(bucketFor({ phase: "pick", side: "blue" }, "blue")).toBe("pickedBy");
        expect(bucketFor({ phase: "pick", side: "red" }, "blue")).toBe("pickedAgainst");
        expect(bucketFor({ phase: "ban", side: "blue" }, "blue")).toBe("bannedBy");
        expect(bucketFor({ phase: "ban", side: "red" }, "blue")).toBe("bannedAgainst");
    });
});

describe("getTeamOptions", () => {
    it("dedupes case-insensitively, keeps first casing, sorts, skips blanks", () => {
        const groups = [
            makeGroup("g1", { blueTeamName: "T1", redTeamName: "GenG" }),
            makeGroup("g2", { blueTeamName: "geng", redTeamName: "  " }),
            makeGroup("g3", {})
        ];
        expect(optionLabels(groups)).toEqual(["GenG", "T1"]);
        expect(
            getTeamOptions(buildTeamKeyIndex(groups), groups, "all").map((o) => o.key)
        ).toEqual(["name:geng", "name:t1"]);
    });
});

describe("buildTeamKeyIndex — slot keys", () => {
    it("keys a linked slot by id (entity wins over the metadata string)", () => {
        const group = makeGroup(
            "g1",
            { blueTeamName: "Old T1", redTeamName: "Old T2" },
            { Team1: makeTeam("t1", "T1 Esports"), Team2: null }
        );
        const index = buildTeamKeyIndex([group]);
        expect(index.keysByGroup.get("g1")).toEqual({
            team1: "id:t1",
            team2: "name:old t2"
        });
        expect(index.labelByKey.get("id:t1")).toBe("T1 Esports");
        expect(index.labelByKey.get("name:old t2")).toBe("Old T2");
    });

    it("keys by team1_id when the Team entity is absent from the payload", () => {
        const group: CanvasGroup = {
            ...makeGroup("g1", { blueTeamName: "Gen.G" }),
            team1_id: "t9"
        };
        const index = buildTeamKeyIndex([group]);
        expect(index.keysByGroup.get("g1")?.team1).toBe("id:t9");
        expect(index.labelByKey.get("id:t9")).toBe("Gen.G");
    });

    it("falls back to metadata strings when unlinked", () => {
        const group = makeGroup("g1", { blueTeamName: "Gen.G", redTeamName: "DK" });
        expect(buildTeamKeyIndex([group]).keysByGroup.get("g1")).toEqual({
            team1: "name:gen.g",
            team2: "name:dk"
        });
    });

    it("gives null for missing names on both sides", () => {
        expect(buildTeamKeyIndex([makeGroup("g1")]).keysByGroup.get("g1")).toEqual({
            team1: null,
            team2: null
        });
    });
});

describe("getTeamOptions — entity-backed", () => {
    it("surfaces the linked entity name instead of the stale metadata string", () => {
        const groups = [
            makeGroup(
                "g1",
                { blueTeamName: "Old Name", redTeamName: "DK" },
                { Team1: makeTeam("t1", "T1 Esports") }
            )
        ];
        expect(optionLabels(groups)).toEqual(["DK", "T1 Esports"]);
    });
});

describe("teamSideInDraft — entity-backed", () => {
    it("resolves a filter on the linked entity name to the correct side", () => {
        const group = makeGroup(
            "g1",
            { blueTeamName: "Old Name", redTeamName: "GenG" },
            { Team1: makeTeam("t1", "T1 Esports") }
        );
        const game = makeDraft("d1", fullPicks(), { group_id: "g1" });
        expect(sideOf(game, group, "id:t1")).toBe("blue");
        // the stale metadata name no longer matches once linked
        expect(sideOf(game, group, nameKey("Old Name"))).toBeNull();
    });
});

describe("computeSearchResults — team-only (champion optional)", () => {
    const groups = [
        makeGroup(
            "g1",
            { blueTeamName: "T1", redTeamName: "GenG" },
            { Team1: makeTeam("t1", "T1 Esports") }
        )
    ];
    const teamOnly = (
        teamKey: string,
        scope: SearchQuery["scope"] = "all"
    ): SearchQuery => ({
        championId: null,
        teamKey,
        opponentKey: null,
        bucket: null,
        scope
    });

    it("matches one card-level DraftMatch per draft the team is in", () => {
        const drafts = [
            makeDraft("d1", fullPicks(), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            }),
            makeDraft("d2", fullPicks(), {
                group_id: "g1",
                completed: true,
                winner: "red"
            }),
            // team not in this ungrouped draft → excluded
            makeDraft("d3", fullPicks())
        ];
        const results = search(drafts, groups, teamOnly("id:t1"), identity);

        expect(results.buckets).toBeNull();
        expect(results.matches.map((m) => m.draftId)).toEqual(["d1", "d2"]);
        // card-level: no per-slot highlights
        expect(results.matches[0].slots).toEqual([]);
        expect(results.matches[1].slots).toEqual([]);
        expect(results.matches[0].groupId).toBe("g1");
    });

    it("resolves the team via the string fallback when unlinked", () => {
        const stringGroups = [
            makeGroup("g1", { blueTeamName: "T1", redTeamName: "GenG" })
        ];
        const drafts = [
            makeDraft("d1", fullPicks(), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            })
        ];
        const results = search(drafts, stringGroups, teamOnly(nameKey("geng")), identity);
        expect(results.matches.map((m) => m.draftId)).toEqual(["d1"]);
    });

    it("excludes drafts whose group does not contain the team", () => {
        const drafts = [
            makeDraft("d1", fullPicks(), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            })
        ];
        const results = search(drafts, groups, teamOnly(nameKey("DRX")), identity);
        expect(results.matches).toEqual([]);
        expect(results.teamRecord).toEqual({
            games: 0,
            wins: 0,
            losses: 0,
            noResult: 0,
            inProgress: 0
        });
    });

    it("computes the team's W/L record with side-swap and winner mapping", () => {
        const drafts = [
            // T1 on blue, blue wins → win
            makeDraft("d1", fullPicks(), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            }),
            // T1 on blue, red wins → loss
            makeDraft("d2", fullPicks(), {
                group_id: "g1",
                completed: true,
                winner: "red"
            }),
            // side-swap: T1 on red (blueSideTeam 2), red wins → win
            makeDraft("d3", fullPicks(), {
                group_id: "g1",
                blueSideTeam: 2,
                completed: true,
                winner: "red"
            }),
            // completed, no winner → no result
            makeDraft("d4", fullPicks(), { group_id: "g1", completed: true }),
            // in progress
            makeDraft("d5", fullPicks({ 14: "" }), { group_id: "g1", completed: false })
        ];
        const results = search(drafts, groups, teamOnly("id:t1"), identity);

        expect(results.buckets).toBeNull();
        expect(results.teamRecord).toEqual({
            games: 5,
            wins: 2,
            losses: 1,
            noResult: 1,
            inProgress: 1
        });
        expect(results.matches[3].outcome).toBe("noResult");
        expect(results.matches[4].inProgress).toBe(true);
        expect(results.matches[4].outcome).toBeNull();
    });

    it("leaves teamRecord null for champion-only and champion+team queries", () => {
        const drafts = [
            makeDraft("d1", fullPicks({ 12: "Jinx" }), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            })
        ];
        const championOnlyResults = search(
            drafts,
            groups,
            championOnly("Jinx"),
            identity
        );
        expect(championOnlyResults.teamRecord).toBeNull();

        const championPlusTeam = search(
            drafts,
            groups,
            {
                championId: "Jinx",
                teamKey: "id:t1",
                opponentKey: null,
                bucket: null,
                scope: "all"
            },
            identity
        );
        expect(championPlusTeam.teamRecord).toBeNull();
        expect(championPlusTeam.buckets).not.toBeNull();
    });
});

describe("computeSearchResults — team filter", () => {
    const groups = [makeGroup("g1", { blueTeamName: "T1", redTeamName: "GenG" })];
    const query = (
        bucket: SearchQuery["bucket"] = null,
        scope: SearchQuery["scope"] = "all"
    ): SearchQuery => ({
        championId: "Jinx",
        teamKey: nameKey("T1"),
        opponentKey: null,
        bucket,
        scope
    });

    it("drops ungrouped drafts and buckets slots relative to the team", () => {
        const drafts = [
            makeDraft("d1", fullPicks({ 12: "Jinx" }), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            }),
            makeDraft("d2", fullPicks({ 3: "Jinx" }), {
                group_id: "g1",
                blueSideTeam: 2,
                completed: true,
                winner: "blue"
            }),
            makeDraft("d3", fullPicks({ 10: "Jinx" }))
        ];
        const results = search(drafts, groups, query(), identity);

        expect(results.matches.map((m) => m.draftId)).toEqual(["d1", "d2"]);
        expect(results.matches[0].slots[0].bucket).toBe("pickedBy");
        expect(results.matches[0].outcome).toBe("win");
        expect(results.matches[1].slots[0].bucket).toBe("bannedAgainst");
        expect(results.matches[1].outcome).toBe("loss");
    });

    it("aggregates bucket summaries with W/L, no-result, and in-progress", () => {
        const drafts = [
            makeDraft("d1", fullPicks({ 12: "Jinx" }), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            }),
            makeDraft("d2", fullPicks({ 12: "Jinx" }), {
                group_id: "g1",
                completed: true,
                winner: "red"
            }),
            makeDraft("d3", fullPicks({ 12: "Jinx" }), {
                group_id: "g1",
                completed: true
            }),
            makeDraft("d4", fullPicks({ 12: "Jinx", 14: "" }), {
                group_id: "g1",
                completed: false
            }),
            makeDraft("d5", fullPicks({ 17: "Jinx" }), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            })
        ];
        const results = search(drafts, groups, query(), identity);
        const buckets = results.buckets;
        expect(buckets).not.toBeNull();
        if (buckets === null) return;

        expect(buckets.pickedBy).toEqual({
            games: 4,
            wins: 1,
            losses: 1,
            noResult: 1,
            inProgress: 1
        });
        expect(buckets.pickedAgainst).toEqual({
            games: 1,
            wins: 1,
            losses: 0,
            noResult: 0,
            inProgress: 0
        });
        expect(buckets.bannedBy.games).toBe(0);
        expect(buckets.bannedAgainst.games).toBe(0);
    });

    it("bucket filter narrows matches but summaries stay complete", () => {
        const drafts = [
            makeDraft("d1", fullPicks({ 12: "Jinx" }), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            }),
            makeDraft("d2", fullPicks({ 2: "Jinx" }), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            })
        ];
        const results = search(drafts, groups, query("pickedBy"), identity);

        expect(results.matches.map((m) => m.draftId)).toEqual(["d1"]);
        const buckets = results.buckets;
        expect(buckets).not.toBeNull();
        if (buckets === null) return;
        expect(buckets.pickedBy.games).toBe(1);
        expect(buckets.bannedBy.games).toBe(1);
    });
});

describe("team identity is gated on game classification, not group type", () => {
    const untaggedCustom = makeGroup(
        "g1",
        { blueTeamName: "T1", redTeamName: "GenG" },
        {},
        "custom"
    );

    it("resolves no team names for an untagged custom group", () => {
        expect(buildTeamKeyIndex([untaggedCustom]).keysByGroup.get("g1")).toEqual({
            team1: null,
            team2: null
        });
    });

    it("offers no team filter options from an untagged custom group", () => {
        expect(optionLabels([untaggedCustom])).toEqual([]);
    });

    it("matches no side for a draft in an untagged custom group", () => {
        const draft = makeDraft("d1", fullPicks(), { group_id: "g1" });
        expect(sideOf(draft, untaggedCustom, nameKey("T1"))).toBeNull();
    });

    it("ignores a linked Team entity on an untagged custom group", () => {
        const linked = makeGroup("g2", {}, { Team1: makeTeam("t1", "T1") }, "custom");
        expect(buildTeamKeyIndex([linked]).keysByGroup.get("g2")).toEqual({
            team1: null,
            team2: null
        });
    });

    it("resolves names for a custom group tagged scrim", () => {
        const tagged = makeGroup(
            "g4",
            { blueTeamName: "T1", redTeamName: "GenG", gameType: "scrim" },
            {},
            "custom"
        );
        expect(buildTeamKeyIndex([tagged]).keysByGroup.get("g4")).toEqual({
            team1: "name:t1",
            team2: "name:geng"
        });
        expect(optionLabels([tagged])).toEqual(["GenG", "T1"]);
        const draft = makeDraft("d1", fullPicks(), { group_id: "g4" });
        expect(sideOf(draft, tagged, nameKey("T1"))).toBe("blue");
    });

    it("resolves names for a scratch group but keeps it out of the default scope", () => {
        // Names must resolve or a scratch-scoped search could never find its
        // games. Exclusion happens at the scope filter instead.
        const scratch = makeGroup("g5", {
            blueTeamName: "T1",
            redTeamName: "GenG",
            gameType: "scratch"
        });
        expect(buildTeamKeyIndex([scratch]).keysByGroup.get("g5")).toEqual({
            team1: "name:t1",
            team2: "name:geng"
        });
        expect(optionLabels([scratch], "all")).toEqual([]);
        expect(optionLabels([scratch], "scratch")).toEqual(["GenG", "T1"]);
    });

    it("still resolves names for untagged series groups", () => {
        const series = makeGroup("g3", { blueTeamName: "T1", redTeamName: "GenG" });
        expect(buildTeamKeyIndex([series]).keysByGroup.get("g3")).toEqual({
            team1: "name:t1",
            team2: "name:geng"
        });
    });
});

describe("champion-only search spans the whole canvas regardless of classification", () => {
    // Navigation, not aggregation: a champion-only query deliberately searches
    // loose cards and custom groups too. An unconditional scope pre-filter would
    // silently drop most of a canvas.
    const groups = [
        makeGroup("custom", { blueTeamName: "T1", redTeamName: "GenG" }, {}, "custom"),
        makeGroup("series", { blueTeamName: "T1", redTeamName: "GenG" })
    ];
    const drafts = [
        makeDraft("loose", fullPicks({ 12: "Jinx" })),
        makeDraft("inCustom", fullPicks({ 12: "Jinx" }), { group_id: "custom" }),
        makeDraft("inSeries", fullPicks({ 12: "Jinx" }), { group_id: "series" })
    ];

    it("returns loose, custom-group and series drafts alike under 'all'", () => {
        const results = search(drafts, groups, championOnly("Jinx"), identity);
        expect(results.matches.map((m) => m.draftId)).toEqual([
            "loose",
            "inCustom",
            "inSeries"
        ]);
    });
});

describe("champion-only search honours a NAMED scope", () => {
    // Scope used to be ignored entirely without a team filter, which made the
    // chips look broken: picking Scratch still returned every instance.
    const groups = [
        makeGroup("scratchGrp", { gameType: "scratch" }, {}, "custom"),
        makeGroup("scrimGrp", { gameType: "scrim" }, {}, "custom"),
        makeGroup("officialGrp", { gameType: "official" })
    ];
    const drafts = [
        makeDraft("loose", fullPicks({ 12: "Jinx" })),
        makeDraft("inScratch", fullPicks({ 12: "Jinx" }), { group_id: "scratchGrp" }),
        makeDraft("inScrim", fullPicks({ 12: "Jinx" }), { group_id: "scrimGrp" }),
        makeDraft("inOfficial", fullPicks({ 12: "Jinx" }), { group_id: "officialGrp" })
    ];
    const query = (scope: SearchQuery["scope"]): SearchQuery => ({
        championId: "Jinx",
        teamKey: null,
        opponentKey: null,
        bucket: null,
        scope
    });

    it("'scratch' returns only the scratch group's draft", () => {
        const results = search(drafts, groups, query("scratch"), identity);
        expect(results.matches.map((m) => m.draftId)).toEqual(["inScratch"]);
    });

    it("'scrim' and 'official' each return only their own", () => {
        expect(
            search(drafts, groups, query("scrim"), identity).matches.map((m) => m.draftId)
        ).toEqual(["inScrim"]);
        expect(
            search(drafts, groups, query("official"), identity).matches.map(
                (m) => m.draftId
            )
        ).toEqual(["inOfficial"]);
    });

    it("a named scope drops the loose card, which has no classification at all", () => {
        for (const scope of ["scratch", "scrim", "official"] as const) {
            const ids = search(drafts, groups, query(scope), identity).matches.map(
                (m) => m.draftId
            );
            expect(ids).not.toContain("loose");
        }
    });

    it("but 'all' still returns every one of them, loose card included", () => {
        // The guarantee that must survive: "all" is no filter when navigating.
        // Reusing the aggregation predicate here would drop the loose card and
        // every untagged custom group — most of a real canvas.
        expect(
            search(drafts, groups, query("all"), identity).matches.map((m) => m.draftId)
        ).toEqual(["loose", "inScratch", "inScrim", "inOfficial"]);
    });

    it("leaves buckets and teamRecord null regardless of scope", () => {
        for (const scope of SCOPE_VALUES) {
            const results = search(drafts, groups, query(scope), identity);
            expect(results.buckets).toBeNull();
            expect(results.teamRecord).toBeNull();
        }
    });
});

describe("scope filter", () => {
    const groups = [
        makeGroup("off", {
            blueTeamName: "T1",
            redTeamName: "GenG",
            gameType: "official"
        }),
        makeGroup("scr", { blueTeamName: "T1", redTeamName: "DRX", gameType: "scrim" })
    ];
    // T1 is blue side in both: one official win, one scrim loss.
    const drafts = [
        makeDraft("d-off", fullPicks({ 12: "Jinx" }), {
            group_id: "off",
            completed: true,
            winner: "blue"
        }),
        makeDraft("d-scr", fullPicks({ 12: "Jinx" }), {
            group_id: "scr",
            completed: true,
            winner: "red"
        })
    ];

    const teamOnly = (scope: SearchQuery["scope"]): SearchQuery => ({
        championId: null,
        teamKey: nameKey("T1"),
        opponentKey: null,
        bucket: null,
        scope
    });
    const championPlusTeam = (scope: SearchQuery["scope"]): SearchQuery => ({
        championId: "Jinx",
        teamKey: nameKey("T1"),
        opponentKey: null,
        bucket: null,
        scope
    });

    it("'all' gives the combined record", () => {
        const results = search(drafts, groups, teamOnly("all"), identity);
        expect(results.teamRecord).toEqual({
            games: 2,
            wins: 1,
            losses: 1,
            noResult: 0,
            inProgress: 0
        });
    });

    it("'official' and 'scrim' narrow the record to their subsets", () => {
        const official = search(drafts, groups, teamOnly("official"), identity);
        expect(official.matches.map((m) => m.draftId)).toEqual(["d-off"]);
        expect(official.teamRecord).toEqual({
            games: 1,
            wins: 1,
            losses: 0,
            noResult: 0,
            inProgress: 0
        });

        const scrim = search(drafts, groups, teamOnly("scrim"), identity);
        expect(scrim.matches.map((m) => m.draftId)).toEqual(["d-scr"]);
        expect(scrim.teamRecord).toEqual({
            games: 1,
            wins: 0,
            losses: 1,
            noResult: 0,
            inProgress: 0
        });
    });

    it("narrows the champion+team bucket summaries the same way", () => {
        const all = search(drafts, groups, championPlusTeam("all"), identity);
        expect(all.buckets?.pickedBy.games).toBe(2);

        const official = search(drafts, groups, championPlusTeam("official"), identity);
        expect(official.matches.map((m) => m.draftId)).toEqual(["d-off"]);
        expect(official.buckets?.pickedBy.games).toBe(1);
        expect(official.buckets?.pickedBy.wins).toBe(1);

        const scrim = search(drafts, groups, championPlusTeam("scrim"), identity);
        expect(scrim.matches.map((m) => m.draftId)).toEqual(["d-scr"]);
        expect(scrim.buckets?.pickedBy.games).toBe(1);
        expect(scrim.buckets?.pickedBy.losses).toBe(1);
    });

    it("'scratch' finds only scratch games, and 'all' excludes them", () => {
        const scratchGroups = [
            makeGroup("s1", {
                blueTeamName: "T1",
                redTeamName: "GenG",
                gameType: "scratch"
            }),
            ...groups
        ];
        const scratchDrafts = [
            makeDraft("d-scratch", fullPicks({ 12: "Jinx" }), {
                group_id: "s1",
                completed: true,
                winner: "blue"
            }),
            ...drafts
        ];

        const scratchOnly = search(
            scratchDrafts,
            scratchGroups,
            teamOnly("scratch"),
            identity
        );
        expect(scratchOnly.matches.map((m) => m.draftId)).toEqual(["d-scratch"]);
        expect(scratchOnly.teamRecord?.games).toBe(1);

        // and the scratch draft never leaks into the default scope
        const all = search(scratchDrafts, scratchGroups, teamOnly("all"), identity);
        expect(all.matches.map((m) => m.draftId)).toEqual(["d-off", "d-scr"]);
        expect(all.teamRecord?.games).toBe(2);
    });

    it("still produces a record for a legacy untagged series under 'all'", () => {
        // The D6 fallback resolves it to scrim, so 'all' must accept it — this is
        // every localStorage canvas and every row the migration has not reached.
        const legacy = [makeGroup("legacy", { blueTeamName: "T1", redTeamName: "GenG" })];
        const legacyDrafts = [
            makeDraft("d1", fullPicks(), {
                group_id: "legacy",
                completed: true,
                winner: "blue"
            })
        ];
        const results = search(legacyDrafts, legacy, teamOnly("all"), identity);
        expect(results.teamRecord?.games).toBe(1);
        expect(results.teamRecord?.wins).toBe(1);

        // and it filters as a scrim, not as an official match
        expect(
            search(legacyDrafts, legacy, teamOnly("scrim"), identity).teamRecord?.games
        ).toBe(1);
        expect(
            search(legacyDrafts, legacy, teamOnly("official"), identity).teamRecord?.games
        ).toBe(0);
    });
});

describe("computeSearchResults — matchup (opponentKey)", () => {
    const scrimTeams = (blue: string, red: string): CanvasGroup["metadata"] => ({
        blueTeamName: blue,
        redTeamName: red,
        gameType: "scrim"
    });
    // TSM vs C9 (2 games, one with sides swapped), TSM vs TL, C9 vs TL.
    const groups = [
        makeGroup("g-ab", scrimTeams("TSM", "C9")),
        makeGroup("g-ac", scrimTeams("TSM", "TL")),
        makeGroup("g-bc", scrimTeams("C9", "TL"))
    ];
    const drafts = [
        // TSM on blue (blueSideTeam defaults to 1), blue wins => TSM win
        makeDraft("d1", fullPicks({ 10: "Jinx" }), {
            group_id: "g-ab",
            winner: "blue"
        }),
        // blueSideTeam 2 => C9 on blue; blue wins => TSM loss, TSM side red
        makeDraft("d2", fullPicks(), {
            group_id: "g-ab",
            winner: "blue",
            blueSideTeam: 2
        }),
        makeDraft("d3", fullPicks({ 10: "Jinx" }), { group_id: "g-ac", winner: "blue" }),
        makeDraft("d4", fullPicks(), { group_id: "g-bc", winner: "blue" })
    ];

    it("team-only matchup narrows to head-to-head games only", () => {
        const results = search(drafts, groups, matchup("TSM", "C9"), identity);
        expect(results.matches.map((m) => m.draftId).sort()).toEqual(["d1", "d2"]);
    });

    it("keeps outcome and teamRecord from the team key perspective", () => {
        const results = search(drafts, groups, matchup("TSM", "C9"), identity);
        const byId = new Map(results.matches.map((m) => [m.draftId, m]));
        expect(byId.get("d1")?.outcome).toBe("win");
        expect(byId.get("d2")?.outcome).toBe("loss");
        expect(results.teamRecord).toMatchObject({ games: 2, wins: 1, losses: 1 });
    });

    it("carries teamSide, including the swapped-sides game", () => {
        const results = search(drafts, groups, matchup("TSM", "C9"), identity);
        const byId = new Map(results.matches.map((m) => [m.draftId, m]));
        expect(byId.get("d1")?.teamSide).toBe("blue");
        expect(byId.get("d2")?.teamSide).toBe("red");
    });

    it("champion + matchup filters slots and buckets to head-to-head games", () => {
        const query = matchup("TSM", "C9", { championId: "Jinx" });
        const results = search(drafts, groups, query, identity);
        // Jinx appears in d1 (head-to-head) and d3 (TSM vs TL) — only d1 counts.
        expect(results.matches.map((m) => m.draftId)).toEqual(["d1"]);
        expect(results.buckets?.pickedBy.games).toBe(1);
    });

    it("does not resolve the OPPONENT via per-card name overrides (R3)", () => {
        // The group resolves TSM only (team2 metadata absent); the card's own
        // team2Name says C9. The primary team filter matches via the group —
        // so a naive opponent check reading card overrides is the ONLY way
        // this could wrongly pass. It must not.
        const overrideGroups = [
            makeGroup("g-o", { blueTeamName: "TSM", gameType: "scrim" })
        ];
        const withOverride: CanvasDraft = {
            ...makeDraft("do", fullPicks(), { group_id: "g-o", winner: "blue" }),
            team2Name: "C9"
        };
        const results = search(
            [withOverride],
            overrideGroups,
            matchup("TSM", "C9"),
            identity
        );
        expect(results.matches).toEqual([]);
        // Sanity: the primary filter alone DOES see the game.
        expect(
            search(
                [withOverride],
                overrideGroups,
                { ...matchup("TSM", "C9"), opponentKey: null },
                identity
            ).matches.map((m) => m.draftId)
        ).toEqual(["do"]);
    });

    it("opponent identical to team can never match", () => {
        const results = search(drafts, groups, matchup("TSM", "TSM"), identity);
        expect(results.matches).toEqual([]);
    });

    it("is ignored without a team filter (championId-only query)", () => {
        const query: SearchQuery = {
            ...championOnly("Jinx"),
            opponentKey: nameKey("C9")
        };
        const results = search(drafts, groups, query, identity);
        expect(results.matches.map((m) => m.draftId).sort()).toEqual(["d1", "d3"]);
    });

    it("respects scope: an official-scoped matchup over scrim games is empty", () => {
        const results = search(
            drafts,
            groups,
            matchup("TSM", "C9", { scope: "official" }),
            identity
        );
        expect(results.matches).toEqual([]);
    });

    it("champion-only matches carry teamSide null", () => {
        const results = search(drafts, groups, championOnly("Jinx"), identity);
        expect(results.matches.every((m) => m.teamSide === null)).toBe(true);
    });
});

describe("getOpponentOptions", () => {
    it("is the scope-aware team list minus the selected team, case-insensitively", () => {
        const groups = [
            makeGroup("g-ab", {
                blueTeamName: "TSM",
                redTeamName: "C9",
                gameType: "scrim"
            }),
            makeGroup("g-ac", {
                blueTeamName: "TSM",
                redTeamName: "TL",
                gameType: "scrim"
            })
        ];
        expect(
            getOpponentOptions(
                buildTeamKeyIndex(groups),
                groups,
                "all",
                nameKey("tsm")
            ).map((o) => o.label)
        ).toEqual(["C9", "TL"]);
    });
});

describe("sortDraftMatches", () => {
    const groups = [
        makeGroup("g-old", { gameType: "scrim" }),
        makeGroup("g-new", { gameType: "scrim" })
    ].map((group, i) => ({
        ...group,
        createdAt: i === 0 ? "2026-08-01T00:00:00Z" : "2026-08-10T00:00:00Z"
    }));
    const drafts = [
        makeDraft("old-g2", fullPicks(), { group_id: "g-old", seriesIndex: 2 }),
        makeDraft("old-g1", fullPicks(), { group_id: "g-old", seriesIndex: 1 }),
        makeDraft("new-g1", fullPicks(), { group_id: "g-new", seriesIndex: 1 }),
        {
            ...makeDraft("loose-mid", fullPicks()),
            createdAt: "2026-08-05T00:00:00Z"
        }
    ];
    const asMatch = (draftId: string, groupId: string | null): DraftMatch => ({
        draftId,
        groupId,
        teamSide: null,
        slots: [],
        inProgress: false,
        outcome: null
    });
    const matches = [
        asMatch("old-g2", "g-old"),
        asMatch("loose-mid", null),
        asMatch("new-g1", "g-new"),
        asMatch("old-g1", "g-old")
    ];

    it("orders blocks newest-first, games ascending within a group, loose cards interleaved", () => {
        const sorted = sortDraftMatches(matches, drafts, groups);
        expect(sorted.map((m) => m.draftId)).toEqual([
            "new-g1",
            "loose-mid",
            "old-g1",
            "old-g2"
        ]);
    });

    it("orders blocks by played date when they have one (series start = earliest game)", () => {
        // g-old was played after g-new and the loose card, though placed first.
        const played = drafts.map((cd) =>
            cd.Draft.id === "old-g1"
                ? { ...cd, Draft: { ...cd.Draft, playedAt: "2026-09-02T18:00:00Z" } }
                : cd.Draft.id === "old-g2"
                  ? { ...cd, Draft: { ...cd.Draft, playedAt: "2026-09-01T18:00:00Z" } }
                  : cd.Draft.id === "loose-mid"
                    ? { ...cd, Draft: { ...cd.Draft, playedAt: "2026-07-01T00:00:00Z" } }
                    : cd
        );
        expect(sortDraftMatches(matches, played, groups).map((m) => m.draftId)).toEqual([
            "old-g1",
            "old-g2",
            "new-g1",
            "loose-mid"
        ]);
    });

    it("dates a series by all its games, not only the matched ones", () => {
        const withUnmatched = [
            ...drafts,
            makeDraft("new-g0", fullPicks(), {
                group_id: "g-new",
                seriesIndex: 0,
                playedAt: "2026-07-15T00:00:00Z"
            })
        ];
        // new-g0 isn't a match, but it dates g-new to July: below everything.
        expect(
            sortDraftMatches(matches, withUnmatched, groups).map((m) => m.draftId)
        ).toEqual(["loose-mid", "old-g1", "old-g2", "new-g1"]);
    });

    it("is deterministic regardless of input order", () => {
        const reversed = [...matches].reverse();
        expect(sortDraftMatches(reversed, drafts, groups).map((m) => m.draftId)).toEqual(
            sortDraftMatches(matches, drafts, groups).map((m) => m.draftId)
        );
    });

    it("missing dates sort AFTER dated entries, tiebroken by id", () => {
        // The dated entry is load-bearing: a parseTime that mapped a missing
        // date to +Infinity instead of 0 would put undated blocks FIRST under
        // the descending block sort and still pass an all-undated fixture.
        const mixed = [
            asMatch("b-loose", null),
            asMatch("dated", null),
            asMatch("a-loose", null)
        ];
        const mixedDrafts = [
            makeDraft("b-loose", fullPicks()),
            makeDraft("a-loose", fullPicks()),
            { ...makeDraft("dated", fullPicks()), createdAt: "2026-08-05T00:00:00Z" }
        ];
        expect(sortDraftMatches(mixed, mixedDrafts, []).map((m) => m.draftId)).toEqual([
            "dated",
            "a-loose",
            "b-loose"
        ]);
    });
});

describe("computeMatchupScopeHint", () => {
    const groups = [
        makeGroup("g-scrim", {
            blueTeamName: "TSM",
            redTeamName: "C9",
            gameType: "scrim"
        }),
        makeGroup("g-scratch", {
            blueTeamName: "TSM",
            redTeamName: "C9",
            gameType: "scratch"
        })
    ];
    const drafts = [
        makeDraft("s1", fullPicks(), { group_id: "g-scrim" }),
        makeDraft("s2", fullPicks(), { group_id: "g-scrim" }),
        makeDraft("x1", fullPicks(), { group_id: "g-scratch" })
    ];

    it("reports games under other named scopes when the primary scope hides them", () => {
        expect(
            searchHint(
                drafts,
                groups,
                matchup("TSM", "C9", { scope: "official" }),
                identity
            )
        ).toEqual([
            { scope: "scrim", games: 2 },
            { scope: "scratch", games: 1 }
        ]);
    });

    it("under scope all (the counted rule) only scratch can hide games", () => {
        expect(
            searchHint(drafts.slice(2), groups, matchup("TSM", "C9"), identity)
        ).toEqual([{ scope: "scratch", games: 1 }]);
    });

    it("returns nothing for non-matchup queries", () => {
        expect(searchHint(drafts, groups, championOnly("Jinx"), identity)).toEqual([]);
    });

    it("keeps the champion filter: hint counts describe the same population as the sentence", () => {
        const withJinx = [
            makeDraft("j1", fullPicks({ 10: "Jinx" }), { group_id: "g-scrim" }),
            makeDraft("plain", fullPicks(), { group_id: "g-scrim" })
        ];
        expect(
            searchHint(
                withJinx,
                groups,
                matchup("TSM", "C9", { scope: "official", championId: "Jinx" }),
                identity
            )
        ).toEqual([{ scope: "scrim", games: 1 }]);
    });
});

describe("placeholder team names never count", () => {
    it("getTeamOptions omits Team 1 / Team 2 placeholders in any casing or padding", () => {
        const groups = [
            makeGroup("g1", { blueTeamName: "Team 1", redTeamName: "Team 2" }),
            makeGroup("g2", { blueTeamName: " team 1 ", redTeamName: "DOG" }),
            makeGroup("g3", { blueTeamName: "MEOW", redTeamName: "TEAM 2" })
        ];
        expect(optionLabels(groups)).toEqual(["DOG", "MEOW"]);
    });

    it("teamSideInDraft is null for a placeholder metadata name", () => {
        const group = makeGroup("g1", { blueTeamName: "Team 1", redTeamName: "Team 2" });
        const game = makeDraft("d1", fullPicks(), { group_id: "g1" });
        expect(sideOf(game, group, nameKey("Team 1"))).toBeNull();
        expect(sideOf(game, group, nameKey("Team 2"))).toBeNull();
    });

    it("a team search for Team 1 counts no games", () => {
        const groups = [makeGroup("g1", { blueTeamName: "Team 1", redTeamName: "DOG" })];
        const drafts = [
            makeDraft("d1", fullPicks(), {
                group_id: "g1",
                completed: true,
                winner: "blue"
            })
        ];
        const results = search(
            drafts,
            groups,
            {
                championId: null,
                teamKey: nameKey("Team 1"),
                opponentKey: null,
                bucket: null,
                scope: "all"
            },
            identity
        );
        expect(results.matches).toEqual([]);
    });

    it("a linked Team entity literally named Team 1 still counts", () => {
        const group = makeGroup(
            "g1",
            { blueTeamName: "Team 1" },
            { Team1: makeTeam("t1", "Team 1") }
        );
        expect(buildTeamKeyIndex([group]).keysByGroup.get("g1")?.team1).toBe("id:t1");
        const game = makeDraft("d1", fullPicks(), { group_id: "g1" });
        expect(sideOf(game, group, "id:t1")).toBe("blue");
    });
});

describe("computeSearchResults — confirmed role filter", () => {
    const groups = [makeGroup("g1", { blueTeamName: "T1", redTeamName: "GenG" })];
    const drafts = [
        // Jinx picked bot (confirmed) by blue.
        makeDraft("bot", fullPicks({ 13: "Jinx" }), {
            group_id: "g1",
            lanes: { Jinx: "bot" },
            completed: true,
            winner: "blue"
        }),
        // Jinx picked mid (confirmed) by red.
        makeDraft("mid", fullPicks({ 17: "Jinx" }), {
            group_id: "g1",
            lanes: { Jinx: "mid" },
            completed: true,
            winner: "blue"
        }),
        // Jinx picked with no confirmed role.
        makeDraft("unset", fullPicks({ 14: "Jinx" }), { group_id: "g1" }),
        // Jinx banned: a ban never has a role.
        makeDraft("ban", fullPicks({ 1: "Jinx" }), { group_id: "g1" })
    ];

    it("keeps only picks with that confirmed role", () => {
        const results = search(
            drafts,
            groups,
            { ...championOnly("Jinx"), role: "bot" },
            identity
        );
        expect(results.matches.map((m) => m.draftId)).toEqual(["bot"]);
        expect(results.matches[0].slots.map((slot) => slot.index)).toEqual([13]);
    });

    it("any role (null or absent) keeps every pick and ban", () => {
        const ids = (role?: SearchQuery["role"]) =>
            search(drafts, groups, { ...championOnly("Jinx"), role }, identity)
                .matches.map((m) => m.draftId)
                .sort();
        expect(ids(null)).toEqual(["ban", "bot", "mid", "unset"]);
        expect(ids()).toEqual(["ban", "bot", "mid", "unset"]);
    });

    it("counts buckets over the role-filtered slots only", () => {
        const results = search(
            drafts,
            groups,
            {
                championId: "Jinx",
                teamKey: nameKey("T1"),
                opponentKey: null,
                bucket: null,
                scope: "all",
                role: "mid"
            },
            identity
        );
        expect(results.matches.map((m) => m.draftId)).toEqual(["mid"]);
        expect(results.buckets?.pickedAgainst.games).toBe(1);
        expect(results.buckets?.pickedBy.games).toBe(0);
        expect(results.buckets?.bannedAgainst.games).toBe(0);
    });
});
