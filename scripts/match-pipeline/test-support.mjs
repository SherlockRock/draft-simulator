/**
 * Shared test plumbing: throwaway Postgres databases on the dev machine's
 * local server, peer-auth over the unix socket. Never points at forge.
 */

import pg from "pg";
import { createDb, migrate } from "./db.mjs";

const SOCKET = "/var/run/postgresql";
const ADMIN_URL =
  process.env.TEST_ADMIN_DATABASE_URL ?? `postgresql://rsmith@/postgres?host=${SOCKET}`;

export async function makeTestDb(name) {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  // Same server and role as the admin URL, so TEST_ADMIN_DATABASE_URL alone
  // points the whole suite at another cluster.
  const db = createDb(ADMIN_URL.replace(/\/postgres(\?|$)/, `/${name}$1`));
  await migrate(db);
  return db;
}

export const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
