import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NEEDS_ISOLATION } from "../vitest.isolation";

// The shared vitest project runs files without isolation, so anything that
// changes modules or globals must be classified isolated (vitest.config.ts).
describe("vitest isolation split", () => {
    it.each([
        ['vi.mock("./actions", () => ({}))'],
        ['vi.doMock("./x")'],
        ['vi.stubGlobal("localStorage", store)'],
        ['vi.stubEnv("MODE", "x")'],
        ["// @vitest-environment jsdom"],
        ['Object.defineProperty(globalThis, "localStorage", { value })'],
        ['Object.defineProperty(window, "matchMedia", { value })'],
        ["globalThis.fetch = fakeFetch;"]
    ])("isolates a file containing %s", (source) => {
        expect(NEEDS_ISOLATION.test(source)).toBe(true);
    });

    it.each([
        ['import { x } from "./y"; expect(x).toBe(1);'],
        ["if (globalThis.fetch === undefined) return;"],
        ['vi.spyOn(console, "warn")']
    ])("shares a plain file containing %s", (source) => {
        expect(NEEDS_ISOLATION.test(source)).toBe(false);
    });

    // These two used to install a fake localStorage with a raw defineProperty
    // from the shared project, leaking it into later files on the worker.
    it.each(["localCanvasMutations.test.ts", "localCanvasStore.test.ts"])(
        "keeps %s isolated",
        (file) => {
            const source = readFileSync(join(__dirname, "utils", file), "utf8");
            expect(NEEDS_ISOLATION.test(source)).toBe(true);
        }
    );
});
