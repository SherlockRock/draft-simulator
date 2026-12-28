import { describe, expect, it, vi } from "vitest";
import { createVersionedResponseApplier } from "./canvasResponseVersions";
import { createCanvasVersionGate } from "./canvasVersionGate";

// The editor's own rename responses: a late, older response must not put the
// older name back, whether a canvas view (with its gate) is mounted or not.
describe("versioned REST responses", () => {
    it("without a canvas view: two responses in reverse order end at the newer", () => {
        const applier = createVersionedResponseApplier();
        let name = "start";
        applier.apply("c1", 2, () => (name = "second"));
        applier.apply("c1", 1, () => (name = "first"));
        expect(name).toBe("second");
    });

    it("counts versions per canvas", () => {
        const applier = createVersionedResponseApplier();
        const applied: string[] = [];
        applier.apply("c1", 5, () => applied.push("c1@5"));
        applier.apply("c2", 1, () => applied.push("c2@1"));
        expect(applied).toEqual(["c1@5", "c2@1"]);
    });

    it("applies a response from a backend that sends no version", () => {
        const applier = createVersionedResponseApplier();
        const apply = vi.fn();
        applier.apply("c1", undefined, apply);
        applier.apply("c1", undefined, apply);
        expect(apply).toHaveBeenCalledTimes(2);
    });

    describe("with the canvas view's gate as the sink", () => {
        function mounted() {
            const gate = createCanvasVersionGate({ refetch: async () => null });
            const applier = createVersionedResponseApplier();
            applier.setSink((_canvasId, version, apply) =>
                gate.offer(version, "delta", apply)
            );
            const state = { name: "Board", description: "old" };
            const meta = (version: number, patch: Partial<typeof state>) =>
                gate.offer(version, "delta", () => Object.assign(state, patch));
            return { gate, applier, state, meta };
        }

        it("a response older than an applied broadcast is dropped", () => {
            const { gate, applier, state, meta } = mounted();
            gate.reset(0);
            meta(1, { name: "Renamed" }); // broadcast of the first edit
            meta(2, { description: "new" }); // broadcast of the second
            // The first edit's REST response arrives last.
            applier.apply("c1", 1, () =>
                Object.assign(state, { name: "Renamed", description: "old" })
            );
            expect(state).toEqual({ name: "Renamed", description: "new" });
        });

        it("a response ahead of its broadcast waits for the version before it", () => {
            const { gate, applier, state, meta } = mounted();
            gate.reset(0);
            applier.apply("c1", 2, () =>
                Object.assign(state, { name: "Renamed", description: "new" })
            );
            expect(state.description).toBe("old");
            meta(1, { name: "Renamed" });
            expect(state).toEqual({ name: "Renamed", description: "new" });
            // Its own broadcast, arriving now, is a duplicate.
            meta(2, { description: "IGNORED" });
            expect(state.description).toBe("new");
        });

        it("after the view unmounts, responses still never regress", () => {
            const { gate, applier } = mounted();
            gate.reset(2);
            let name = "start";
            applier.apply("c1", 3, () => (name = "three"));
            applier.setSink(null);
            applier.apply("c1", 2, () => (name = "two"));
            expect(name).toBe("three");
        });
    });
});
