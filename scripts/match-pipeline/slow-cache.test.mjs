import { test } from "node:test";
import assert from "node:assert/strict";
import { createSlowCache } from "./status.mjs";

test("createSlowCache reuses a value within the TTL and reloads after it", async () => {
  let clock = 0;
  let loads = 0;
  const cache = createSlowCache({ ttlMs: 60_000, now: () => clock });
  const load = async () => ++loads;
  assert.deepEqual(await cache.get("na1", load), { at: 0, value: 1 });
  clock = 59_999;
  assert.deepEqual(await cache.get("na1", load), { at: 0, value: 1 });
  clock = 60_000;
  assert.deepEqual(await cache.get("na1", load), { at: 60_000, value: 2 });
  assert.equal(loads, 2);
});

test("createSlowCache keys are independent", async () => {
  const cache = createSlowCache({ now: () => 0 });
  assert.equal((await cache.get("na1", async () => "a")).value, "a");
  assert.equal((await cache.get("kr", async () => "b")).value, "b");
  assert.equal((await cache.get("na1", async () => "c")).value, "a");
});

test("createSlowCache does not cache a failed load", async () => {
  const cache = createSlowCache({ now: () => 0 });
  await assert.rejects(
    cache.get("na1", async () => {
      throw new Error("connection terminated");
    }),
  );
  assert.equal((await cache.get("na1", async () => "ok")).value, "ok");
});
