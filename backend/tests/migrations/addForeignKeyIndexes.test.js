import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const migration = require("../../migrations/20261224120000-add-foreign-key-indexes");
const {
  INDEXES,
  ADVISORY_LOCK_KEY,
  createIndexSql,
  buildIndexesConcurrently,
  ensureIndexesInBackground,
} = require("../../utils/foreignKeyIndexes");
const { createRecordingQueryInterface, rawSql } = require("./recordingQueryInterface");

const squash = (sql) => sql.replace(/\s+/g, " ").trim();

// A fake dedicated pg connection. `existing` maps index name -> indisvalid;
// `failOn(sql)` returns an error to throw for that statement, or undefined.
function fakeClient({ existing = {}, locked = true, failOn = () => undefined } = {}) {
  const statements = [];
  const client = {
    statements,
    async query(sql, values) {
      const text = squash(sql);
      statements.push(text);
      const error = failOn(text);
      if (error) throw error;
      if (text.startsWith("SELECT pg_try_advisory_lock")) {
        expect(values).toEqual([ADVISORY_LOCK_KEY]);
        return { rows: [{ locked }] };
      }
      if (text.includes("FROM pg_index")) {
        return {
          rows: Object.entries(existing).map(([name, valid]) => ({ name, valid })),
        };
      }
      return { rows: [] };
    },
  };
  return client;
}

const pgError = (code, message) => Object.assign(new Error(message), { code });
const ddl = (statements) =>
  statements.filter((sql) => sql.startsWith("CREATE") || sql.startsWith("DROP"));
const OPTIONS = { lockTimeoutMs: 3000, budgetMs: 120000 };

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

describe("buildIndexesConcurrently", () => {
  it("builds every missing index under lock_timeout, then resets the session and unlocks", async () => {
    const client = fakeClient();
    const result = await buildIndexesConcurrently(client, OPTIONS);
    expect(result.built).toHaveLength(INDEXES.length);
    expect(result.skipped).toEqual([]);
    expect(client.statements).toContain("SET lock_timeout = 3000");
    expect(ddl(client.statements)).toEqual(INDEXES.map(createIndexSql));
    expect(client.statements.slice(-3)).toEqual([
      "RESET statement_timeout",
      "RESET lock_timeout",
      "SELECT pg_advisory_unlock($1)",
    ]);
    expect(client.statements.some((sql) => /BEGIN|START TRANSACTION/i.test(sql))).toBe(false);
  });

  it("leaves valid indexes alone and drops an INVALID leftover before rebuilding it", async () => {
    const [first, second] = INDEXES;
    const client = fakeClient({ existing: { [first.name]: true, [second.name]: false } });
    const result = await buildIndexesConcurrently(client, OPTIONS);
    expect(result.present).toEqual([first.name]);
    const statements = ddl(client.statements);
    expect(statements.some((sql) => sql.includes(`"${first.name}"`))).toBe(false);
    expect(statements.slice(0, 2)).toEqual([
      `DROP INDEX CONCURRENTLY IF EXISTS "${second.name}"`,
      createIndexSql(second),
    ]);
  });

  it("gives up on a lock timeout instead of waiting: skips the rest, cleans up, does not throw", async () => {
    const third = INDEXES[2];
    const client = fakeClient({
      failOn: (sql) =>
        sql === createIndexSql(third)
          ? pgError("55P03", "canceling statement due to lock timeout")
          : undefined,
    });
    const result = await buildIndexesConcurrently(client, OPTIONS);
    expect(result.built).toEqual([INDEXES[0].name, INDEXES[1].name]);
    expect(result.skipped).toEqual(INDEXES.slice(2).map((index) => index.name));
    expect(result.reason).toContain("lock timeout");
    const statements = ddl(client.statements);
    expect(statements[statements.length - 1]).toBe(`DROP INDEX CONCURRENTLY IF EXISTS "${third.name}"`);
    expect(client.statements).toContain("RESET lock_timeout");
  });

  it("treats a statement timeout the same way", async () => {
    const client = fakeClient({
      failOn: (sql) => (sql.startsWith("CREATE") ? pgError("57014", "statement timeout") : undefined),
    });
    const result = await buildIndexesConcurrently(client, OPTIONS);
    expect(result.built).toEqual([]);
    expect(result.skipped).toHaveLength(INDEXES.length);
  });

  it("rethrows any other error, after resetting the session", async () => {
    const client = fakeClient({
      failOn: (sql) => (sql.startsWith("CREATE") ? pgError("42P01", "relation does not exist") : undefined),
    });
    await expect(buildIndexesConcurrently(client, OPTIONS)).rejects.toThrow("relation does not exist");
    expect(client.statements.slice(-1)).toEqual(["SELECT pg_advisory_unlock($1)"]);
  });

  it("caps each statement at the remaining budget and stops when it is used up", async () => {
    let clock = 0;
    const client = fakeClient({
      failOn: (sql) => {
        if (sql.startsWith("CREATE")) clock += 50000;
        return undefined;
      },
    });
    const result = await buildIndexesConcurrently(client, { lockTimeoutMs: 3000, budgetMs: 120000, now: () => clock });
    expect(client.statements).toContain("SET statement_timeout = 120000");
    expect(client.statements).toContain("SET statement_timeout = 70000");
    expect(client.statements).toContain("SET statement_timeout = 20000");
    expect(result.built).toHaveLength(3);
    expect(result.skipped).toHaveLength(INDEXES.length - 3);
    expect(result.reason).toBe("time budget used up");
  });

  it("does nothing when another session holds the build lock", async () => {
    const client = fakeClient({ locked: false });
    const result = await buildIndexesConcurrently(client, OPTIONS);
    expect(ddl(client.statements)).toEqual([]);
    expect(result.skipped).toHaveLength(INDEXES.length);
    expect(client.statements).not.toContain("SELECT pg_advisory_unlock($1)");
  });
});

