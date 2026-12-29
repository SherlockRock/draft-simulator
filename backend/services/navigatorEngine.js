const path = require("path");
const fs = require("fs");

const NavigatorSnapshot = require("../models/NavigatorSnapshot");
const { getCrossGameExclusions } = require("../utils/navigatorSeriesRestrictions");
const { Engine, CancelToken } = require("@draft-sim/engine-node");
const { currentTurn, getTurn, TOTAL_TURNS } = require("../utils/navigatorTurns");

const CHAMPION_META_PATH = path.resolve(
  __dirname,
  "../../data/compiled/champion-meta.json",
);
const MATCHUP_DATA_PATH = path.resolve(
  __dirname,
  "../../data/compiled/matchup-data.json",
);
const FM_WEIGHTS_PATH = path.resolve(
  __dirname,
  "../../data/compiled/fm-weights.json",
);

const EXPECTED_PROTOCOL_MAJOR = 1;

// αβ's 5000ms is the compute deadline (it's a one-shot algorithm). With the
// structural depth below the engine normally finishes far inside it, so it is
// a ceiling for a slow or contended box, not the typical wait.
const AB_COMPUTE_BUDGET_MS = 5000;

const SEARCH_BRANCH_WIDTH = 5;
const SEARCH_SINGLE_PAIR_TOP_K = 32;
const MAX_SEARCH_DEPTH = 8;

// Slots that open a two-pick turn. Mirrors `pair_start` in
// packages/engine-core/src/draft_state.rs TURN_SEQUENCE: the engine expands
// slots 7-8, 9-10 and 17-18 as one ply.
const PAIR_START_SLOTS = new Set([7, 9, 17]);
const PAIR_END_SLOTS = new Set([8, 10, 18]);

// Search depth from draft structure alone (never machine speed). A ply
// multiplies the tree by about branchWidth (singlePairTopK for a pair ply:
// inner pair nodes keep the K they recursed); response bytes and compute grow
// with that product. A single pick ply is weighted one more than a ban ply
// (branchWidth + 1): a pick changes both comps' evaluation, and with that
// weight the rule lands on the deepest depth origin/main reached under its
// 5 s budget on every slot except 7, 9, 15 and 16, where it goes one ply
// deeper. Deepen while the product stays at or below branchWidth^5 (five ban
// plies: slots 0-1) and floor at the engine's depth 2 at a pair start.
function targetDepthForSlot(
  slot,
  branchWidth = SEARCH_BRANCH_WIDTH,
  singlePairTopK = SEARCH_SINGLE_PAIR_TOP_K,
) {
  const maxLeaves = branchWidth ** 5;
  let leaves = 1;
  let depth = 0;
  for (let idx = slot; idx < TOTAL_TURNS; idx++) {
    // A pair's second slot is consumed with its first, unless it is the
    // current turn (the engine then expands it as a single).
    if (idx !== slot && PAIR_END_SLOTS.has(idx)) continue;
    let factor = branchWidth;
    if (PAIR_START_SLOTS.has(idx)) factor = singlePairTopK;
    else if (getTurn(idx).type === "pick") factor = branchWidth + 1;
    if (depth >= 1 && leaves * factor > maxLeaves) {
      return PAIR_START_SLOTS.has(slot) ? Math.max(depth, 2) : depth;
    }
    leaves *= factor;
    depth += 1;
  }
  // The whole rest of the draft fits: ask for the old cap. The engine stops at
  // the plies left and reports the depth asked for, so the response is the
  // one origin/main returned once its loop had run to depth 8.
  return MAX_SEARCH_DEPTH;
}

// Response byte cap: the largest response origin/main sent under the 5 s
// budget (slot 1, depth 5: 1119 KiB of JSON with 6 champions per role). A
// faster engine searches deeper inside the same budget, and each ply costs
// 4-10x the bytes (slot 0 at depth 7 is 27.8 MB). An over-cap final is
// replaced by the deepest completed depth that fits, which the engine
// streamed as a partial while the deeper one ran.
const MAX_RESPONSE_BYTES = 1_150_000;

