import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { createRequire } from "node:module";

/**
 * The canvas group load must not join both teams' rosters in one SELECT.
 *
 * Team1.TeamPlayers and Team2.TeamPlayers are sibling has-many includes. Joined
 * into the group query they multiply: every group came back as
 * roster1 x roster2 rows (100 at the 10-player cap), and Sequelize spent most
 * of GET /canvas/:id and every buildCanvasSnapshot deduplicating them. Each
 * roster is now its own `separate` query, ordered by ordinal.
 *
 * sequelize.query is stubbed: no connection opens. The stub answers the group
 * query with built rows so Sequelize goes on to issue the roster queries.
 */

const require = createRequire(import.meta.url);
const { Transaction } = require("sequelize");
const sequelize = require("../../config/database");
const setupAssociations = require("../../models/associations");
const { CanvasGroup } = require("../../models/Canvas");
const TeamPlayer = require("../../models/TeamPlayer");
const {
  GROUP_INCLUDE,
  TEAM_INCLUDE,
} = require("../../routes/canvasProjections");

beforeAll(() => setupAssociations());
afterEach(() => vi.restoreAllMocks());

const TEAM_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const team = (id) => ({ id, name: `Team ${id.slice(0, 1)}`, Tournament: null });

const group = (id, team1, team2) => ({
  id,
  canvas_id: "canvas-1",
  name: `Group ${id}`,
  type: "series",
  team1_id: team1 ? team1.id : null,
  team2_id: team2 ? team2.id : null,
  Team1: team1,
  Team2: team2,
  VersusDraft: null,
});

// A full 10-player roster per team: the shape that fanned out to 100 rows.
const roster = (teamId) =>
  Array.from({ length: 10 }, (_, ordinal) => ({
    id: `${teamId.slice(0, 8)}-0000-4000-8000-${String(ordinal).padStart(12, "0")}`,
    team_id: teamId,
    gameName: `P${ordinal}`,
    tagLine: "EUW",
    role: null,
    ordinal,
  }));

// Answers the group query with `groups` and each roster query with the
// players of the teams it asks for. Returns the recorded calls.
function stubQueries(groups) {
  const calls = [];
  vi.spyOn(sequelize, "query").mockImplementation(async (sql, options) => {
    calls.push({ sql, options });
    if (options.model === CanvasGroup) {
      const built = CanvasGroup.bulkBuild(groups, {
        isNewRecord: false,
        include: options.include,
        includeMap: options.includeMap,
        includeNames: options.includeNames,
      });
      // findOne asks for a single row.
      return options.plain ? built[0] : built;
    }
    if (options.model === TeamPlayer) {
      const players = [TEAM_A, TEAM_B]
        .filter((id) => sql.includes(id))
        .flatMap(roster);
      return TeamPlayer.bulkBuild(players, { isNewRecord: false });
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  return calls;
}

const rosterCalls = (calls) =>
  calls.filter((c) => c.options.model === TeamPlayer);

describe("canvas group rosters", () => {
  it("marks both TeamPlayers includes separate and ordered by ordinal", () => {
    for (const alias of ["Team1", "Team2"]) {
      const players = TEAM_INCLUDE.find((i) => i.as === alias).include.find(
        (i) => i.as === "TeamPlayers",
      );
      expect(players.separate).toBe(true);
      expect(players.order).toEqual([["ordinal", "ASC"]]);
    }
  });

  it("keeps rosters out of the group SELECT: one row per group, not roster1 x roster2", async () => {
    const calls = stubQueries([group("g1", team(TEAM_A), team(TEAM_B))]);
    const groups = await CanvasGroup.findAll({
      where: { canvas_id: "canvas-1" },
      include: GROUP_INCLUDE,
    });

    const main = calls.find((c) => c.options.model === CanvasGroup);
    expect(main.sql).not.toMatch(/TeamPlayers/);
    expect(main.sql).toMatch(/LEFT OUTER JOIN "Teams" AS "Team1" ON/);
    expect(main.sql).toMatch(/LEFT OUTER JOIN "Teams" AS "Team2" ON/);

    // One roster query per team side, each ordered by ordinal.
    const rosters = rosterCalls(calls);
    expect(rosters).toHaveLength(2);
    for (const { sql } of rosters) {
      expect(sql).toMatch(/FROM "TeamPlayers"/);
      expect(sql).toMatch(/ORDER BY "TeamPlayer"\."ordinal" ASC/);
    }
    expect(calls).toHaveLength(3);

    // The payload still carries both full rosters, on the right team.
    const json = groups[0].toJSON();
    expect(json.Team1.TeamPlayers.map((p) => p.team_id)).toEqual(
      Array(10).fill(TEAM_A),
    );
    expect(json.Team2.TeamPlayers.map((p) => p.team_id)).toEqual(
      Array(10).fill(TEAM_B),
    );
    expect(json.Team1.TeamPlayers.map((p) => p.ordinal)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
  });

  it("carries the caller's transaction into the roster queries", async () => {
    // A real Transaction object (never started: no connection opens), so
    // Sequelize passes it through by reference as it would in a route.
    const transaction = new Transaction(sequelize);
    const calls = stubQueries([group("g1", team(TEAM_A), team(TEAM_B))]);
    await CanvasGroup.findOne({
      where: { id: "g1" },
      include: GROUP_INCLUDE,
      transaction,
    });
    const rosters = rosterCalls(calls);
    expect(rosters).toHaveLength(2);
    for (const { options } of rosters) {
      expect(options.transaction).toBe(transaction);
    }
  });

  it("handles groups with one team or none", async () => {
    const calls = stubQueries([
      group("g1", null, null),
      group("g2", team(TEAM_A), null),
      group("g3", null, team(TEAM_B)),
    ]);
    const groups = await CanvasGroup.findAll({
      where: { canvas_id: "canvas-1" },
      include: GROUP_INCLUDE,
    });
    const json = groups.map((g) => g.toJSON());
    expect(json[0].Team1).toBeNull();
    expect(json[0].Team2).toBeNull();
    expect(json[1].Team1.TeamPlayers).toHaveLength(10);
    expect(json[1].Team2).toBeNull();
    expect(json[2].Team1).toBeNull();
    expect(json[2].Team2.TeamPlayers).toHaveLength(10);
    // Never more than one roster query per side.
    expect(rosterCalls(calls).length).toBeLessThanOrEqual(2);
  });

  it("issues no roster query when no group has a team", async () => {
    const calls = stubQueries([group("g1", null, null)]);
    const groups = await CanvasGroup.findAll({
      where: { canvas_id: "canvas-1" },
      include: GROUP_INCLUDE,
    });
    expect(groups[0].toJSON().Team1).toBeNull();
    expect(rosterCalls(calls)).toHaveLength(0);
  });
});
