// Secondary indexes for the foreign-key and filter columns that routes,
// services and socket handlers look rows up by, plus the code that builds them
// without ever blocking a deploy. Used by migration
// 20261224120000-add-foreign-key-indexes and by the background retry at boot
// (index.js). Lives in utils/ (not migrations/) because sequelize-cli loads
// every .js file in migrations/ as a migration.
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

// pg_try_advisory_lock key, so two app replicas booting at once (or a boot
// retry racing a migration) never build the same index twice.
const ADVISORY_LOCK_KEY = 726100417;

// Postgres error codes that mean "gave up waiting", not "broken".
const LOCK_NOT_AVAILABLE = "55P03"; // lock_timeout
const QUERY_CANCELED = "57014"; // statement_timeout

const quote = (identifier) => `"${identifier}"`;

function createIndexSql({ name, table, columns, where }) {
  const predicate = where ? ` WHERE ${where}` : "";
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quote(name)} ON ${quote(table)} (${columns.map(quote).join(", ")})${predicate}`;
}

function dropIndexSql(name) {
  return `DROP INDEX CONCURRENTLY IF EXISTS ${quote(name)}`;
}

const isGiveUp = (error) =>
  error.code === LOCK_NOT_AVAILABLE || error.code === QUERY_CANCELED;

/**
 * Builds the missing indexes on `client`, a dedicated pg connection that is
 * not inside a transaction (CONCURRENTLY refuses to run in one).
 *
 * Never waits long: every statement runs under lock_timeout, so an open
 * transaction elsewhere (which CREATE INDEX CONCURRENTLY must wait out) makes
 * it give up instead of hanging, and statement_timeout is the remaining
 * budget. On the first give-up it drops that index's INVALID leftover (best
 * effort) and skips the rest: whatever blocked it is likely still there. The
 * boot retry builds the skipped ones later. Any other error is thrown.
 *
 * @param {{ query: (sql: string, values?: Array<string | number | string[]>) => Promise<{ rows: object[] }> }} client
 * @param {{ lockTimeoutMs: number, budgetMs: number, now?: () => number }} options
 * @returns {Promise<{ built: string[], present: string[], skipped: string[], reason: string | null }>}
 */
async function buildIndexesConcurrently(client, { lockTimeoutMs, budgetMs, now = Date.now }) {
  const result = { built: [], present: [], skipped: [], reason: null };
  const { rows: lockRows } = await client.query(
    "SELECT pg_try_advisory_lock($1) AS locked",
    [ADVISORY_LOCK_KEY],
  );
  if (!lockRows[0].locked) {
    result.skipped = INDEXES.map((index) => index.name);
    result.reason = "another session is building these indexes";
    return result;
  }
  const deadline = now() + budgetMs;
  try {
    await client.query(`SET lock_timeout = ${Math.round(lockTimeoutMs)}`);
    const { rows: existing } = await client.query(
      `SELECT c.relname AS name, i.indisvalid AS valid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relname = ANY($1)`,
      [INDEXES.map((index) => index.name)],
    );
    const validity = new Map(existing.map((row) => [row.name, row.valid]));

    for (const [position, index] of INDEXES.entries()) {
      if (validity.get(index.name) === true) {
        result.present.push(index.name);
        continue;
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        result.skipped = INDEXES.slice(position).map((rest) => rest.name);
        result.reason = "time budget used up";
        break;
      }
      await client.query(`SET statement_timeout = ${Math.round(remaining)}`);
      try {
        // A failed CONCURRENTLY build leaves an INVALID index under this
        // name; IF NOT EXISTS would skip it forever, so rebuild it.
        if (validity.get(index.name) === false) {
          await client.query(dropIndexSql(index.name));
        }
        await client.query(createIndexSql(index));
        result.built.push(index.name);
      } catch (error) {
        if (!isGiveUp(error)) throw error;
        result.skipped = INDEXES.slice(position).map((rest) => rest.name);
        result.reason = `${index.name}: ${error.message}`;
        await client.query(dropIndexSql(index.name)).catch(() => {});
        break;
      }
    }
  } finally {
    await client.query("RESET statement_timeout");
    await client.query("RESET lock_timeout");
    await client.query("SELECT pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
  }
  return result;
}

/** Runs fn on one pooled connection, outside any transaction, then releases it. */
async function withDedicatedConnection(sequelize, fn) {
  const connection = await sequelize.connectionManager.getConnection({ type: "write" });
  try {
    return await fn(connection);
  } finally {
    await sequelize.connectionManager.releaseConnection(connection);
  }
}

/** True when every index exists and is valid: one catalog query. */
async function allIndexesValid(sequelize) {
  const [rows] = await sequelize.query(
    `SELECT count(*)::int AS valid
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname IN (:names) AND i.indisvalid`,
    { replacements: { names: INDEXES.map((index) => index.name) } },
  );
  return rows[0].valid === INDEXES.length;
}

/**
 * Boot-time retry for indexes a deploy-time migration skipped. Runs after the
 * server is listening and never throws: a failure only means it tries again
 * on the next boot. Skipped entirely (one catalog query) once all exist, and
 * until the migration has created the tables it indexes.
 */
async function ensureIndexesInBackground(sequelize, { lockTimeoutMs = 3000, budgetMs = 30 * 60 * 1000 } = {}) {
  try {
    const [[{ migrated }]] = await sequelize.query(
      `SELECT EXISTS (SELECT 1 FROM "SequelizeMeta" WHERE name = '20261224120000-add-foreign-key-indexes.js') AS migrated`,
    );
    if (!migrated || (await allIndexesValid(sequelize))) return null;
    const result = await withDedicatedConnection(sequelize, (client) =>
      buildIndexesConcurrently(client, { lockTimeoutMs, budgetMs }),
    );
    console.log(
      `[foreign-key indexes] built ${result.built.length}, already present ${result.present.length}, skipped ${result.skipped.length}${result.reason ? ` (${result.reason})` : ""}`,
    );
    return result;
  } catch (error) {
    console.error("[foreign-key indexes] background build failed:", error.message);
    return null;
  }
}

module.exports = {
  INDEXES,
  ADVISORY_LOCK_KEY,
  createIndexSql,
  dropIndexSql,
  buildIndexesConcurrently,
  withDedicatedConnection,
  ensureIndexesInBackground,
};