const PARTIAL_PREFIX = '{"kind":"partial","response":';

function isOversizedPartial(raw, maxBytes) {
  return (
    typeof raw === "string" &&
    raw.startsWith(PARTIAL_PREFIX) &&
    raw.length - PARTIAL_PREFIX.length - 1 > maxBytes
  );
}

// Records the deepest streamed partial whose response fits under `maxBytes`.
// Heartbeats and oversized partials are skipped without parsing.
function makePartialRecorder(maxBytes) {
  let fitting = null;
  return {
    onRaw(raw) {
      if (typeof raw !== "string" || !raw.startsWith(PARTIAL_PREFIX)) return;
      if (isOversizedPartial(raw, maxBytes)) return;
      try {
        fitting = JSON.parse(raw).response;
      } catch {
        // an unparseable partial is never a fallback
      }
    },
    fitting() {
      return fitting;
    },
  };
}

// The final response, or the recorded partial when the final is over the cap.
// An over-cap final is never parsed (tens of MB take seconds); `cancelled`
// comes from the token instead, and a cancelled compute keeps its final so
// the caller still swallows it. A substituted partial is a fully searched
// depth, so it is marked complete, with the final's computeTimeMs.
function capResponse(responseJson, recorder, maxBytes, cancelled) {
  const fitting = recorder.fitting();
  if (responseJson.length <= maxBytes || !fitting || cancelled) {
    return JSON.parse(responseJson);
  }
  const at = responseJson.lastIndexOf('"computeTimeMs":');
  const computeTimeMs = at >= 0 ? parseInt(responseJson.slice(at + 16), 10) : NaN;
  return {
    ...fitting,
    meta: {
      ...fitting.meta,
      inProgress: false,
      depthInProgress: 0,
      computeTimeMs: Number.isFinite(computeTimeMs) ? computeTimeMs : fitting.meta.computeTimeMs,
    },
  };
}

// Default rev-4 phase weights, ported from packages/engine-proto/src/weights.ts.
//
// Pick2 coverage bumped from 0.6 → 1.5 to overcome high-WR mismatch dominance
// at 3-missing-role pair turns. Detail: the coverage_score gap between a
// 1-missing-role comp (≈0.398) and a 2-missing-role comp (≈0.158) is bounded
// to 0.24 by the geometric-mean formula. With weight 0.6, that's a 0.144
// signal — smaller than the per-pick win-rate sum gap when 2 high-WR singles
// out-tier 2 specialists by ≈0.10 WR each. Weight 1.5 puts the coverage
// signal at ≈0.36, which dominates realistic WR gaps.
const DEFAULT_PHASE_WEIGHTS = {
  blue: {
    ban1: { comp: 0.35, info: 0.65, coverage: 0.0 },
    pick1: { comp: 0.5, info: 0.5, coverage: 0.3 },
    ban2: { comp: 0.6, info: 0.4, coverage: 0.4 },
    pick2: { comp: 0.8, info: 0.2, coverage: 1.5 },
  },
  red: {
    ban1: { comp: 0.3, info: 0.7, coverage: 0.0 },
    pick1: { comp: 0.4, info: 0.6, coverage: 0.3 },
    ban2: { comp: 0.5, info: 0.5, coverage: 0.4 },
    pick2: { comp: 0.8, info: 0.2, coverage: 1.5 },
  },
};

// NAVIGATOR_FM=off boots the engine without the FM evaluator (legacy compStrength).
// The engine singleton is built at module load, so the switch is restart-effective;
// on Railway a variable change redeploys, which is the rollback
// (docs/designs/fm-evaluator-ship-design.md §4). Exact-match "off" on purpose: a
// typo must not silently disable the shipped evaluator.
function resolveEngineOptions(env = process.env) {
  const options = {
    championMetaPath: CHAMPION_META_PATH,
    matchupDataPath: MATCHUP_DATA_PATH,
  };
  if (env.NAVIGATOR_FM !== "off") {
    options.fmWeightsPath = FM_WEIGHTS_PATH;
  }
  return options;
}

