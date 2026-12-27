import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const migration = require("../../migrations/20261224120000-add-foreign-key-indexes");
const { createRecordingQueryInterface, rawSql } = require("./recordingQueryInterface");

const { INDEXES, createIndexSql } = migration;

// Answers the migration's catalog query with the given INVALID index names;
// every other statement resolves with nothing.
const withInvalid = (names) =>
  createRecordingQueryInterface({
    onQuery: (sql) => (String(sql).includes("pg_index") ? [names.map((name) => ({ name })), null] : undefined),
  });

const ddl = (calls) => rawSql(calls).filter((sql) => sql.startsWith("CREATE") || sql.startsWith("DROP"));

describe("foreign-key index list", () => {
  it("has unique names and builds each one concurrently and idempotently", () => {
    const names = INDEXES.map((index) => index.name);
    expect(new Set(names).size).toBe(names.length);
    for (const index of INDEXES) {
      expect(createIndexSql(index)).toMatch(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS "/);
    }
  });

  it("indexes the lookup columns of the hot routes, partial where the column is mostly NULL", () => {
    const sql = INDEXES.map(createIndexSql);
    expect(sql).toEqual(
      expect.arrayContaining([
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "drafts_versus_draft_id_series_index_idx" ON "Drafts" ("versus_draft_id", "seriesIndex") WHERE versus_draft_id IS NOT NULL`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "drafts_owner_id_idx" ON "Drafts" ("owner_id")`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "canvas_drafts_canvas_id_idx" ON "CanvasDrafts" ("canvas_id")`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "canvas_drafts_group_id_idx" ON "CanvasDrafts" ("group_id") WHERE group_id IS NOT NULL`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "canvas_groups_canvas_id_idx" ON "CanvasGroups" ("canvas_id")`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "canvas_connections_canvas_id_idx" ON "CanvasConnections" ("canvas_id")`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "user_canvases_canvas_id_user_id_idx" ON "UserCanvases" ("canvas_id", "user_id")`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "versus_drafts_owner_id_idx" ON "VersusDrafts" ("owner_id")`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "versus_participants_user_id_idx" ON "VersusParticipants" ("user_id")`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "navigator_sessions_user_id_idx" ON "NavigatorSessions" ("user_id")`,
      ]),
    );
  });
});

describe("add-foreign-key-indexes migration", () => {
  it("up builds every index concurrently, in order, without a transaction or timeouts", async () => {
    const fake = withInvalid([]);
    await expect(migration.up(fake.queryInterface)).resolves.toBeUndefined();
    expect(ddl(fake.calls)).toEqual(INDEXES.map(createIndexSql));
    expect(fake.calls.some((call) => call.method.startsWith("transaction:"))).toBe(false);
    // The pre-deploy timeout is the guard; the migration sets none of its own.
    expect(rawSql(fake.calls).some((sql) => /^SET /i.test(sql))).toBe(false);
  });

  it("up asks only about these indexes, in the current schema, that are INVALID", async () => {
    const fake = withInvalid([]);
    await migration.up(fake.queryInterface);
    const [sql, options] = fake.calls[0].args;
    expect(String(sql)).toMatch(/NOT i\.indisvalid/);
    expect(String(sql)).toMatch(/current_schema\(\)/);
    expect(options.replacements.names).toEqual(INDEXES.map((index) => index.name));
  });

  it("up drops INVALID leftovers of an earlier failed build before creating, so a rerun rebuilds them", async () => {
    const [first, , third] = INDEXES;
    const fake = withInvalid([first.name, third.name]);
    await migration.up(fake.queryInterface);
    expect(ddl(fake.calls)).toEqual([
      `DROP INDEX CONCURRENTLY IF EXISTS "${first.name}"`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${third.name}"`,
      ...INDEXES.map(createIndexSql),
    ]);
  });

  it("up fails, rather than succeeding with indexes missing, when a build fails", async () => {
    const fake = createRecordingQueryInterface({
      onQuery: (sql) => {
        if (String(sql).includes("pg_index")) return [[], null];
        if (String(sql) === createIndexSql(INDEXES[1])) throw new Error("canceling statement due to user request");
        return undefined;
      },
    });
    await expect(migration.up(fake.queryInterface)).rejects.toThrow("canceling statement");
  });

  it("down drops every index concurrently, in reverse order, without a transaction", async () => {
    const fake = createRecordingQueryInterface();
    await migration.down(fake.queryInterface, fake.Sequelize);
    expect(fake.calls.some((call) => call.method.startsWith("transaction:"))).toBe(false);
    expect(rawSql(fake.calls)).toEqual(
      [...INDEXES].reverse().map((index) => `DROP INDEX CONCURRENTLY IF EXISTS "${index.name}"`),
    );
  });
});
