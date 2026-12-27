import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

const require = createRequire(import.meta.url);
const sequelize = require("../../config/database");
const setupAssociations = require("../../models/associations");
const User = require("../../models/User");
const Draft = require("../../models/Draft");
const Pool = require("../../models/Pool");
const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../../models/Canvas");
const {
  exportOwnedCanvases,
} = require("../../services/accountExport");

if (!CanvasDraft.associations.Draft) setupAssociations(sequelize);

/**
 * One canvas with many sibling children. The old export joined drafts,
 * groups, annotations and pools in one query, so this fixture came back as
 * 200 x 40 x 40 x 2 = 640,000 rows and took about a minute and hundreds of
 * MB. Read per table it is 282 rows and well under a second.
 *
 * Needs a real Postgres: RUN_DB_TESTS=1 pnpm vitest run tests/integration
 */
const run = process.env.RUN_DB_TESTS === "1" ? describe : describe.skip;

const DRAFTS = 200;
const GROUPS = 40;
const ANNOTATIONS = 40;
const POOLS = 2;

run("account export with many sibling children", () => {
  const userId = randomUUID();
  const ownerOfShared = randomUUID();
  const canvasId = randomUUID();
  const emptyCanvasId = randomUUID();
  const sharedCanvasId = randomUUID();
  let poolIds = [];
  let draftIds = [];

  beforeAll(async () => {
    await User.bulkCreate([
      { id: userId, name: "export-test", email: `export-${userId}@example.invalid` },
      { id: ownerOfShared, name: "export-owner", email: `export-${ownerOfShared}@example.invalid` },
    ]);
    await Canvas.bulkCreate([
      { id: canvasId, name: "big" },
      { id: emptyCanvasId, name: "empty" },
      { id: sharedCanvasId, name: "shared with me" },
    ]);
    await UserCanvas.bulkCreate([
      { user_id: userId, canvas_id: canvasId, permissions: "admin" },
      { user_id: userId, canvas_id: emptyCanvasId, permissions: "admin" },
      { user_id: ownerOfShared, canvas_id: sharedCanvasId, permissions: "admin" },
      // Not the user's: a view share must not be exported.
      { user_id: userId, canvas_id: sharedCanvasId, permissions: "view" },
    ]);
    const groups = await CanvasGroup.bulkCreate(
      Array.from({ length: GROUPS }, (_, i) => ({
        canvas_id: canvasId,
        name: `g${i}`,
        type: "custom",
      })),
      { returning: true },
    );
    const drafts = await Draft.bulkCreate(
      Array.from({ length: DRAFTS }, (_, i) => ({ name: `d${i}`, owner_id: userId })),
      { returning: true },
    );
    draftIds = drafts.map((d) => d.id);
    await CanvasDraft.bulkCreate(
      drafts.map((d, i) => ({
        canvas_id: canvasId,
        draft_id: d.id,
        group_id: i % 2 ? groups[i % GROUPS].id : null,
      })),
    );
    await CanvasAnnotation.bulkCreate(
      Array.from({ length: ANNOTATIONS }, (_, i) => ({
        canvas_id: canvasId,
        text: `note ${i}`,
      })),
    );
    const pools = await Pool.bulkCreate(
      Array.from({ length: POOLS }, (_, i) => ({ name: `pool ${i}` })),
      { returning: true },
    );
    poolIds = pools.map((p) => p.id);
    await CanvasPoolPlacement.bulkCreate(
      pools.map((p) => ({ canvas_id: canvasId, pool_id: p.id })),
    );
  }, 60000);

  afterAll(async () => {
    const canvasIds = [canvasId, emptyCanvasId, sharedCanvasId];
    await CanvasPoolPlacement.destroy({ where: { canvas_id: canvasIds } });
    await Pool.destroy({ where: { id: poolIds } });
    await CanvasAnnotation.destroy({ where: { canvas_id: canvasIds } });
    await CanvasDraft.destroy({ where: { canvas_id: canvasIds } });
    await Draft.destroy({ where: { id: draftIds } });
    await CanvasGroup.destroy({ where: { canvas_id: canvasIds } });
    await UserCanvas.destroy({ where: { canvas_id: canvasIds } });
    await Canvas.destroy({ where: { id: canvasIds } });
    await User.destroy({ where: { id: [userId, ownerOfShared] } });
    await sequelize.close();
  });

  it("exports every child once, quickly", async () => {
    const started = Date.now();
    const canvases = await exportOwnedCanvases(userId);
    const elapsed = Date.now() - started;

    const byId = new Map(canvases.map((c) => [c.id, c]));
    expect([...byId.keys()].sort()).toEqual([canvasId, emptyCanvasId].sort());

    const big = byId.get(canvasId);
    expect(big.drafts).toHaveLength(DRAFTS);
    expect(new Set(big.drafts.map((d) => d.id)).size).toBe(DRAFTS);
    expect(big.groups).toHaveLength(GROUPS);
    expect(big.annotations).toHaveLength(ANNOTATIONS);
    expect(big.pools).toHaveLength(POOLS);
    expect(big.drafts.filter((d) => d.group_id === null)).toHaveLength(DRAFTS / 2);

    expect(byId.get(emptyCanvasId)).toMatchObject({
      drafts: [],
      groups: [],
      annotations: [],
      pools: [],
    });

    // The cartesian version took tens of seconds here; leave generous room
    // for a loaded CI box.
    expect(elapsed).toBeLessThan(5000);
  });
});
