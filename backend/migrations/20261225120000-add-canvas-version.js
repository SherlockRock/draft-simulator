"use strict";

// Canvases.version: a per-canvas counter every canvas broadcast carries.
// Each write that broadcasts bumps it with UPDATE ... RETURNING in the same
// transaction, so the row lock orders versions exactly as the writes commit.
// A client applies a delta only when it is the next version and refetches on a
// gap, so a dropped or reordered event can never leave it silently wrong.
// INTEGER, not BIGINT: pg returns BIGINT as a string. 2^31 bumps on one canvas
// is not a realistic bound.
//
// Deploy safety. ADD COLUMN ... DEFAULT 0 is a catalog-only change on PG 11+,
// but it still needs an ACCESS EXCLUSIVE lock on Canvases. Waiting for that
// lock behind one long transaction that has read Canvases would queue every
// later Canvas query behind this migration and stall the whole app during the
// deploy. So each attempt runs under a short lock_timeout and gives the lock
// up at once; it retries a few times, then fails the migration (and the boot)
// rather than wait. The app code needs the column, so there is no skip path.
//
// Timestamp: 20261225120000, after perf/fk-indexes' 20261224120000 migration
// (the two used to share a timestamp).

const LOCK_TIMEOUT_MS = 3000;
const ATTEMPTS = 5;
const RETRY_DELAY_MS = 2000;
const LOCK_NOT_AVAILABLE = "55P03";

const isLockTimeout = (error) =>
  error?.original?.code === LOCK_NOT_AVAILABLE ||
  error?.parent?.code === LOCK_NOT_AVAILABLE ||
  error?.code === LOCK_NOT_AVAILABLE;

async function withLockTimeout(queryInterface, work, options = {}) {
  const attempts = options.attempts ?? ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await queryInterface.sequelize.transaction(async (transaction) => {
        await queryInterface.sequelize.query(
          `SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`,
          { transaction },
        );
        return work(transaction);
      });
    } catch (error) {
      if (!isLockTimeout(error) || attempt >= attempts) throw error;
      console.warn(
        `[add-canvas-version] Canvases is locked (attempt ${attempt}/${attempts}); retrying in ${retryDelayMs} ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

module.exports = {
  LOCK_TIMEOUT_MS,
  withLockTimeout,

  async up(queryInterface, Sequelize, options) {
    await withLockTimeout(
      queryInterface,
      (transaction) =>
        queryInterface.addColumn(
          "Canvases",
          "version",
          { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
          { transaction },
        ),
      options,
    );
  },

  async down(queryInterface, Sequelize, options) {
    await withLockTimeout(
      queryInterface,
      (transaction) => queryInterface.removeColumn("Canvases", "version", { transaction }),
      options,
    );
  },
};
