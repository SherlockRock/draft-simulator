import { test } from "node:test";
import assert from "node:assert/strict";
import { renderDashboard, runLoop } from "./dashboard.mjs";

const region = (over = {}) => ({
  summoners: 27000,
  summonersErrored: 3,
  matches: { pending: 4000, fetched: 1200, skipped: 40, failed: 2 },
  fetchedLast24h: 1200,
  fetchedLastHour: 700,
  patchMix: [
    { patch: "16.15", count: 400 },
    { patch: "16.16", count: 800 },
  ],
  likelyKeyExpired: false,
  ...over,
});

const status = (overrides = {}) => ({
  generatedAt: "2026-08-22T22:30:00.000Z",
  regions: {
    na1: region(),
    euw1: region({ matches: { pending: 900, fetched: 300, skipped: 8, failed: 0 } }),
    kr: region(overrides.kr ?? {}),
  },
});

// Strip ANSI escapes so assertions read the visible text.
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("renderDashboard shows every region with its counts and rates", () => {
  const out = plain(renderDashboard(status(), { now: Date.parse("2026-08-22T22:30:05Z") }));
  for (const name of ["na1", "euw1", "kr"]) assert.ok(out.includes(name), `missing ${name}`);
  assert.match(out, /4[,.]?000/); // na1 pending
  assert.match(out, /700\/h/); // hourly rate
  assert.match(out, /16\.16/); // patch mix
  assert.ok(out.includes("FIRST PICK"), "missing title");
});

test("renderDashboard shows a healthy key state and totals", () => {
  const out = plain(renderDashboard(status(), { now: Date.now() }));
  assert.match(out, /KEY OK/);
  assert.match(out, /2[,.]?700/); // total fetched 1200+300+1200
});

test("renderDashboard flags a stalled region loudly", () => {
  const out = plain(
    renderDashboard(status({ kr: { likelyKeyExpired: true } }), { now: Date.now() }),
  );
  assert.match(out, /KEY EXPIRED|STALLED/);
});

test("renderDashboard labels how old the cached counts are", () => {
  const now = Date.parse("2026-08-22T22:30:42Z");
  const out = plain(renderDashboard({ ...status(), countsAt: "2026-08-22T22:30:00.000Z" }, { now }));
  assert.match(out, /counts 42s old/);
  assert.doesNotMatch(plain(renderDashboard(status(), { now })), /counts .*old/);
});

// Manual scheduler: records pending timers so a test decides when they fire.
const fakeTimers = () => {
  const pending = [];
  return {
    pending,
    schedule: (fn, ms) => {
      const t = { fn, ms };
      pending.push(t);
      return t;
    },
    cancel: (t) => {
      const i = pending.indexOf(t);
      if (i >= 0) pending.splice(i, 1);
    },
    fire: () => pending.shift().fn(),
  };
};
const settle = () => new Promise((r) => setImmediate(r));

test("runLoop schedules the next run only after the current one settles", async () => {
  const timers = fakeTimers();
  let running = 0;
  let maxRunning = 0;
  let runs = 0;
  let finish;
  const task = () => {
    runs++;
    running++;
    maxRunning = Math.max(maxRunning, running);
    return new Promise((r) => {
      finish = () => {
        running--;
        r();
      };
    });
  };
  const stop = runLoop(task, 5000, timers);
  assert.equal(runs, 1);
  // A slow run: no timer exists while it is in flight, so nothing can stack.
  await settle();
  assert.equal(timers.pending.length, 0);
  finish();
  await settle();
  assert.equal(timers.pending.length, 1);
  assert.equal(timers.pending[0].ms, 5000);
  timers.fire();
  assert.equal(runs, 2);
  assert.equal(timers.pending.length, 0);
  finish();
  await settle();
  assert.equal(timers.pending.length, 1);
  assert.equal(maxRunning, 1);
  stop();
  assert.equal(timers.pending.length, 0);
});

test("runLoop keeps one timer going when runs reject (DB gone)", async () => {
  const timers = fakeTimers();
  let runs = 0;
  runLoop(
    async () => {
      runs++;
      throw new Error("connect ECONNREFUSED");
    },
    5000,
    timers,
  );
  for (let i = 0; i < 5; i++) {
    await settle();
    assert.equal(timers.pending.length, 1, "exactly one timer after each failed run");
    timers.fire();
  }
  assert.equal(runs, 6);
});

test("runLoop stopped mid-run schedules nothing more", async () => {
  const timers = fakeTimers();
  let finish;
  const stop = runLoop(() => new Promise((r) => (finish = r)), 5000, timers);
  stop();
  finish();
  await settle();
  assert.equal(timers.pending.length, 0);
});
