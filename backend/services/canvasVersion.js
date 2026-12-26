"use strict";

const { QueryTypes } = require("sequelize");
const { Canvas } = require("../models/Canvas");

/**
 * Per-canvas broadcast versions.
 *
 * Every canvas broadcast (snapshot or delta) carries `version`, assigned by
 * the database. A client applies a delta only when it is exactly the next
 * version, ignores older ones, and refetches the canvas on a gap — so a
 * dropped, duplicated or reordered event can never leave it silently wrong,
 * and ordering does not depend on any in-process lock or on one backend
 * instance.
 *
 * Why it is sound: the UPDATE takes the Canvas row lock, which is held until
 * the transaction ends. A writer that bumps inside its write transaction
 * therefore commits strictly after the previous version's writer, so version
 * order is commit order. Whatever the writer reads after the bump (inside the
 * transaction or after commit) includes every earlier version's write; it may
 * also include a later one, which is harmless because payloads carry absolute
 * values and the later version re-applies them.
 *
 * Bump LAST in the transaction, right before commit: the Canvas row lock is
 * then the final lock a writer takes and is held only for the commit, so it
 * cannot close a deadlock cycle with the row locks the routes already order.
 */

const BUMP_SQL = `UPDATE "Canvases" SET "version" = "version" + 1, "updatedAt" = NOW()
  WHERE "id" = :canvasId RETURNING "version"`;

/**
 * Bump one canvas's version (and `updatedAt`, so it also replaces
 * touchCanvasTimestamp). Returns the new version, or null if the canvas does
 * not exist.
 *
 * @param {string} canvasId
 * @param {object} [transaction]
 * @returns {Promise<number | null>}
 */
async function bumpCanvasVersion(canvasId, transaction) {
  const rows = await Canvas.sequelize.query(BUMP_SQL, {
    replacements: { canvasId },
    type: QueryTypes.SELECT,
    transaction,
  });
  return rows.length > 0 ? rows[0].version : null;
}

/**
 * Bump several canvases in id order (a fixed lock order, so two writers that
 * share canvases cannot deadlock). Returns Map<canvasId, version>.
 *
 * @param {string[]} canvasIds
 * @param {object} [transaction]
 * @returns {Promise<Map<string, number>>}
 */
async function bumpCanvasVersions(canvasIds, transaction) {
  const versions = new Map();
  for (const canvasId of [...new Set(canvasIds)].sort()) {
    const version = await bumpCanvasVersion(canvasId, transaction);
    if (version !== null) versions.set(canvasId, version);
  }
  return versions;
}

/**
 * The canvas's current version, without bumping. For GET reads: read it
 * BEFORE the content, so the content is at least as new as the version.
 *
 * @param {string} canvasId
 * @returns {Promise<number | null>}
 */
async function readCanvasVersion(canvasId) {
  const row = await Canvas.findByPk(canvasId, {
    attributes: ["version"],
    raw: true,
  });
  return row ? row.version : null;
}

module.exports = { bumpCanvasVersion, bumpCanvasVersions, readCanvasVersion };
