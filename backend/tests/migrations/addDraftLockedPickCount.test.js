import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const migration = require("../../migrations/20261228120000-add-draft-locked-pick-count");
const { createRecordingQueryInterface } = require("./recordingQueryInterface");

describe("add-draft-locked-pick-count migration", () => {
  it("up adds a non-null integer column defaulting to 0", async () => {
    const fake = createRecordingQueryInterface();
    await migration.up(fake.queryInterface, fake.Sequelize);
    expect(fake.calls).toHaveLength(1);
    const [{ method, args }] = fake.calls;
    expect(method).toBe("addColumn");
    expect(args[0]).toBe("Drafts");
    expect(args[1]).toBe("lockedPickCount");
    expect(args[2].type.key).toBe("INTEGER");
    expect(args[2].allowNull).toBe(false);
    expect(args[2].defaultValue).toBe(0);
  });

  it("down removes it", async () => {
    const fake = createRecordingQueryInterface();
    await migration.down(fake.queryInterface, fake.Sequelize);
    expect(fake.calls).toEqual([
      { method: "removeColumn", args: ["Drafts", "lockedPickCount"] },
    ]);
  });
});
