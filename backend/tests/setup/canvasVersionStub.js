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