// Engine.create is synchronous and parses JSON files at construction time.
// Eager initialization keeps the first compute() call cold-cache-free.
const engineOptions = resolveEngineOptions();
const engine = Engine.create(engineOptions);
console.log(
  `[navigator] fm: ${engine.fmStatus()}${!("fmWeightsPath" in engineOptions) ? " (NAVIGATOR_FM=off)" : ""}`,
);

/**
 * Boot line naming where champion-meta's positions came from (design
 * champion-meta-positions-refresh § 5 / § 8 step 7). The engine parsed the
 * file already; this parses it a second time (126 KB, once per boot) because
 * the napi binding does not expose the `sources` block.
 *
 * formatPositionsSource below is a verbatim CommonJS copy of
 * scripts/champion-positions/derive.mjs::formatPositionsSource (this file is
 * CJS and cannot import the ESM module); the two tests pin the same strings.
 */
function formatPositionsSource(block) {
  if (!block) return "none recorded (Meraki verbatim)";
  const f = block.feasibility;
  const feasibility = f
    ? `${f.bothSides}${f.carriedFrom ? ` (carried from ${f.carriedFrom.generatedAt})` : ""}${f.field ? ` field=${f.field}` : ""}`
    : "unmeasured";
  const fallbackCount = block.fallback ? Object.keys(block.fallback).length : 0;
  const rule = block.rule
    ? ` rule=${block.rule} deciding=${block.decidingPatch}${fallbackCount > 0 ? ` fallback=${fallbackCount}` : ""}`
    : "";
  return `${block.kind} patches=${block.patches.join(",")}${rule} threshold=${block.threshold} generated=${block.generatedAt} feasibility=${feasibility}${block.unmeasuredAtParity ? " [source unmeasured at parity]" : ""}`;
}

function formatPositionsSourceLine(sources) {
  return `[navigator] champion-meta positions: ${formatPositionsSource(sources && sources.positions)}`;
}

function readChampionMetaSources() {
  try {
    return JSON.parse(fs.readFileSync(CHAMPION_META_PATH, "utf-8")).sources;
  } catch (err) {
    console.warn(`[navigator] champion-meta sources unreadable: ${err.message}`);
    return undefined;
  }
}

console.log(formatPositionsSourceLine(readChampionMetaSources()));

// Per-session active token for the αβ supersession path. When a new compute
// is dispatched for a session, the prior token (if any) is cancelled so the
// in-flight Rust compute aborts within ~50ms (Phase 8.3 gate).
const activeTokens = new Map();

// Per-session engine version: the one freshness rule for navigator engine
// work. Every change that makes earlier engine output wrong (a pick, ban,
// undo, forced branch, Start Draft or Next Game slot-0 compute, a pool edit,
// and completing the draft) claims the next version. A job may cancel other
// work, persist a snapshot, or emit progress, a result or a failure only while
// its version is still current: a stale job does nothing. Claiming also
// cancels the running compute, so completion (which claims a version and
// computes nothing) invalidates whatever was still running.
//
// `state` names what the version was claimed for, as "<draftId>:<eventCount>",
// or null when the claimer did not say. Start Draft uses it to see that a
// slot-0 compute for the same draft is already the current job.
const sessionVersions = new Map();

function claimVersion(sessionId, state = null) {
  const version = currentVersion(sessionId) + 1;
  sessionVersions.set(sessionId, { version, state });
  const running = activeTokens.get(sessionId);
  if (running && running.token && !running.token.isCancelled()) {
    running.token.cancel();
  }
  return version;
}

function currentVersion(sessionId) {
  const entry = sessionVersions.get(sessionId);
  return entry ? entry.version : 0;
}

function currentVersionState(sessionId) {
  const entry = sessionVersions.get(sessionId);
  return entry ? entry.state : null;
}

function isCurrentVersion(sessionId, version) {
  return currentVersion(sessionId) === version;
}

