import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { playedAtFor, withPlayedAt } = require("../../routes/canvasProjections");
const LeagueGame = require("../../models/LeagueGame");

const SERIES = "series-1";
const esclub = (startsAt = "2026-03-04T18:00:00.000Z") => ({
  origin: "manual",
  league_series_id: SERIES,
  LeagueSeries: { starts_at: startsAt },
});

describe("playedAtFor", () => {
  const played = new Map([[`${SERIES}:0`, new Date("2026-03-04T18:12:00Z")]]);

  it("uses the league game's played_at for an esclub import", () => {
    expect(playedAtFor({ seriesIndex: 0, completedAt: new Date() }, esclub(), played)).toBe(
      "2026-03-04T18:12:00.000Z",
    );
  });

  it("falls back to the series start when the game has no played_at", () => {
    expect(playedAtFor({ seriesIndex: 1, completedAt: new Date() }, esclub(), played)).toBe(
      "2026-03-04T18:00:00.000Z",
    );
    expect(
      playedAtFor({ seriesIndex: 1 }, esclub(null), new Map([[`${SERIES}:1`, null]])),
    ).toBeNull();
  });

  it("ignores completedAt on an esclub import (it may be the import time)", () => {
    expect(
      playedAtFor({ seriesIndex: 3, completedAt: "2026-12-14T10:00:00Z" }, esclub(null), played),
    ).toBeNull();
  });

  it("uses completedAt for a live versus game", () => {
    const live = { origin: "live", league_series_id: null };
    expect(playedAtFor({ completedAt: "2026-12-13T06:50:08.598Z" }, live, played)).toBe(
      "2026-12-13T06:50:08.598Z",
    );
    expect(playedAtFor({ completedAt: null }, live, played)).toBeNull();
  });

  it("is null for manual series and plain drafts", () => {
    const manual = { origin: "manual", league_series_id: null };
    expect(playedAtFor({ completedAt: new Date() }, manual, played)).toBeNull();
    expect(playedAtFor({ completedAt: new Date() }, null, played)).toBeNull();
  });
});

describe("withPlayedAt", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("adds playedAt, strips the helper fields, and loads games once", async () => {
    const findAll = vi
      .spyOn(LeagueGame, "findAll")
      .mockResolvedValue([
        { series_id: SERIES, number: 0, played_at: new Date("2026-03-04T18:12:00Z") },
      ]);
    const rows = [
      {
        draft_id: "a",
        Draft: { id: "a", seriesIndex: 0, completedAt: new Date(), VersusDraft: esclub() },
      },
      {
        draft_id: "b",
        // A missing LEFT JOIN row comes back as an all-null object under raw+nest.
        Draft: {
          id: "b",
          seriesIndex: null,
          completedAt: null,
          VersusDraft: { origin: null, league_series_id: null, LeagueSeries: { starts_at: null } },
        },
      },
    ];
    const out = await withPlayedAt(rows);
    expect(findAll).toHaveBeenCalledTimes(1);
    expect(findAll.mock.calls[0][0].where).toEqual({ series_id: [SERIES] });
    expect(out[0].Draft).toEqual({ id: "a", seriesIndex: 0, playedAt: "2026-03-04T18:12:00.000Z" });
    expect(out[1].Draft).toEqual({ id: "b", seriesIndex: null, playedAt: null });
  });

  it("skips the game query when no draft is an esclub import", async () => {
    const findAll = vi.spyOn(LeagueGame, "findAll");
    const out = await withPlayedAt([{ Draft: { id: "c", completedAt: null, VersusDraft: null } }]);
    expect(findAll).not.toHaveBeenCalled();
    expect(out[0].Draft.playedAt).toBeNull();
  });
});