describe("ensureIndexesInBackground", () => {
  const fakeSequelize = ({ migrated, validCount, failWith }) => {
    const connection = fakeClient();
    return {
      connection,
      released: [],
      async query(sql) {
        if (failWith) throw failWith;
        if (sql.includes("SequelizeMeta")) return [[{ migrated }]];
        return [[{ valid: validCount }]];
      },
      connectionManager: {
        getConnection: async () => connection,
        releaseConnection: async function (c) {
          this.released = c;
        },
      },
    };
  };

  it("is a no-op once every index is valid", async () => {
    const sequelize = fakeSequelize({ migrated: true, validCount: INDEXES.length });
    expect(await ensureIndexesInBackground(sequelize)).toBeNull();
    expect(sequelize.connection.statements).toEqual([]);
  });

  it("waits for the migration before building anything", async () => {
    const sequelize = fakeSequelize({ migrated: false, validCount: 0 });
    expect(await ensureIndexesInBackground(sequelize)).toBeNull();
    expect(sequelize.connection.statements).toEqual([]);
  });

  it("builds what is missing on a dedicated connection and releases it", async () => {
    const sequelize = fakeSequelize({ migrated: true, validCount: 3 });
    const result = await ensureIndexesInBackground(sequelize);
    expect(result.built).toHaveLength(INDEXES.length);
    expect(sequelize.connectionManager.released).toBe(sequelize.connection);
  });

  it("never throws", async () => {
    const sequelize = fakeSequelize({ failWith: new Error("db down") });
    expect(await ensureIndexesInBackground(sequelize)).toBeNull();
  });
});

describe("add-foreign-key-indexes migration", () => {
  it("up builds on a dedicated connection with a 3 s lock timeout and a 2 min budget, and succeeds when it skips", async () => {
    const connection = fakeClient({
      failOn: (sql) => (sql.startsWith("CREATE") ? pgError("55P03", "lock timeout") : undefined),
    });
    let released = null;
    const queryInterface = {
      sequelize: {
        connectionManager: {
          getConnection: async () => connection,
          releaseConnection: async (c) => {
            released = c;
          },
        },
      },
    };
    await expect(migration.up(queryInterface)).resolves.toBeUndefined();
    expect(connection.statements).toContain("SET lock_timeout = 3000");
    // The statement timeout is what is left of the 2 min budget, so a loaded
    // machine can spend a millisecond or two before the first SET: allow it
    // (an exact 120000 flaked under load).
    const timeouts = connection.statements
      .filter((sql) => sql.startsWith("SET statement_timeout = "))
      .map((sql) => Number(sql.slice("SET statement_timeout = ".length)));
    expect(timeouts.length).toBeGreaterThan(0);
    expect(timeouts[0]).toBeLessThanOrEqual(120000);
    expect(timeouts[0]).toBeGreaterThan(110000);
    expect(released).toBe(connection);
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