function decodeEngineError(err) {
  try {
    return JSON.parse(err.message);
  } catch {
    return { code: "engine.internal", message: String(err && err.message), path: [] };
  }
}

function isRealDraftEvent(event) {
  return event && (event.event_type === "ban" || event.event_type === "pick");
}

function sortEvents(events) {
  return [...(Array.isArray(events) ? events : [])].sort((a, b) => {
    const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (aTime !== bTime) return aTime - bTime;
    if (typeof a.slot === "number" && typeof b.slot === "number" && a.slot !== b.slot) {
      return a.slot - b.slot;
    }
    if (a.id && b.id) return String(a.id).localeCompare(String(b.id));
    return 0;
  });
}

// Maps the JS-side pool shape (lowercase keys, "mid" instead of "middle") to
// the protocol's display map (uppercase keys, "MIDDLE"). Cross-game-excluded
// champions are filtered out of both display and search.
function toProtocolTeamPool(pool, excluded) {
  const isExcluded = (id) => excluded.has(id);
  const display = pool.display || {};
  const filterArr = (arr) => (Array.isArray(arr) ? arr.filter((id) => !isExcluded(id)) : []);
  return {
    display: {
      TOP: filterArr(display.top),
      JUNGLE: filterArr(display.jungle),
      MIDDLE: filterArr(display.mid),
      ADC: filterArr(display.adc),
      SUPPORT: filterArr(display.support),
    },
    search: filterArr(pool.search),
  };
}

const EMPTY_POOL = {
  display: { top: [], jungle: [], mid: [], adc: [], support: [] },
  search: [],
};

async function buildEngineRequest(session, events, exclusions, forcedBranches = []) {
  const orderedEvents = sortEvents(events);
  const realEvents = orderedEvents.filter(isRealDraftEvent);
  const bans = [];
  const picks = [];
  for (const event of realEvents) {
    const normalized = {
      championId: event.champion_id,
      side: event.side,
      slot: event.slot,
    };
    if (event.event_type === "ban") {
      bans.push(normalized);
    } else {
      picks.push(normalized);
    }
  }

  const turnIndex = realEvents.length;
  const turn = currentTurn(realEvents.length);
  if (!turn) {
    throw new Error("Cannot compute navigator snapshot: draft is complete");
  }

  const excluded = new Set(exclusions || []);
  const blue = toProtocolTeamPool(session.blue_pool || EMPTY_POOL, excluded);
  const red = toProtocolTeamPool(session.red_pool || EMPTY_POOL, excluded);

  const request = {
    protocolVersion: "1.1.0",
    draftState: {
      format: "standard",
      bans,
      picks,
      currentPhase: turn.phase,
      currentSlot: turnIndex,
      currentSide: turn.side,
    },
    pools: {
      ourSide: session.our_side === "red" ? "red" : "blue",
      blue,
      red,
      crossGameExclusions: Array.from(excluded),
    },
    opponentModel: { type: "meta", weights: {} },
    playerModel: {
      championTiers: { core: [], playable: [], emergency: [] },
      weights: {},
    },
    config: {
      search: {
        branchWidth: SEARCH_BRANCH_WIDTH,
        pairBranchWidth: 500,
        singlePairTopK: SEARCH_SINGLE_PAIR_TOP_K,
        maxDepth: targetDepthForSlot(turnIndex),
        broadDepth: 8,
        extensionTurnThreshold: 8,
        latencyBudgetMs: AB_COMPUTE_BUDGET_MS,
      },
      weights: {
        phaseWeights: DEFAULT_PHASE_WEIGHTS,
        penalties: { outOfRole: 0.25, outOfPool: 0.75 },
        synergyMultiplier: 1.0,
        counterMultiplier: 1.0,
        flexRetentionWeight: 1.0,
        revealCostWeight: 1.0,
      },
      profile: "firstpick-default-v1",
      forcedBranches,
    },
  };

  return request;
}

function getLastEventId(events) {
  const ordered = sortEvents(events);
  return ordered.length > 0 ? ordered[ordered.length - 1].id : null;
}

