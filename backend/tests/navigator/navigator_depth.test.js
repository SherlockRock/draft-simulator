import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// The production request (buildEngineRequest) through the real engine, on
// every slot of a draft with 6 champions per role per side. Pins the
// structural depth rule against what origin/main reached under its old 5 s
// budget with maxDepth 8, and the response byte cap.
const require = createRequire(import.meta.url);
const { Engine, CancelToken } = require("@draft-sim/engine-node");
const {
  buildEngineRequest,
  targetDepthForSlot,
  MAX_RESPONSE_BYTES,
  FM_WEIGHTS_PATH,
} = require("../../services/navigatorEngine");
const { getTurn } = require("../../utils/navigatorTurns");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CHAMP_META = path.join(REPO_ROOT, "data/compiled/champion-meta.json");
const MATCHUP = path.join(REPO_ROOT, "data/compiled/matchup-data.json");

// Deepest depthReached origin/main returned per slot for these fixtures,
// over four sweeps with latencyBudgetMs 5000 and maxDepth 8 on a shared
// 4-core box (slots 18-19 ran to depth 8; the tree is the whole draft).
const ORIGIN_MAIN_DEPTH = [5, 5, 4, 4, 3, 3, 2, 1, 3, 2, 4, 4, 4, 4, 3, 2, 2, 2, 8, 8];

const PER_ROLE = 6;
const ROLES = [
  ["TOP", "top"],
  ["JUNGLE", "jungle"],
  ["MIDDLE", "mid"],
  ["BOTTOM", "adc"],
  ["SUPPORT", "support"],
];

function fixtureSession() {
  const champions = JSON.parse(fs.readFileSync(CHAMP_META, "utf-8")).champions;
  const byRole = {};
  for (const [position] of ROLES) {
    byRole[position] = Object.keys(champions).filter(
      (id) => champions[id].positions[0] === position,
    );
  }
  const pool = (offset) => {
    const display = {};
    const search = [];
    for (const [position, key] of ROLES) {
      display[key] = byRole[position].slice(offset, offset + PER_ROLE);
      search.push(...display[key]);
    }
    return { display, search };
  };
  const blue = pool(0);
  const red = pool(PER_ROLE);
  const inPools = new Set([...blue.search, ...red.search]);
  const outside = Object.keys(champions).filter((id) => !inPools.has(id));
  return { session: { id: "s1", our_side: "blue", blue_pool: blue, red_pool: red }, outside };
}

function eventsBefore(slot, session, outside) {
  const events = [];
  const picked = { blue: 0, red: 0 };
  let ban = 0;
  for (let i = 0; i < slot; i++) {
    const turn = getTurn(i);
    let championId;
    if (turn.type === "ban") {
      championId = outside[ban++];
    } else {
      const pool = turn.side === "blue" ? session.blue_pool : session.red_pool;
      championId = pool.display[ROLES[picked[turn.side]++][1]][0];
    }
    events.push({
      id: `e${i}`,
      event_type: turn.type,
      champion_id: championId,
      side: turn.side,
      slot: i,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
    });
  }
  return events;
}

let engine;
beforeAll(() => {
  engine = Engine.create({
    championMetaPath: CHAMP_META,
    matchupDataPath: MATCHUP,
    fmWeightsPath: FM_WEIGHTS_PATH,
  });
});

describe("targetDepthForSlot", () => {
  it("is at least origin/main's deepest 5 s depth on every slot", () => {
    for (let slot = 0; slot < 20; slot++) {
      expect(targetDepthForSlot(slot)).toBeGreaterThanOrEqual(Math.min(ORIGIN_MAIN_DEPTH[slot], 8));
    }
  });

  it("keeps pair-start slots at the engine's depth-2 floor", () => {
    for (const slot of [7, 9, 17]) {
      expect(targetDepthForSlot(slot)).toBeGreaterThanOrEqual(2);
    }
  });

  it("derives from the search widths, not from a per-slot table", () => {
    // A wider pair ply spends the leaf budget (branchWidth^5) sooner.
    expect(targetDepthForSlot(6, 5, 32)).toBe(2);
    expect(targetDepthForSlot(6, 5, 1000)).toBe(1);
    expect(targetDepthForSlot(0, 5, 32)).toBe(5);
  });
});

describe("structural depth through the engine (production request)", () => {
  it(
    "reaches at least origin/main's depth, completes, and stays under the byte cap on every slot",
    async () => {
      const { session, outside } = fixtureSession();
      for (let slot = 0; slot < 20; slot++) {
        const request = await buildEngineRequest(session, eventsBefore(slot, session, outside), []);
        expect(request.config.search.maxDepth).toBe(targetDepthForSlot(slot));
        // A generous budget so the assertion is about the depth rule, not this
        // machine's speed; production keeps 5000 ms as the ceiling.
        request.config.search.latencyBudgetMs = 120000;
        const raw = await engine.compute(JSON.stringify(request), new CancelToken());
        const response = JSON.parse(raw);
        expect(response.meta.budgetHit, `slot ${slot}`).toBe(false);
        expect(response.meta.depthReached, `slot ${slot}`).toBeGreaterThanOrEqual(
          ORIGIN_MAIN_DEPTH[slot],
        );
        expect(raw.length, `slot ${slot}`).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
      }
    },
    300000,
  );
});
