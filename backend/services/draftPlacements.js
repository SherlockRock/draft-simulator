"use strict";

const Draft = require("../models/Draft");
const { CanvasDraft } = require("../models/Canvas");

/**
 * A Draft row can sit on several canvases (draft/series imports link it), so a
 * write to a Draft changes every canvas that shows it, and each of those has
 * to have its version bumped (services/canvasVersion). Finding "every canvas
 * that shows it" is only sound while no new placement can appear, otherwise:
 *
 *   edit reads placements [A] → import places the Draft on B and commits;
 *   B's snapshot reads the Draft BEFORE the edit commits → the edit bumps and
 *   broadcasts A only → B holds stale content at a version that never moves,
 *   so no poll can notice.
 *
 * Locking the Draft row FOR UPDATE closes it: creating a placement inserts a
 * CanvasDraft whose foreign key takes FOR KEY SHARE on the Draft row, which
 * conflicts with FOR UPDATE. So while a writer holds the lock, a placement
 * insert waits for its commit (and then snapshots the committed content), and
 * a placement inserted before the lock makes the lock wait until that insert
 * commits, so the writer's placement read (a new statement under READ
 * COMMITTED) sees it. A plain UPDATE of the Draft takes only FOR NO KEY
 * UPDATE, which does not conflict with KEY SHARE; that was the hole.
 *
 * Take it FIRST in the transaction, before any write: Draft → CanvasDraft →
 * Canvas (the version bump, last) is then the order for every Draft writer.
 */

/** Lock Draft rows FOR UPDATE, in id order (a fixed order between writers). */
async function lockDrafts(draftIds, transaction) {
  const ids = [...new Set(draftIds)].filter(Boolean).sort();
  if (ids.length === 0) return;
  await Draft.findAll({
    where: { id: ids },
    attributes: ["id"],
    order: [["id", "ASC"]],
    lock: true,
    transaction,
  });
}

/**
 * Lock the Drafts, then read every canvas that shows any of them. The result
 * stays complete until the transaction ends: no placement of these Drafts can
 * be added meanwhile. Call before writing or destroying the Drafts (a
 * destroyed Draft's placements cascade away, so they must be read first).
 *
 * @returns {Promise<string[]>} canvas ids, deduplicated
 */
async function lockDraftsAndFindCanvases(draftIds, transaction) {
  const ids = [...new Set(draftIds)].filter(Boolean);
  if (ids.length === 0) return [];
  // Through the module object, so DB-less route tests can stub the lock.
  await module.exports.lockDrafts(ids, transaction);
  const rows = await CanvasDraft.findAll({
    where: { draft_id: ids },
    attributes: ["canvas_id"],
    raw: true,
    transaction,
  });
  return [...new Set(rows.map((row) => row.canvas_id))];
}

module.exports = { lockDrafts, lockDraftsAndFindCanvases };
