const { Op } = require("sequelize");
const Draft = require("../models/Draft");
const User = require("../models/User");
const { CanvasDraft, UserCanvas } = require("../models/Canvas");

/**
 * "Changed since your last visit" (canvas step 4, agreed with Rourke
 * 2026-12-01, refined 2026-12-13).
 *
 * A member's UserCanvas row holds a window, (changesSeenAt, visitStartedAt].
 * A draft on the canvas counts as changed for them when its latest content
 * edit (Drafts.last_edited_at, see services/draftEdits.js), or its arrival
 * on this canvas by someone (CanvasDrafts.createdAt with added_by), falls in
 * that window, the editor is someone else (NULL = league sync), and they have
 * not cleared it one by one (changesSeenDraftIds).
 *
 * Only edits made while you were away count: the window closes when the
 * visit starts, so a co-coach working beside you never lights anything up.
 */

/** A gap this long since the member was last active starts a new visit. */
const STALE_VISIT_MS = 30 * 60 * 1000;

/** Opening the canvas refreshes lastAccessedAt at most this often. */
const TOUCH_INTERVAL_MS = 60 * 1000;

/** Upper bound on the drafts cleared one by one inside one window. */
const MAX_SEEN_DRAFT_IDS = 2000;

const toTime = (value) => {
  if (value === null || value === undefined) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
};

/**
 * What opening the canvas writes to the member's UserCanvas row, or null.
 *
 * - Away for more than STALE_VISIT_MS (or no window yet after a gap): a new
 *   visit. The window becomes (last activity, now]: last activity is the
 *   later of lastAccessedAt and changesSeenAt, so a "Mark all seen" pressed
 *   after the last pan is not undone. The one-by-one list is reset.
 * - No window yet but active just now (a new member, or the first open after
 *   the feature shipped mid-session): an empty window at now.
 * - Otherwise the window stays; lastAccessedAt is refreshed (throttled), so
 *   opening the canvas counts as activity, not only panning.
 *
 * @param {{ lastAccessedAt?: Date|string|null, changesSeenAt?: Date|string|null, visitStartedAt?: Date|string|null }} row
 * @param {Date} now
 * @returns {object|null} the UserCanvas values to write
 */
function planVisit(row, now) {
  const nowMs = now.getTime();
  const lastAccessed = toTime(row.lastAccessedAt);
  const seenAt = toTime(row.changesSeenAt);
  const hasWindow = seenAt !== null && toTime(row.visitStartedAt) !== null;
  const stale = lastAccessed === null || nowMs - lastAccessed > STALE_VISIT_MS;

  if (stale) {
    const lastActivity = Math.max(lastAccessed ?? 0, seenAt ?? 0);
    return {
      changesSeenAt: new Date(lastActivity > 0 ? lastActivity : nowMs),
      visitStartedAt: now,
      changesSeenDraftIds: [],
      lastAccessedAt: now,
    };
  }
  if (!hasWindow) {
    return {
      changesSeenAt: now,
      visitStartedAt: now,
      changesSeenDraftIds: [],
      lastAccessedAt: now,
    };
  }
  if (nowMs - lastAccessed > TOUCH_INTERVAL_MS) return { lastAccessedAt: now };
  return null;
}

/**
 * The changed drafts, newest first.
 *
 * @param {Array<{ draft_id: string, createdAt?: Date|string, added_by?: string|null, Draft?: { last_edited_at?: Date|string|null, last_edited_by?: string|null } }>} cards
 * @param {{ selfId: string, since: Date|string|null, until: Date|string|null, seenDraftIds?: string[] }} window
 * @returns {Array<{ draftId: string, at: Date, editorId: string|null }>}
 */
function listChanges(cards, { selfId, since, until, seenDraftIds = [] }) {
  const sinceMs = toTime(since);
  const untilMs = toTime(until);
  if (sinceMs === null || untilMs === null || untilMs <= sinceMs) return [];
  const seen = new Set(seenDraftIds);
  const changes = [];
  for (const card of cards) {
    if (seen.has(card.draft_id)) continue;
    // The latest event wins: if I edited after a co-coach did, I have seen it.
    let at = toTime(card.Draft?.last_edited_at);
    let editorId = card.Draft?.last_edited_by ?? null;
    const addedAt = card.added_by ? toTime(card.createdAt) : null;
    if (addedAt !== null && (at === null || addedAt > at)) {
      at = addedAt;
      editorId = card.added_by;
    }
    if (at === null || at <= sinceMs || at > untilMs) continue;
    if (editorId === selfId) continue;
    changes.push({ draftId: card.draft_id, at: new Date(at), editorId });
  }
  return changes.sort((a, b) => b.at - a.at);
}

