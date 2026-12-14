/**
 * The "who changed this draft's content, and when" stamp behind a canvas's
 * "changed since your last visit" view (services/canvasChanges.js).
 *
 * Spread it into every write that changes what a draft says: picks, lanes,
 * result, sides, first pick, card team names, name/description/icon, and a
 * draft's creation. Never into moves, regroups or series bookkeeping: those
 * are layout, and a co-coach tidying the canvas is not news.
 *
 * @param {string|null|undefined} userId - the editor; null/undefined for a
 *   system write such as a league sync, which the canvas shows as "League sync".
 * @param {Date} [now]
 * @returns {{ last_edited_at: Date, last_edited_by: string|null }}
 */
function contentEditStamp(userId, now = new Date()) {
  return { last_edited_at: now, last_edited_by: userId ?? null };
}

module.exports = { contentEditStamp };
