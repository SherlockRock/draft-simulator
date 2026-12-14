const { UserCanvas } = require("../models/Canvas");

/**
 * "Changed since your last visit" (canvas step 4; rule settled with Rourke
 * 2026-12-13).
 *
 * A draft is changed for a member when someone else's latest content edit
 * (Drafts.last_edited_at/by, see services/draftEdits.js), or a co-coach
 * putting the card on the canvas (CanvasDrafts.createdAt/added_by), is later
 * than both
 *   - the member's cutoff, UserCanvases.changesSeenAt (set on their first
 *     open so history never floods in; moved only by "Mark all seen"), and
 *   - the edit time they last had on screen, changesSeenDrafts[draftId]
 *     (the client reports it after ~1.5 s on screen).
 * There is no visit gap: a change stays until it is looked at. The client
 * works it out live from the canvas payload; the server only stores the
 * cutoff and the seen times.
 */

/** Upper bound on remembered per-draft seen times (newest kept). */
const MAX_SEEN_DRAFTS = 2000;

const toTime = (value) => {
  if (value === null || value === undefined) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
};

/**
 * The member's change state for the canvas payload. Sets the cutoff to now
 * on the first open (a new member, or the first open after this shipped).
 * Never throws: the canvas must load without it.
 *
 * @returns {Promise<{ since: Date, seen: Record<string, string> } | null>}
 */
async function loadChangeState({ canvasId, userId, userCanvas, now = new Date() }) {
  try {
    let since = userCanvas.changesSeenAt ?? null;
    if (!since) {
      since = now;
      await UserCanvas.update(
        { changesSeenAt: now, changesSeenDrafts: {} },
        { where: { user_id: userId, canvas_id: canvasId } },
      );
    }
    const seen = userCanvas.changesSeenAt ? userCanvas.changesSeenDrafts ?? {} : {};
    return { since, seen: seen && typeof seen === "object" ? seen : {} };
  } catch (error) {
    console.error("Failed to load canvas change state:", error);
    return null;
  }
}

/**
 * Merge seen edit times: per draft, the later one wins. Entries at or before
 * the cutoff are dropped (the cutoff already covers them); past the cap the
 * oldest go first.
 *
 * @param {Record<string, string>} current
 * @param {Array<{ id: string, at: string }>} drafts
 * @param {Date|string|null} since
 * @returns {Record<string, string>}
 */
function mergeSeen(current, drafts, since) {
  const sinceMs = toTime(since) ?? -Infinity;
  const merged = new Map();
  for (const [id, at] of Object.entries(current ?? {})) {
    const ms = toTime(at);
    if (ms !== null && ms > sinceMs) merged.set(id, ms);
  }
  for (const { id, at } of drafts) {
    const ms = toTime(at);
    if (ms === null || ms <= sinceMs) continue;
    if (!merged.has(id) || merged.get(id) < ms) merged.set(id, ms);
  }
  const entries = [...merged.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_SEEN_DRAFTS);
  return Object.fromEntries(entries.map(([id, ms]) => [id, new Date(ms).toISOString()]));
}

/**
 * Record that the member had these drafts on screen at these edit times.
 *
 * @returns {Promise<boolean>} false when the member has no row (no access)
 */
async function markDraftsSeen({ canvasId, userId, drafts }) {
  const row = await UserCanvas.findOne({
    where: { user_id: userId, canvas_id: canvasId },
    attributes: ["user_id", "canvas_id", "changesSeenAt", "changesSeenDrafts"],
  });
  if (!row) return false;
  const next = mergeSeen(row.changesSeenDrafts, drafts, row.changesSeenAt);
  await UserCanvas.update(
    { changesSeenDrafts: next },
    { where: { user_id: userId, canvas_id: canvasId } },
  );
  return true;
}

/**
 * "Mark all seen": the cutoff moves to now.
 *
 * @returns {Promise<Date|null>} the new cutoff, or null without a row
 */
async function markAllSeen({ canvasId, userId, now = new Date() }) {
  const [affected] = await UserCanvas.update(
    { changesSeenAt: now, changesSeenDrafts: {} },
    { where: { user_id: userId, canvas_id: canvasId } },
  );
  return affected > 0 ? now : null;
}

module.exports = {
  MAX_SEEN_DRAFTS,
  loadChangeState,
  mergeSeen,
  markDraftsSeen,
  markAllSeen,
};
