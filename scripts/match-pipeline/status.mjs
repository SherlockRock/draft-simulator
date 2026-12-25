#!/usr/bin/env node
/**
 * Status CLI — runs anywhere with a DATABASE_URL (dev machine over the
 * tailnet, or on forge). Surfaces the numbers that make a silently dead day
 * visible: per-region counts, fetched-last-24h, patch mix, and a key-expiry
 * heuristic (backlog present but nothing fetched in 30 min).
 */

import { createDb, countMatchesByStatus } from "./db.mjs";

/** How long the dashboard reuses the whole-history aggregates. */
export const SLOW_TTL_MS = 60_000;

/**
 * Per-key cache for the slow, whole-history aggregates (status counts, patch
 * mix): they scan every row of a region, and a backlog or patch mix that is a
 * minute old reads the same on a tty. Failed loads are not cached.
 */
export function createSlowCache({ ttlMs = SLOW_TTL_MS, now = Date.now } = {}) {
  const entries = new Map();
  return {
    async get(key, load) {
      const hit = entries.get(key);
      if (hit && now() - hit.at < ttlMs) return hit;
      const entry = { at: now(), value: await load() };
      entries.set(key, entry);
      return entry;
    },
  };
}

const uncached = { get: async (_key, load) => ({ at: Date.now(), value: await load() }) };

async function loadSlow(db, region) {
  const [matches, patchRows] = await Promise.all([
    countMatchesByStatus(db, region),
    db.query(
      `SELECT patch_major, patch_minor, count(*)::int AS n
       FROM matches WHERE region = $1 AND status = 'fetched'
       GROUP BY patch_major, patch_minor ORDER BY patch_major, patch_minor`,
      [region],
    ),
  ]);
  return {
    matches,
    patchMix: patchRows.rows.map((r) => ({
      patch: `${r.patch_major}.${r.patch_minor}`,
      count: r.n,
    })),
  };
}

/**
 * Pass `cache` (createSlowCache) to reuse the slow aggregates across calls;
 * `countsAt` then says how old they are. Without it every call is fresh.
 */
export async function collectStatus(db, { regions, staleMinutes = 30, cache = uncached }) {
  const out = { generatedAt: new Date().toISOString(), regions: {} };
  let countsAt = Infinity;
  for (const region of regions) {
    const [summonerRows, slow, recent] = await Promise.all([
      db.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE fetch_errored)::int AS errored
         FROM summoners WHERE region = $1`,
        [region],
      ),
      cache.get(region, () => loadSlow(db, region)),
      // The WHERE bound covers every FILTER window, so only recent rows are
      // read (idx_matches_fetched_recent) instead of the region's history.
      db.query(
        `SELECT
           count(*) FILTER (WHERE updated_at > now() - interval '24 hours')::int AS last24h,
           count(*) FILTER (WHERE updated_at > now() - interval '1 hour')::int AS lasthour,
           count(*) FILTER (WHERE updated_at > now() - make_interval(mins => $2))::int AS lastStale
         FROM matches WHERE region = $1 AND status = 'fetched'
           AND updated_at > now() - greatest(interval '24 hours', make_interval(mins => $2))`,
        [region, staleMinutes],
      ),
    ]);
    const { matches, patchMix } = slow.value;
    countsAt = Math.min(countsAt, slow.at);
    const fetchedRecently = recent.rows[0].laststale > 0;
    out.regions[region] = {
      summoners: summonerRows.rows[0].total,
      summonersErrored: summonerRows.rows[0].errored,
      matches,
      fetchedLast24h: recent.rows[0].last24h,
      fetchedLastHour: recent.rows[0].lasthour,
      patchMix,
      likelyKeyExpired: matches.pending > 0 && !fetchedRecently,
    };
  }
  if (Number.isFinite(countsAt)) out.countsAt = new Date(countsAt).toISOString();
  return out;
}

const invokedDirectly = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (invokedDirectly && process.argv[1].endsWith("status.mjs")) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("status: DATABASE_URL is required");
    process.exit(1);
  }
  const regions = (process.env.COLLECTOR_REGIONS ?? "na1,euw1,kr").split(",").map((r) => r.trim());
  const db = createDb(url);
  try {
    const status = await collectStatus(db, { regions });
    console.log(`# collector status @ ${status.generatedAt}\n`);
    for (const [region, s] of Object.entries(status.regions)) {
      const m = s.matches;
      console.log(`## ${region}`);
      console.log(`  summoners: ${s.summoners} (${s.summonersErrored} errored)`);
      console.log(
        `  matches:   pending=${m.pending} fetched=${m.fetched} skipped=${m.skipped} failed=${m.failed}`,
      );
      console.log(`  last 24h:  ${s.fetchedLast24h} fetched`);
      console.log(
        `  patches:   ${s.patchMix.map((p) => `${p.patch}×${p.count}`).join(", ") || "(none)"}`,
      );
      if (s.likelyKeyExpired) {
        console.log("  ⚠ KEY LIKELY EXPIRED — backlog present but nothing fetched in 30 min");
      }
      console.log("");
    }
  } finally {
    await db.close();
  }
}
