import { describe, expect, it } from "vitest";
import type { CanvasDraft, CanvasGroup } from "./schemas";
import type { DraftMatch } from "./canvasSearch";
import { buildSearchRowModel } from "./searchRowModel";

const makeDraft = (id: string, picks: string[]): CanvasDraft => ({
    draft_id: id,
    positionX: 0,
    positionY: 0,
    group_id: null,
    Draft: { id, name: `label-${id}`, type: "canvas", picks }
});

const fullPicks = (): string[] => Array.from({ length: 20 }, (_, i) => `Filler${i}`);

const match = (draftId: string, overrides: Partial<DraftMatch> = {}): DraftMatch => ({
    draftId,
    groupId: null,
    teamSide: "blue",
    slots: [
        { index: 2, phase: "ban", side: "blue", bucket: "bannedBy" },
        { index: 11, phase: "pick", side: "blue", bucket: "pickedBy" }
    ],
    inProgress: false,
    outcome: "win",
    ...overrides
});

describe("buildSearchRowModel", () => {
    it("maps matched slots to index -> phase and carries teamSide", () => {
        const row = buildSearchRowModel(
            makeDraft("d1", fullPicks()),
            undefined,
            match("d1")
        );
        expect(row.matchedSlots).toEqual({ 2: "ban", 11: "pick" });
        expect(row.teamSide).toBe("blue");
        expect(row.label).toBe("label-d1");
    });

    it("resolves display names side-aware via blueSideTeam (two-tier model, R3 edge)", () => {
        const cd: CanvasDraft = {
            ...makeDraft("d2", fullPicks()),
            team1Name: "TSM",
            team2Name: "C9"
        };
        cd.Draft.blueSideTeam = 2;
        const row = buildSearchRowModel(cd, undefined, match("d2"));
        expect(row.leftTeam).toBe("C9");
        expect(row.rightTeam).toBe("TSM");
    });

    it("a pinned row the query does not match shows the bare draft (R6)", () => {
        const row = buildSearchRowModel(makeDraft("d3", fullPicks()), undefined, null);
        expect(row.matchedSlots).toEqual({});
        expect(row.winner).toBeNull();
        expect(row.teamSide).toBeNull();
        expect(row.inProgress).toBe(false);
    });

    it("marks series games and their winner column; other drafts get neither", () => {
        const series = {
            id: "g1",
            type: "series",
            metadata: {}
        } as unknown as CanvasGroup;
        const custom = {
            id: "g2",
            type: "custom",
            metadata: {}
        } as unknown as CanvasGroup;
        const blueWon = makeDraft("d14", fullPicks());
        blueWon.Draft.winner = "blue";
        expect(buildSearchRowModel(blueWon, series, null)).toMatchObject({
            isSeriesGame: true,
            winner: "left"
        });
        const redWon = makeDraft("d15", fullPicks());
        redWon.Draft.winner = "red";
        expect(buildSearchRowModel(redWon, series, null).winner).toBe("right");
        expect(buildSearchRowModel(redWon, custom, null)).toMatchObject({
            isSeriesGame: false,
            winner: null
        });
        expect(buildSearchRowModel(redWon, undefined, null).winner).toBeNull();
        expect(
            buildSearchRowModel(makeDraft("d16", fullPicks()), series, null).winner
        ).toBeNull();
    });

    it("maps confirmed roles to pick slots, dropping stale and unset ones", () => {
        const picks = fullPicks();
        picks[10] = "Gnar";
        picks[16] = "Ahri";
        const cd = makeDraft("d17", picks);
        cd.Draft.lanes = { Gnar: "top", Ahri: "mid", Nobody: "bot" };
        expect(buildSearchRowModel(cd, undefined, null).lanes).toEqual({
            10: "top",
            16: "mid"
        });
        expect(
            buildSearchRowModel(makeDraft("d18", picks), undefined, null).lanes
        ).toEqual({});
    });

    it("carries firstPick through, defaulting to blue when the draft omits it", () => {
        expect(
            buildSearchRowModel(makeDraft("d10", fullPicks()), undefined, null).firstPick
        ).toBe("blue");
        const redFirst = makeDraft("d11", fullPicks());
        redFirst.Draft.firstPick = "red";
        expect(buildSearchRowModel(redFirst, undefined, null).firstPick).toBe("red");
    });

    it("copies the draft's own picks", () => {
        const picks = fullPicks();
        picks[10] = "Jinx";
        const row = buildSearchRowModel(makeDraft("d4", picks), undefined, null);
        expect(row.picks).toEqual(picks);
        expect(row.picks).not.toBe(picks);
    });

    it("date precedence without a played date: Draft.createdAt wins over the card's createdAt", () => {
        const cd: CanvasDraft = {
            ...makeDraft("d5", fullPicks()),
            createdAt: "2026-08-02T00:00:00Z"
        };
        cd.Draft.createdAt = "2026-08-01T00:00:00Z";
        expect(buildSearchRowModel(cd, undefined, null).date).toBe(
            "2026-08-01T00:00:00Z"
        );
        const cardOnly: CanvasDraft = {
            ...makeDraft("d6", fullPicks()),
            createdAt: "2026-08-02T00:00:00Z"
        };
        expect(buildSearchRowModel(cardOnly, undefined, null).date).toBe(
            "2026-08-02T00:00:00Z"
        );
        expect(
            buildSearchRowModel(makeDraft("d7", fullPicks()), undefined, null).date
        ).toBeNull();
    });

    it("a played date wins over every canvas date and is marked played", () => {
        const cd: CanvasDraft = {
            ...makeDraft("d12", fullPicks()),
            createdAt: "2026-08-02T00:00:00Z"
        };
        cd.Draft.createdAt = "2026-08-01T00:00:00Z";
        cd.Draft.playedAt = "2026-03-04T18:12:00.000Z";
        const row = buildSearchRowModel(cd, undefined, null);
        expect(row.date).toBe("2026-03-04T18:12:00.000Z");
        expect(row.dateKind).toBe("played");
        cd.Draft.playedAt = null;
        expect(buildSearchRowModel(cd, undefined, null)).toMatchObject({
            date: "2026-08-01T00:00:00Z",
            dateKind: "added"
        });
        expect(
            buildSearchRowModel(makeDraft("d13", fullPicks()), undefined, null).dateKind
        ).toBeNull();
    });

    it("bare pins respect the versus completed flag for inProgress", () => {
        const emptyPicks = Array.from({ length: 20 }, () => "");
        const done = makeDraft("d8", emptyPicks);
        done.Draft.completed = true;
        // completed overrides empty pick slots (isDraftInProgress semantics)
        expect(buildSearchRowModel(done, undefined, null).inProgress).toBe(false);
        const manual = makeDraft("d9", emptyPicks);
        expect(buildSearchRowModel(manual, undefined, null).inProgress).toBe(true);
    });
});
