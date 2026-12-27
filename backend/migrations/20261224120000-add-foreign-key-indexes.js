"use strict";

// Secondary indexes for the foreign-key and filter columns that routes,
// services and socket handlers look rows up by. Before this, those tables had
// only their primary key, so every "rows of this canvas / user / series"
// lookup was a sequential scan; the activity feed's per-series first-game
// subquery scanned all of Drafts once per series shown.
//
// Each index was kept only because it gives a measured read win on a real
// query path; the measurements are in the PR that added this file. Nullable
// FK columns that are mostly NULL get a partial index (WHERE col IS NOT NULL):
// it still serves `col = ?` lookups and the FK cascade / SET NULL checks
// (equality implies NOT NULL), while inserts of rows with a NULL value skip
// the index entirely (e.g. canvas drafts that aren't a versus game).
//
// Deliberately not indexed: Drafts.last_edited_by and CanvasDrafts.added_by
// (only a user deletion's ON DELETE SET NULL reads them, and those are the
// hottest write tables); the unused CanvasShares / DraftShares tables; and the
// small admin tables (Tournaments.created_by, LeagueStages.added_by,
// UserTournaments.tournament_id, EsclubSyncs.stage_id).
//
// Models do not declare these: the repo keeps only unique indexes on model
// definitions and never calls sequelize.sync(), so migrations own the schema.
//
// Deploys. Migrations run as Railway's pre-deploy command, which the deploy
// waits on (the old version keeps serving meanwhile), with a pre-deploy
// timeout in the service settings as the guard against a hang:
// CREATE INDEX CONCURRENTLY waits for every transaction already open in the
// database, so one idle-in-transaction session could stall it. If the timeout
// fires the deploy fails, this migration is not recorded, and the next deploy
// runs it again.
//
// Rerunning is safe. A CONCURRENTLY build that fails or is cancelled leaves an
// INVALID index behind under its name, which IF NOT EXISTS would then skip
// forever (and writes would keep maintaining it), so up first drops any of
// these that are INVALID. Builds that finished are valid and are skipped.
//
// CONCURRENTLY never blocks reads or writes, and it cannot run inside a
// transaction block, so this migration uses none (sequelize-cli does not wrap
// migrations in one).

const INDEXES = [
  { name: "drafts_versus_draft_id_series_index_idx", table: "Drafts", columns: ["versus_draft_id", "seriesIndex"], where: "versus_draft_id IS NOT NULL" },
  { name: "drafts_owner_id_idx", table: "Drafts", columns: ["owner_id"] },
  // The unique (draft_id, canvas_id) index leads with draft_id, so it cannot
  // serve WHERE canvas_id = ?.
  { name: "canvas_drafts_canvas_id_idx", table: "CanvasDrafts", columns: ["canvas_id"] },
  { name: "canvas_drafts_group_id_idx", table: "CanvasDrafts", columns: ["group_id"], where: "group_id IS NOT NULL" },
  { name: "canvas_groups_canvas_id_idx", table: "CanvasGroups", columns: ["canvas_id"] },
  { name: "canvas_groups_parent_group_id_idx", table: "CanvasGroups", columns: ["parent_group_id"], where: "parent_group_id IS NOT NULL" },
  { name: "canvas_groups_versus_draft_id_idx", table: "CanvasGroups", columns: ["versus_draft_id"], where: "versus_draft_id IS NOT NULL" },
  { name: "canvas_groups_team1_id_idx", table: "CanvasGroups", columns: ["team1_id"], where: "team1_id IS NOT NULL" },
  { name: "canvas_groups_team2_id_idx", table: "CanvasGroups", columns: ["team2_id"], where: "team2_id IS NOT NULL" },
  { name: "canvas_connections_canvas_id_idx", table: "CanvasConnections", columns: ["canvas_id"] },
  // The primary key is (user_id, canvas_id). user_id second keeps the
  // activity feed's per-canvas membership probe index-only.
  { name: "user_canvases_canvas_id_user_id_idx", table: "UserCanvases", columns: ["canvas_id", "user_id"] },
  { name: "versus_drafts_owner_id_idx", table: "VersusDrafts", columns: ["owner_id"] },
  { name: "versus_participants_versus_draft_id_idx", table: "VersusParticipants", columns: ["versus_draft_id"] },
  { name: "versus_participants_user_id_idx", table: "VersusParticipants", columns: ["user_id"] },
  { name: "navigator_sessions_user_id_idx", table: "NavigatorSessions", columns: ["user_id"] },
  { name: "navigator_drafts_session_id_game_number_idx", table: "NavigatorDrafts", columns: ["session_id", "game_number"] },
  { name: "navigator_drafts_draft_id_idx", table: "NavigatorDrafts", columns: ["draft_id"], where: "draft_id IS NOT NULL" },
  { name: "navigator_events_draft_id_created_at_idx", table: "NavigatorEvents", columns: ["navigator_draft_id", "createdAt"] },
  { name: "navigator_snapshots_draft_id_created_at_idx", table: "NavigatorSnapshots", columns: ["navigator_draft_id", "createdAt"] },
  { name: "navigator_snapshots_after_event_id_idx", table: "NavigatorSnapshots", columns: ["after_event_id"], where: "after_event_id IS NOT NULL" },
];

const quote = (identifier) => `"${identifier}"`;

function createIndexSql({ name, table, columns, where }) {
  const predicate = where ? ` WHERE ${where}` : "";
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quote(name)} ON ${quote(table)} (${columns.map(quote).join(", ")})${predicate}`;
}

function dropIndexSql(name) {
  return `DROP INDEX CONCURRENTLY IF EXISTS ${quote(name)}`;
}

// Leftovers of an earlier failed or cancelled build of these indexes.
const INVALID_INDEXES_SQL = `
  SELECT c.relname AS name
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = current_schema() AND c.relname IN (:names) AND NOT i.indisvalid`;

module.exports = {
  async up(queryInterface) {
    const { sequelize } = queryInterface;
    const [invalid] = await sequelize.query(INVALID_INDEXES_SQL, {
      replacements: { names: INDEXES.map((index) => index.name) },
    });
    for (const { name } of invalid) {
      await sequelize.query(dropIndexSql(name));
    }
    for (const index of INDEXES) {
      await sequelize.query(createIndexSql(index));
    }
  },

  async down(queryInterface) {
    for (const index of [...INDEXES].reverse()) {
      await queryInterface.sequelize.query(dropIndexSql(index.name));
    }
  },

  // For tests; sequelize-cli only calls up and down.
  INDEXES,
  createIndexSql,
};