/**
 * Open a visit for `userCanvas` (a loaded UserCanvas instance) and return the
 * member's changes for the canvas payload. Never throws: this is a hint, and
 * the canvas must load without it.
 *
 * @returns {Promise<{ since: Date, items: Array<{ draftId: string, at: Date, editorId: string|null, editorName: string|null }> } | null>}
 */
async function openVisitAndListChanges({ canvasId, userId, userCanvas, now = new Date() }) {
  try {
    const patch = planVisit(userCanvas, now);
    if (patch) {
      await UserCanvas.update(patch, {
        where: { user_id: userId, canvas_id: canvasId },
      });
    }
    const row = { ...readRow(userCanvas), ...(patch ?? {}) };
    const since = row.changesSeenAt;
    const until = row.visitStartedAt;
    if (!since || !until || toTime(until) <= toTime(since)) {
      return { since: since ?? now, items: [] };
    }

    const cards = await CanvasDraft.findAll({
      where: {
        canvas_id: canvasId,
        [Op.or]: [
          { "$Draft.last_edited_at$": { [Op.gt]: since } },
          { added_by: { [Op.ne]: null }, createdAt: { [Op.gt]: since } },
        ],
      },
      attributes: ["draft_id", "createdAt", "added_by"],
      include: [{ model: Draft, attributes: ["last_edited_at", "last_edited_by"] }],
      raw: true,
      nest: true,
    });
    const changes = listChanges(cards, {
      selfId: userId,
      since,
      until,
      seenDraftIds: Array.isArray(row.changesSeenDraftIds) ? row.changesSeenDraftIds : [],
    });

    const editorIds = [...new Set(changes.map((c) => c.editorId).filter(Boolean))];
    const editors = editorIds.length
      ? await User.findAll({
          where: { id: editorIds },
          attributes: ["id", "name", "display_name"],
          raw: true,
        })
      : [];
    const nameOf = new Map(editors.map((u) => [u.id, u.display_name || u.name || null]));
    return {
      since,
      items: changes.map((c) => ({
        ...c,
        editorName: c.editorId ? (nameOf.get(c.editorId) ?? null) : null,
      })),
    };
  } catch (error) {
    console.error("Failed to compute canvas changes:", error);
    return null;
  }
}

function readRow(userCanvas) {
  return {
    changesSeenAt: userCanvas.changesSeenAt ?? null,
    visitStartedAt: userCanvas.visitStartedAt ?? null,
    changesSeenDraftIds: userCanvas.changesSeenDraftIds ?? [],
  };
}

/**
 * Clear some drafts one by one (they were on the member's screen).
 *
 * @returns {Promise<boolean>} false when the member has no row (no access)
 */
async function markDraftsSeen({ canvasId, userId, draftIds }) {
  const row = await UserCanvas.findOne({
    where: { user_id: userId, canvas_id: canvasId },
    attributes: ["user_id", "canvas_id", "changesSeenDraftIds"],
  });
  if (!row) return false;
  const current = Array.isArray(row.changesSeenDraftIds) ? row.changesSeenDraftIds : [];
  const merged = [...new Set([...current, ...draftIds])].slice(-MAX_SEEN_DRAFT_IDS);
  if (merged.length !== current.length) {
    await UserCanvas.update(
      { changesSeenDraftIds: merged },
      { where: { user_id: userId, canvas_id: canvasId } },
    );
  }
  return true;
}

/**
 * "Mark all seen": the window closes now.
 *
 * @returns {Promise<boolean>} false when the member has no row (no access)
 */
async function markAllSeen({ canvasId, userId, now = new Date() }) {
  const [affected] = await UserCanvas.update(
    { changesSeenAt: now, changesSeenDraftIds: [] },
    { where: { user_id: userId, canvas_id: canvasId } },
  );
  return affected > 0;
}

module.exports = {
  STALE_VISIT_MS,
  TOUCH_INTERVAL_MS,
  MAX_SEEN_DRAFT_IDS,
  planVisit,
  listChanges,
  openVisitAndListChanges,
  markDraftsSeen,
  markAllSeen,
};
