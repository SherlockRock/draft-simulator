"use strict";

/**
 * Real-Postgres harness for tests the model stubs cannot reach (row locks,
 * commit order, concurrent requests).
 *
 * Opt-in: set TEST_PG_URL to a DISPOSABLE database, e.g.
 *   TEST_PG_URL='postgres://postgres@localhost/nav_test?host=/tmp/pgsock&port=55611'
 * `host` may be a Unix socket directory. SSL is off unless `ssl=true` is in the
 * query string (config/database.js always asks for SSL, which a Unix socket
 * cannot negotiate). Without TEST_PG_URL every suite using this is skipped.
 *
 * `migrate()` runs every migration in backend/migrations once, in filename
 * order, recording them in SequelizeMeta like sequelize-cli does.
 */

const fs = require("node:fs");
const path = require("node:path");

const TEST_PG_URL = process.env.TEST_PG_URL || "";

function pointAtTestDatabase(sequelize) {
  // Both copies: the connection manager keeps its own clone of the config.
  applyUrl(sequelize.config);
  applyUrl(sequelize.connectionManager.config);
}

function applyUrl(config) {
  const url = new URL(TEST_PG_URL);
  config.database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  config.username = decodeURIComponent(url.username || "postgres");
  config.password = url.password ? decodeURIComponent(url.password) : null;
  config.host = url.searchParams.get("host") || url.hostname || "localhost";
  config.port = Number(url.searchParams.get("port") || url.port || 5432);
  config.dialectOptions = {
    ...config.dialectOptions,
    ssl:
      url.searchParams.get("ssl") === "true"
        ? { require: true, rejectUnauthorized: false }
        : false,
  };
}

async function migrate(sequelize) {
  const { Sequelize } = require("sequelize");
  const queryInterface = sequelize.getQueryInterface();
  await sequelize.query(
    'CREATE TABLE IF NOT EXISTS "SequelizeMeta" (name VARCHAR(255) PRIMARY KEY)',
  );
  const [rows] = await sequelize.query('SELECT name FROM "SequelizeMeta"');
  const done = new Set(rows.map((row) => row.name));
  const dir = path.join(__dirname, "../../migrations");
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js")).sort()) {
    if (done.has(file)) continue;
    const migration = require(path.join(dir, file));
    await migration.up(queryInterface, Sequelize);
    await sequelize.query('INSERT INTO "SequelizeMeta" (name) VALUES (:file)', {
      replacements: { file },
    });
  }
}

/** Resolve once some connection to this database is waiting on a lock, or after timeoutMs. */
async function waitForLockWait(sequelize, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [rows] = await sequelize.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows[0].n > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

module.exports = { TEST_PG_URL, pointAtTestDatabase, migrate, waitForLockWait };
