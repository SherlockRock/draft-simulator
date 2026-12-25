"use strict";

// Secondary indexes for the foreign-key and filter columns the routes,
// services and socket handlers look rows up by (list and reasons in
// utils/foreignKeyIndexes.js). Before this, those tables had only their
// primary key, so every "rows of this canvas / user / series" lookup was a
// sequential scan; the activity feed's per-series first-game subquery scanned
// all of Drafts once per series shown.
//
// Deploy safety. `pnpm start` runs this before the server boots, and
// CREATE INDEX CONCURRENTLY must wait for every transaction already open, so a
// plain build could hang a deploy behind one long or idle-in-transaction
// session. Instead each statement runs under a 3 s lock_timeout and the whole
// migration under a 2 min budget. On the first give-up the rest are skipped
// with a warning and the migration still succeeds, so the boot goes on; the
// server then builds whatever is missing in the background after it is
// listening (ensureIndexesInBackground in index.js), and again on every boot
// until all exist. CONCURRENTLY never blocks reads or writes, and it cannot
// run in a transaction block, so this migration uses none (sequelize-cli does
// not wrap migrations in one).
//
// down drops them concurrently. It is run by hand, so it may wait.

const {
  INDEXES,
  buildIndexesConcurrently,
  dropIndexSql,
  withDedicatedConnection,
} = require("../utils/foreignKeyIndexes");

const LOCK_TIMEOUT_MS = 3000;
const BUDGET_MS = 2 * 60 * 1000;

module.exports = {
  async up(queryInterface) {
    const result = await withDedicatedConnection(queryInterface.sequelize, (client) =>
      buildIndexesConcurrently(client, {
        lockTimeoutMs: LOCK_TIMEOUT_MS,
        budgetMs: BUDGET_MS,
      }),
    );
    if (result.skipped.length > 0) {
      console.warn(
        `[foreign-key indexes] skipped ${result.skipped.length} (${result.reason}); the server builds them in the background after boot`,
      );
    }
  },

  async down(queryInterface) {
    for (const index of [...INDEXES].reverse()) {
      await queryInterface.sequelize.query(dropIndexSql(index.name));
    }
  },
};
