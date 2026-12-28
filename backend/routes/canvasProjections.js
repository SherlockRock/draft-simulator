"use strict";

const {
  Canvas,
  CanvasDraft,
  CanvasGroup,
  CanvasConnection,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../models/Canvas");
const Draft = require("../models/Draft.js");
const Team = require("../models/Team.js");
const TeamPlayer = require("../models/TeamPlayer.js");
const Tournament = require("../models/Tournament.js");
const Pool = require("../models/Pool.js");
const VersusDraft = require("../models/VersusDraft.js");
const LeagueSeries = require("../models/LeagueSeries.js");
const LeagueStage = require("../models/LeagueStage.js");
const LeagueGame = require("../models/LeagueGame.js");
const { esclubSerieUrl } = require("../utils/esclubLinks");

// Single source of truth for the canvas payload shape. Fourteen call sites
// used to re-declare these by hand and two drifted, dropping blueSideTeam so
// every client's series team names reverted to base orientation on any
// non-rename draft edit. Add a field here, not at a call site.
const CANVAS_DRAFT_ATTRIBUTES = [
  // The Card's stable wire identity. Clients reconcile canvasDrafts keyed on
  // this; without it the store reconciles positionally, and since this payload
  // has no ORDER BY (Postgres gives no order guarantee on an unordered SELECT,
  // and any drag's UPDATE can relocate a heap row) the wrong Card gets bound to
  // retained DOM — hover, inline edit and open pickers follow array position
  // instead of Draft identity.
  "draft_id",
  "positionX",
  "positionY",
  "is_locked",
  "group_id",
  "source_type",
  "team1Name",
  "team2Name",
  // "Changed since your last visit": who put the card here, and when.
  "added_by",
  "createdAt",
];

const DRAFT_ATTRIBUTES = [
  "picksVersion",
  "name",
  "id",
  "picks",
  "lanes",
  "type",
  "versus_draft_id",
  "seriesIndex",
  "completed",
  "winner",
  "blueSideTeam",
  "firstPick",
  // "Changed since your last visit": the last content edit and its author.
  "last_edited_at",
  "last_edited_by",
];

// Eager-load the linked Team entities (with rosters) so serialized groups
// carry the entity name for search resolution and the roster for "Scout this
// team". Moved here from canvas.js: a Group's Team rows are part of the
// payload shape, and the hand-built broadcasts that omitted it stripped
// Team1/Team2 from every client store, which made the Scout button disappear
// until reload.
//
// Each team also carries its Tournament (id, name, source only), so search
// and picker labels can read `name · tournament`. Imported tournaments are
// public; a pickup team has none (LEFT join, so it still loads).
const teamTournamentInclude = () => ({
  model: Tournament,
  attributes: ["id", "name", "source"],
});

//
// Each roster is its own query (`separate`), not a join. Team1.TeamPlayers and
// Team2.TeamPlayers are sibling has-many includes: joined into the group
// SELECT they multiply, roster1 x roster2 rows per group (100 at the 10-player
// cap), and deduplicating them dominated GET /canvas/:id and every
// buildCanvasSnapshot. Separate queries inherit the caller's transaction.
// Ordered by ordinal so the roster order is deterministic (the join returned
// whatever order Postgres produced); this matches routes/teams.js.
const teamPlayersInclude = () => ({
  model: TeamPlayer,
  as: "TeamPlayers",
  separate: true,
  order: [["ordinal", "ASC"]],
});

const TEAM_INCLUDE = [
  {
    model: Team,
    as: "Team1",
    include: [teamPlayersInclude(), teamTournamentInclude()],
  },
  {
    model: Team,
    as: "Team2",
    include: [teamPlayersInclude(), teamTournamentInclude()],
  },
];

// Everything a serialized group carries: the linked teams plus, for a series
// sent from the league mirror (S3 D8), the provenance needed for its header
// line and refresh button. LEFT joins only (a custom group has no
// VersusDraft, a manual series no LeagueSeries) and public columns only: no
// games, no participants, no roster ids. The raw rows never leave the server;
// `projectGroup` turns them into `LeagueImport`.
const GROUP_INCLUDE = [
  ...TEAM_INCLUDE,
  {
    model: VersusDraft,
    attributes: ["id", "league_series_id"],
    required: false,
    include: [
      {
        model: LeagueSeries,
        as: "LeagueSeries",
        attributes: [
          "id",
          "external_id",
          "tournament_id",
          "starts_at",
          "status",
          "complete",
        ],
        required: false,
        include: [
          {
            model: LeagueStage,
            as: "Stage",
            attributes: ["name"],
            required: false,
          },
        ],
      },
    ],
  },
];

/**
 * The `LeagueImport` view of a group's VersusDraft (as loaded by
 * GROUP_INCLUDE), or null when the group is not an imported series: no
 * VersusDraft, no `league_series_id` (manual, or purged), or no series row.
 * @param {object|null|undefined} versusDraft  plain VersusDraft JSON
 * @returns {{leagueSeriesId: string, tournamentId: string, stageName: string|null,
 *   startsAt: string|null, status: string, complete: boolean, esclubUrl: string}|null}
 */
function leagueImportView(versusDraft) {
  const series = versusDraft?.LeagueSeries;
  if (!versusDraft?.league_series_id || !series) return null;
  return {
    leagueSeriesId: series.id,
    tournamentId: series.tournament_id,
    stageName: series.Stage?.name ?? null,
    startsAt: series.starts_at ? new Date(series.starts_at).toISOString() : null,
    status: series.status,
    complete: Boolean(series.complete),
    esclubUrl: esclubSerieUrl(series.external_id),
  };
}

/**
 * A group as the client sees it: plain JSON with the raw `VersusDraft`
 * include removed and `LeagueImport` added (null unless imported). Every
 * path that hands out a group loaded with GROUP_INCLUDE goes through here.
 * @param {object} group  a CanvasGroup instance or its toJSON()
 * @returns {object}
 */
function projectGroup(group) {
  const json = typeof group.toJSON === "function" ? group.toJSON() : group;
  const { VersusDraft: versusDraft, ...rest } = json;
  return { ...rest, LeagueImport: leagueImportView(versusDraft) };
}

/**
 * THE canvas payload. Every `canvasUpdate` broadcast and the REST snapshot
 * come from here — there is no second way to build one.
 *
 * Thirteen call sites used to hand-build this. Two of them had already
 * drifted (dropping `TEAM_INCLUDE`), and a third omission class is worse: a
 * missing `annotations` key is not a partial update, it is an ERASURE,
 * because the client reconciles the array it is handed. Add a field here,
 * not at a call site.
 */
// The game's VersusDraft (and, for an esclub import, its LeagueSeries), loaded
// only to work out `playedAt`; stripped again in `withPlayedAt`.
const DRAFT_PLAYED_INCLUDE = {
  model: VersusDraft,
  attributes: ["origin", "league_series_id"],
  required: false,
  include: [
    {
      model: LeagueSeries,
      as: "LeagueSeries",
      attributes: ["starts_at"],
      required: false,
    },
  ],
};

function isoOrNull(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * When a game was actually played, for the search rows (Rourke, 2026-12-14):
 * an esclub import's match start (falling back to the series start), or the
 * moment a live versus game's last pick locked. Null for everything else
 * (manual series, plain drafts): the client shows the canvas date there.
 * @param {{ completedAt?: Date|string|null, seriesIndex?: number|null }} draft
 * @param {{ origin?: string, league_series_id?: string|null,
 *   LeagueSeries?: { starts_at?: Date|string|null }|null }|null} versusDraft
 * @param {Map<string, Date|string|null>} playedAtByGame  "seriesId:number" → played_at
 * @returns {string|null}
 */
function playedAtFor(draft, versusDraft, playedAtByGame) {
  if (!versusDraft) return null;
  if (versusDraft.league_series_id) {
    const key = `${versusDraft.league_series_id}:${draft.seriesIndex}`;
    return (
      isoOrNull(playedAtByGame.get(key)) ??
      isoOrNull(versusDraft.LeagueSeries?.starts_at)
    );
  }
  if (versusDraft.origin === "live") return isoOrNull(draft.completedAt);
  return null;
}

// raw+nest leaves an all-null object for a missing LEFT JOIN row.
function presentVersusDraft(versusDraft) {
  return versusDraft && (versusDraft.origin || versusDraft.league_series_id)
    ? versusDraft
    : null;
}

async function playedAtIndex(rows) {
  const seriesIds = [
    ...new Set(
      rows
        .map((row) => presentVersusDraft(row.Draft?.VersusDraft)?.league_series_id)
        .filter(Boolean),
    ),
  ];
  const index = new Map();
  if (seriesIds.length === 0) return index;
  const games = await LeagueGame.findAll({
    where: { series_id: seriesIds },
    attributes: ["series_id", "number", "played_at"],
    raw: true,
  });
  for (const game of games) {
    index.set(`${game.series_id}:${game.number}`, game.played_at);
  }
  return index;
}

/**
 * The Draft include for every CanvasDraft list sent to the client (raw +
 * nest). Pair it with `withPlayedAt`, which turns its extra fields into
 * `Draft.playedAt` and removes them.
 */
const CANVAS_DRAFT_DRAFT_INCLUDE = {
  model: Draft,
  attributes: [...DRAFT_ATTRIBUTES, "completedAt"],
  include: [DRAFT_PLAYED_INCLUDE],
};

/** Adds `Draft.playedAt` and drops the helper fields it was computed from. */
async function withPlayedAt(rows) {
  const index = await playedAtIndex(rows);
  return rows.map((row) => {
    if (!row.Draft) return row;
    const { VersusDraft: versusDraft, completedAt, ...draft } = row.Draft;
    return {
      ...row,
      Draft: {
        ...draft,
        playedAt: playedAtFor(
          { completedAt, seriesIndex: draft.seriesIndex },
          presentVersusDraft(versusDraft),
          index,
        ),
      },
    };
  });
}

/**
 * The whole canvas as one `canvasUpdate` broadcast, labelled `version`.
 *
 * The caller bumps that version INSIDE its write transaction, as the last
 * statement before commit (services/canvasVersion), and reads this after the
 * commit. Then there is never a committed change without a version advance,
 * and the content is at least as new as the version: every earlier version's
 * writer committed before this one could take the Canvas row lock. It may
 * also show a later writer's change, which is harmless: payloads carry
 * absolute values and that writer's own version re-applies them.
 *
 * This used to bump on its own, after the caller had committed: a failure in
 * between left a committed change no version described, so a client's poll
 * never noticed it.
 */
async function buildCanvasSnapshot(canvasId, version) {
  if (!Number.isInteger(version)) {
    throw new TypeError(
      "buildCanvasSnapshot needs the version bumped in the write transaction",
    );
  }
  const [canvas, drafts, connections, groups, annotations, poolPlacements] =
    await Promise.all([
      Canvas.findByPk(canvasId),
      CanvasDraft.findAll({
        where: { canvas_id: canvasId },
        attributes: CANVAS_DRAFT_ATTRIBUTES,
        include: [CANVAS_DRAFT_DRAFT_INCLUDE],
        raw: true,
        nest: true,
      }),
      CanvasConnection.findAll({ where: { canvas_id: canvasId }, raw: true }),
      CanvasGroup.findAll({
        where: { canvas_id: canvasId },
        include: GROUP_INCLUDE,
      }),
      CanvasAnnotation.findAll({ where: { canvas_id: canvasId } }),
      CanvasPoolPlacement.findAll({
        where: { canvas_id: canvasId },
        include: [{ model: Pool }],
      }),
    ]);

  return {
    version,
    canvas: canvas ? { ...canvas.toJSON(), version } : null,
    drafts: await withPlayedAt(drafts),
    connections,
    groups: groups.map(projectGroup),
    annotations: annotations.map((annotation) => annotation.toJSON()),
    pools: poolPlacements.map((p) => p.toJSON()),
  };
}

/**
 * buildCanvasSnapshot for a write that has ALREADY committed (and bumped).
 * A failure here must not turn into an error response: the change is durable
 * and versioned, so a client's version poll (or its next event) refetches it,
 * while an error would invite a retry that repeats the write. Logs and
 * resolves to null; the caller then skips the broadcast.
 */
async function buildCommittedCanvasSnapshot(canvasId, version) {
  if (version === null || version === undefined) return null;
  try {
    return await module.exports.buildCanvasSnapshot(canvasId, version);
  } catch (error) {
    console.error(
      "Canvas snapshot after commit failed; clients recover by version poll:",
      (error && error.constructor && error.constructor.name) || typeof error,
    );
    return null;
  }
}

module.exports = {
  buildCommittedCanvasSnapshot,
  CANVAS_DRAFT_ATTRIBUTES,
  DRAFT_ATTRIBUTES,
  TEAM_INCLUDE,
  GROUP_INCLUDE,
  projectGroup,
  CANVAS_DRAFT_DRAFT_INCLUDE,
  playedAtFor,
  withPlayedAt,
  buildCanvasSnapshot,
};
