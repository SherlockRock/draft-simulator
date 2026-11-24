import { afterEach, describe, expect, it, vi } from "vitest";
import {
    EMPTY_ROLE_POOL_MAP,
    type EsclubSyncView,
    type TeamPool
} from "@draft-sim/shared-types";
import { track } from "./analytics";
import { resetAuthExpired } from "./apiClient";
import {
    addEsclubLeague,
    applyLeagueRefresh,
    createTeam,
    refreshEsclubLeague,
    refreshEsclubSeries,
    sendLeagueSeriesToCanvas
} from "./actions";
import { createNavigatorSession } from "./navigatorApi";

vi.mock("./analytics", () => ({ track: vi.fn() }));

afterEach(() => {
    resetAuthExpired();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

function respondWith(body: object, status = 200, headers?: Record<string, string>) {
    const fetch = vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify(body), { status, headers }))
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
}

const emptyPool: TeamPool = { display: EMPTY_ROLE_POOL_MAP, search: [] };

const sync: EsclubSyncView = {
    id: "sync-1",
    kind: "add",
    status: "running",
    tournamentId: "league-1",
    stageId: null,
    seriesId: null,
    startedAt: "2026-11-23T12:00:00.000Z",
    finishedAt: null,
    requestCount: 0,
    errorClass: null,
    summary: null
};

describe("feature events", () => {
    it("tracks team_created after the team is saved", async () => {
        respondWith({ id: "t1", owner_id: "u1", name: "Team", region: "na1" });
        await createTeam("Team");
        expect(track).toHaveBeenCalledExactlyOnceWith("team_created");
    });

    it("does not track team_created when the save fails", async () => {
        respondWith({ error: "bad" }, 400);
        await expect(createTeam("Team")).rejects.toThrow();
        expect(track).not.toHaveBeenCalled();
    });

    it.each([200, 202])(
        "tracks esclub_league_added with the region on %i",
        async (status) => {
            respondWith({ sync }, status);
            await addEsclubLeague({ url: "https://esclub.gg/x", region: "euw1" });
            expect(track).toHaveBeenCalledExactlyOnceWith("esclub_league_added", {
                region: "euw1"
            });
        }
    );

    it("tracks the league and series refreshes once accepted", async () => {
        respondWith({ sync }, 202);
        await refreshEsclubLeague("league-1");
        await refreshEsclubSeries("series-1");
        expect(vi.mocked(track).mock.calls).toEqual([
            ["esclub_league_refreshed", undefined],
            ["esclub_series_refreshed", undefined]
        ]);
    });

    it("does not track an esclub action that was rate limited", async () => {
        respondWith({ retryAfter: 60 }, 429, { "Retry-After": "120" });
        const result = await refreshEsclubLeague("league-1");
        expect(result.status).toBe(429);
        expect(track).not.toHaveBeenCalled();
    });

    it("tracks league_series_sent_to_canvas with the series count", async () => {
        respondWith({ created: [], existing: [], skipped: [] });
        await sendLeagueSeriesToCanvas({
            canvasId: "c1",
            leagueSeriesIds: ["s1", "s2", "s3"],
            positionX: 0,
            positionY: 0,
            rowStep: 100
        });
        expect(track).toHaveBeenCalledExactlyOnceWith("league_series_sent_to_canvas", {
            series_count: 3
        });
    });

    it("does not track a league send that failed", async () => {
        respondWith({ error: "nope" }, 500);
        await expect(
            sendLeagueSeriesToCanvas({
                canvasId: "c1",
                leagueSeriesIds: ["s1"],
                positionX: 0,
                positionY: 0,
                rowStep: 100
            })
        ).rejects.toThrow();
        expect(track).not.toHaveBeenCalled();
    });

    it("tracks league_refresh_applied after the apply succeeds", async () => {
        respondWith({ added: 1, updated: 0, series: { status: "done", complete: true } });
        await applyLeagueRefresh({ canvasId: "c1", groupId: "g1" });
        expect(track).toHaveBeenCalledExactlyOnceWith("league_refresh_applied");
    });

    it("does not track a league refresh apply that failed", async () => {
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));
        await expect(
            applyLeagueRefresh({ canvasId: "c1", groupId: "g1" })
        ).rejects.toThrow();
        expect(track).not.toHaveBeenCalled();
    });

    it("tracks navigator_session_created with mode and length", async () => {
        respondWith({ id: "n1" });
        await createNavigatorSession({
            our_side: "blue",
            blue_pool: emptyPool,
            red_pool: emptyPool,
            draft_mode: "fearless",
            series_length: 3,
            side_swap_mode: "auto"
        });
        expect(track).toHaveBeenCalledExactlyOnceWith("navigator_session_created", {
            draft_mode: "fearless",
            series_length: 3
        });
    });
});
