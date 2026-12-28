// Route tests run without a database: they stub the models they touch. The
// canvas broadcast version (services/canvasVersion) is a raw UPDATE ...
// RETURNING, which no model stub covers, so every test file gets an in-memory
// counter instead. Patched on the module object (not vi.spyOn) so a test's
// vi.restoreAllMocks() does not put the real query back; a test can still spy
// over it. tests/services/canvasVersion.test.js loads a fresh copy of the
// module to test the real SQL.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const canvasVersion = require("../../services/canvasVersion");
const { Canvas } = require("../../models/Canvas");
const draftPlacements = require("../../services/draftPlacements");

// The Draft row lock (services/draftPlacements) is a FOR UPDATE with nothing
// to assert without a database; the placement read after it stays real, so
// the route tests' CanvasDraft.findAll stubs still drive the fan-out. The
// real-Postgres tests put the real lock back.
draftPlacements.lockDrafts = async () => {};

let next = 0;
canvasVersion.bumpCanvasVersion = async () => {
  next += 1;
  return next;
};
canvasVersion.bumpCanvasVersions = async (canvasIds) => {
  const versions = new Map();
  for (const canvasId of [...new Set(canvasIds)].sort()) {
    next += 1;
    versions.set(canvasId, next);
  }
  return versions;
};
canvasVersion.readCanvasVersion = async () => next;
canvasVersion.readRowRevisions = async () => ({
  picksRevision: 0,
  poolsRevision: 0,
});
// The write runs, then takes the next version, as the real one bumps last
// before commit. When the test has mocked sequelize.transaction, the work runs
// inside the test's transaction (managed: `fn => fn(t)`; unmanaged:
// `mockResolvedValue(t)`, then committed or rolled back here), so assertions
// on `{ transaction: t }`, commit and rollback keep working; otherwise it
// gets a stand-in transaction object (route tests have no database).
const STUB_TRANSACTION = Object.freeze({ canvasVersionStub: true });
const MANAGED = Symbol("managed");
canvasVersion.commitWithCanvasVersion = async (
  _canvasId,
  work,
  readAfterBump,
) => {
  const run = async (transaction) => {
    const result = await work(transaction);
    next += 1;
    const version = next;
    const read = readAfterBump ? await readAfterBump(transaction) : undefined;
    return { [MANAGED]: true, result, version, read };
  };
  const transactionFn = Canvas.sequelize.transaction;
  if (!transactionFn.mock) return run(STUB_TRANSACTION);
  const returned = await transactionFn.call(Canvas.sequelize, run);
  if (returned && returned[MANAGED]) return returned;
  const t = returned ?? STUB_TRANSACTION;
  try {
    const committed = await run(t);
    await t.commit?.();
    return committed;
  } catch (error) {
    await t.rollback?.();
    throw error;
  }
};
