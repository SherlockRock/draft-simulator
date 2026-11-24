import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const migration = require("../../migrations/20261115120100-add-draft-lanes");
const { createRecordingQueryInterface, callsTo } = require("./recordingQueryInterface");

describe("add-draft-lanes migration", () => {
  for (const direction of ["up", "down"]) {
    it(direction + " uses one transaction for both columns", async () => {
      const fake = createRecordingQueryInterface();
      await migration[direction](fake.queryInterface, fake.Sequelize);
      expect(fake.calls[0].method).toBe("transaction:begin");
      expect(fake.calls.at(-1).method).toBe("transaction:commit");
      expect(callsTo(fake.calls, "transaction:begin")).toHaveLength(1);
      const work = fake.calls.filter((call) => !call.method.startsWith("transaction:"));
      expect(work).toHaveLength(2);
      for (const call of work) {
        expect(call.args[0]).toBe("Drafts");
        expect(call.args.at(-1).transaction).toBe(fake.transaction);
        expect(call.method).toBe(direction === "up" ? "addColumn" : "removeColumn");
      }
      expect(work.map((call) => call.args[1]).sort()).toEqual(["lanes", "lanesEdited"]);
      if (direction === "up") {
        const columns = Object.fromEntries(work.map((call) => [call.args[1], call.args[2]]));
        expect(columns.lanes.type.key).toBe("JSONB");
        expect(columns.lanes.allowNull).toBe(true);
        expect(columns.lanesEdited.type.key).toBe("BOOLEAN");
        expect(columns.lanesEdited.allowNull).toBe(false);
        expect(columns.lanesEdited.defaultValue).toBe(false);
      }
    });
  }
});
