import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { splitStatements } from "./db.mjs";

// migrate() sends these one at a time outside a transaction; anything that
// isn't an idempotent CONCURRENTLY build would lock or fail on the live table.
test("indexes.sql is only idempotent CONCURRENTLY statements", async () => {
  const statements = splitStatements(
    await readFile(new URL("./indexes.sql", import.meta.url), "utf8"),
  );
  assert.equal(statements.length, 3);
  for (const s of statements)
    assert.match(s, /^CREATE INDEX CONCURRENTLY IF NOT EXISTS \w+\s+ON matches/);
});

test("splitStatements drops comments and empty statements", () => {
  assert.deepEqual(splitStatements("-- a; b\nSELECT 1; -- c\n\nSELECT 2;\n"), [
    "SELECT 1",
    "SELECT 2",
  ]);
});
