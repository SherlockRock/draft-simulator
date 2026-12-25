-- Read-path indexes on the live `matches` table, built CONCURRENTLY so they
-- never block the collectors' writes. CONCURRENTLY can't run in a transaction
-- or a multi-statement query, so these live apart from init.sql: migrate()
-- (db.mjs, buildConcurrentIndexes) sends them one statement at a time under an
-- advisory lock. Every statement must be idempotent and end with ";".
--
-- To build them on the running DB ahead of a collector restart (they take a
-- while on millions of rows; the collector would otherwise build them at boot):
--   DATABASE_URL=... node migrate.mjs
-- Do not run this file inside BEGIN/COMMIT.

-- countMatchesByStatus (collector + dashboard): GROUP BY status per region.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_matches_region_status
  ON matches (region, status);
-- Dashboard "fetched in the last 24h / hour / 30 min" counts.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_matches_fetched_recent
  ON matches (region, updated_at) WHERE status = 'fetched';
-- Dashboard / status patch mix.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_matches_fetched_patch
  ON matches (region, patch_major, patch_minor) WHERE status = 'fetched';
