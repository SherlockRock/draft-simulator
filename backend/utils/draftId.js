// Draft ids are UUIDs. Postgres reads every spelling of one (any letter case,
// braces, no hyphens) as the same row, but socket rooms, the versus draft
// queue and the in-memory state map compare strings: two spellings of one
// draft would get two queues, two states and two pick timers. Every entry
// point (socket handlers, routes) turns the id it was given into this one
// spelling before it touches a room, the queue, the state or the database,
// and refuses anything else.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The canonical (lowercase, hyphenated) spelling of a draft id, or null if
 * `id` is not a UUID in that form.
 * @param {unknown} id
 * @returns {string|null}
 */
function canonicalDraftId(id) {
  return typeof id === "string" && UUID.test(id) ? id.toLowerCase() : null;
}

module.exports = { canonicalDraftId };
