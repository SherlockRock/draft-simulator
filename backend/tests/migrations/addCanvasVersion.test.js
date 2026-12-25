import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const migration = require("../../migrations/20261225120000-add-canvas-version");
const { createRecordingQueryInterface, callsTo, rawSql } = require("./recordingQueryInterface");

const lockTimeoutError = () =>
  Object.assign(new Error("canceling statement due to lock timeout"), {
    original: { code: "55P03" },
  });

describe("20261225120000-add-canvas-version", () => {
  it("adds the column inside a transaction that sets a short lock_timeout first", async () => {
    const { queryInterface, calls, transaction, Sequelize } = createRecordingQueryInterface();
    await migration.up(queryInterface, Sequelize);

    const methods = calls.map((call) => call.method);
    expect(methods).toEqual([
      "transaction:begin",
      "query",
      "addColumn",
      "transaction:commit",
    ]);
    expect(rawSql(calls)).toEqual([`SET LOCAL lock_timeout = '${migration.LOCK_TIMEOUT_MS}ms'`]);
    expect(callsTo(calls, "query")[0].args[1]).toEqual({ transaction });

    const [table, column, spec, options] = callsTo(calls, "addColumn")[0].args;
    expect([table, column]).toEqual(["Canvases", "version"]);
    expect(spec).toMatchObject({ allowNull: false, defaultValue: 0 });
    expect(options).toEqual({ transaction });
  });

  it("retries a lock timeout, then succeeds", async () => {
    const { queryInterface, calls, Sequelize } = createRecordingQueryInterface();
    let failures = 1;
    const addColumn = queryInterface.addColumn;
    queryInterface.addColumn = async (...args) => {
      if (failures-- > 0) throw lockTimeoutError();
      return addColumn(...args);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await migration.up(queryInterface, Sequelize, { retryDelayMs: 0 });
    warn.mockRestore();

    expect(callsTo(calls, "transaction:rollback")).toHaveLength(1);
    expect(callsTo(calls, "transaction:commit")).toHaveLength(1);
    expect(callsTo(calls, "addColumn")).toHaveLength(1);
  });

  it("fails the migration instead of waiting forever when the lock never frees", async () => {
    const { queryInterface, calls, Sequelize } = createRecordingQueryInterface();
    queryInterface.addColumn = async () => {
      throw lockTimeoutError();
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      migration.up(queryInterface, Sequelize, { retryDelayMs: 0, attempts: 3 }),
    ).rejects.toThrow(/lock timeout/);
    warn.mockRestore();
    expect(callsTo(calls, "transaction:begin")).toHaveLength(3);
  });

  it("does not retry other errors", async () => {
    const { queryInterface, calls, Sequelize } = createRecordingQueryInterface();
    queryInterface.addColumn = async () => {
      throw new Error("column already exists");
    };
    await expect(migration.up(queryInterface, Sequelize, { retryDelayMs: 0 })).rejects.toThrow(
      /already exists/,
    );
    expect(callsTo(calls, "transaction:begin")).toHaveLength(1);
  });

  it("down removes the column under the same lock_timeout", async () => {
    const { queryInterface, calls, Sequelize } = createRecordingQueryInterface();
    await migration.down(queryInterface, Sequelize);
    expect(rawSql(calls)[0]).toMatch(/^SET LOCAL lock_timeout/);
    expect(callsTo(calls, "removeColumn")[0].args.slice(0, 2)).toEqual(["Canvases", "version"]);
  });

  it("every migration has its own timestamp (the runner orders by filename)", () => {
    const dir = fileURLToPath(new URL("../../migrations/", import.meta.url));
    const stamps = readdirSync(dir)
      .filter((name) => name.endsWith(".js"))
      .map((name) => name.split("-")[0]);
    const duplicates = stamps.filter((stamp, i) => stamps.indexOf(stamp) !== i);
    expect(duplicates).toEqual([]);
  });
});
