// Most test files are plain node unit tests whose imports never change between
// files, so re-importing the whole module graph per file (vitest's default
// isolation) was ~60% of the suite's CPU. Those run in one "shared" project
// with isolate: false. Any file that swaps modules or globals (vi.mock,
// vi.doMock, vi.stubGlobal, vi.stubEnv) or opts into jsdom keeps full
// isolation, because a mock registered in one file would otherwise leak into
// the next file on the same worker. The split is computed from file contents,
// so a new test that starts mocking moves to the isolated project by itself.
// Raw writes to globals (defineProperty on globalThis/window, globalThis.x =)
// count too: they outlive the file just like vi.stubGlobal.
export const NEEDS_ISOLATION =
    /\bvi\.(?:do)?[mM]ock\(|\bvi\.stub(?:Global|Env)\(|@vitest-environment|\bObject\.defineProperty\(\s*(?:globalThis|window)\b|\bglobalThis\.[A-Za-z_$][\w$]*\s*=[^=]/;