// Pure transformation: returns the in-memory wire shape used by the αβ
// one-shot persistence path. No DB write. id/createdAt/updatedAt are nulled
// out here and filled in by persistSnapshot.
function shapeSnapshot(navigatorDraftId, lastEventId, response) {
  return {
    source: "persisted",
    id: null,
    navigator_draft_id: navigatorDraftId,
    after_event_id: lastEventId,
    tree: response.tree,
    scenarios: response.scenarios,
    meta: response.meta,
    createdAt: null,
    updatedAt: null,
  };
}

// Persists a shaped snapshot via the NavigatorSnapshot model and merges the
// row's id/createdAt/updatedAt into the returned wire shape.
async function persistSnapshot(shaped) {
  const row = await NavigatorSnapshot.create({
    navigator_draft_id: shaped.navigator_draft_id,
    after_event_id: shaped.after_event_id,
    pruned_tree: shaped.tree,
    scenarios: shaped.scenarios,
    compute_meta: shaped.meta,
  });
  return {
    ...shaped,
    source: "persisted",
    id: row.id,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Composition kept for existing callers (computeForDraft). T10's partial-emit
// path will use shapeSnapshot directly without persisting.
async function storeSnapshot(navigatorDraft, lastEventId, response) {
  return persistSnapshot(shapeSnapshot(navigatorDraft.id, lastEventId, response));
}

function assertProtocolMajor(version) {
  const major = parseInt(String(version || "0").split(".")[0], 10);
  if (!Number.isFinite(major) || major !== EXPECTED_PROTOCOL_MAJOR) {
    throw new Error(
      `engine/backend protocol mismatch: engine returned "${version}", backend expects "${EXPECTED_PROTOCOL_MAJOR}.x"`,
    );
  }
}

// Cancel any prior in-flight compute for this session so the Rust engine
// aborts (≤50ms via Phase 8.3 gate). The new compute then dispatches.
function supersedePriorCompute(sessionId) {
  const priorToken = activeTokens.get(sessionId);
  if (priorToken && priorToken.token && !priorToken.token.isCancelled()) {
    priorToken.token.cancel();
  }
}

// Streaming (design § 3): forwards the engine's progress strings to the
// caller's consumer while `isCurrent()` still says this compute owns the
// session — a superseded compute's late partials and heartbeats are dropped
// here, before any socket work. A consumer that throws must not kill the
// compute, so it is caught and logged. Returns undefined when there is no
// consumer so the engine spawns no ticker at all.
//
// Final review #3 (design § 3): a partial's `response.protocolVersion` is
// checked here, same as the final's, so a major mismatch never reaches the
// consumer (and never gets broadcast) — a mismatched partial is dropped with
// one console.warn. Heartbeats carry no protocolVersion and are unaffected.
// The check is a pure function of the message, so the forwarder stays pure.
function makeProgressForwarder(isCurrent, onProgress) {
  if (typeof onProgress !== "function") return undefined;
  return (raw) => {
    if (!isCurrent()) return;
    let message;
    try {
      message = JSON.parse(raw);
    } catch (err) {
      console.warn(`[nav] progress message is not JSON: ${err.message}`);
      return;
    }
    if (message.kind === "partial") {
      try {
        assertProtocolMajor(message.response.protocolVersion);
      } catch (err) {
        console.warn(`[nav] dropping partial: ${err.message}`);
        return;
      }
    }
    try {
      onProgress(message);
    } catch (err) {
      console.warn(`[nav] onProgress consumer threw: ${err.message}`);
    }
  };
}

async function computeForDraft(navigatorDraft, session, events, version, io, options = {}) {
  if (!navigatorDraft || !navigatorDraft.id) {
    throw new Error("navigatorDraft.id is required");
  }
  if (!session) {
    throw new Error("session is required");
  }
  if (typeof version !== "number") {
    throw new Error("version is required");
  }
  return computeForDraftAB(navigatorDraft, session, events, version, io, options);
}

// What a job returns once a newer version has replaced it: the caller drops
// it silently, as it does a cancelled compute.
function supersededResult(version) {
  return { version, snapshot: null, cancelled: true };
}

async function computeForDraftAB(navigatorDraft, session, events, version, io, options = {}) {
  void io;
  const exclusions = await getCrossGameExclusions(session, navigatorDraft);
  const request = await buildEngineRequest(
    session,
    events,
    exclusions,
    options.forcedBranches || [],
  );
  const lastEventId = getLastEventId(events);

  // A newer version was claimed while this job loaded its exclusions: it
  // must not cancel the newer job's compute below. The check, the cancel and
  // the token set run in one synchronous step, so no claim can land between
  // them. (Claiming a version already cancelled any older running compute;
  // the supersede here is a backstop.)
  if (!isCurrentVersion(session.id, version)) {
    return supersededResult(version);
  }
  supersedePriorCompute(session.id);
  const token = new CancelToken();
  activeTokens.set(session.id, { version, token });

  let responseJson;
  const recorder = makePartialRecorder(MAX_RESPONSE_BYTES);
  try {
    const progress = makeProgressForwarder(
      () => isCurrentVersion(session.id, version),
      options.onProgress,
    );
    // Always attached: the byte cap needs the partials even with no consumer.
    // Over-cap partials are not streamed to the room either.
    const forward = (raw) => {
      recorder.onRaw(raw);
      if (progress && !isOversizedPartial(raw, MAX_RESPONSE_BYTES)) progress(raw);
    };
    responseJson = await engine.compute(JSON.stringify(request), token, forward);
  } catch (err) {
    const decoded = decodeEngineError(err);
    if (decoded.code === "engine.cancelled" || !isCurrentVersion(session.id, version)) {
      // Supersession-driven cancel, or any failure of a superseded job —
      // swallow silently. The newer version owns the result. No DB write.
      return supersededResult(version);
    }
    // engine.timeout / engine.invalid_input / engine.internal: surface to caller.
    const error = new Error(decoded.message || "engine error");
    error.code = decoded.code || "engine.internal";
    error.path = decoded.path || [];
    throw error;
  } finally {
    // Clean up the active-token slot only if we still own it (avoid clobbering
    // a newer compute's token that already replaced ours).
    const current = activeTokens.get(session.id);
    if (current && current.version === version) {
      activeTokens.delete(session.id);
    }
  }

  const response = capResponse(responseJson, recorder, MAX_RESPONSE_BYTES, token.isCancelled());
  assertProtocolMajor(response.protocolVersion);

  // Snapshot policy (spec § Node ↔ Rust Boundary "Timeout partial snapshot
  // persistence" + "No snapshot writes for cancelled jobs"):
  //   meta.cancelled === true  → swallow (no broadcast, no persist)
  //   otherwise                → broadcast + persist (including timeout-with-partial)
  if (response.meta && response.meta.cancelled === true) {
    return { version, snapshot: null, partial: response };
  }
  if (!isCurrentVersion(session.id, version)) {
    return supersededResult(version);
  }

  const snapshot = await storeSnapshot(navigatorDraft, lastEventId, response);
  return { version, snapshot };
}

function getEngineStatus() {
  return { activeSessions: activeTokens.size };
}

async function shutdownEngine() {
  for (const { token } of activeTokens.values()) {
    if (token && !token.isCancelled()) token.cancel();
  }
  activeTokens.clear();
}

module.exports = {
  computeForDraft,
  claimVersion,
  currentVersion,
  currentVersionState,
  isCurrentVersion,
  buildEngineRequest,
  targetDepthForSlot,
  makePartialRecorder,
  isOversizedPartial,
  capResponse,
  MAX_RESPONSE_BYTES,
  getEngineStatus,
  shutdownEngine,
  shapeSnapshot,
  persistSnapshot,
  getLastEventId,
  resolveEngineOptions,
  formatPositionsSourceLine,
  makeProgressForwarder,
  FM_WEIGHTS_PATH,
};
