import { describe, expect, it } from "vitest";
import { stepCanvasBoard, type CanvasBoardState } from "./canvasBoardLoad";
import { createCanvasVersionGate } from "./canvasVersionGate";

/** Drive the effect the way Canvas.tsx does, against the real gate. */
function view() {
    const gate = createCanvasVersionGate({ refetch: async () => null });
    let state: CanvasBoardState = { gateBoardId: null, loadedId: null };
    const seeds: string[] = [];
    const run = (
        currentId: string,
        data?: { id: string; version: number },
        ready = true
    ) => {
        const step = stepCanvasBoard(state, { currentId, dataId: data?.id, ready });
        state = step.state;
        if (step.forget) gate.forget();
        if (step.seed && data) {
            seeds.push(`${data.id}@${data.version}`);
            gate.reset(data.version);
        }
    };
    const applied: number[] = [];
    const deliver = (version: number) =>
        gate.offer(version, "delta", () => applied.push(version));
    return { run, deliver, applied, seeds, state: () => state };
}

describe("stepCanvasBoard", () => {
    it("seeds a board once its own payload is ready", () => {
        const v = view();
        v.run("A", undefined, false);
        v.run("A", { id: "A", version: 3 });
        v.run("A", { id: "A", version: 3 });
        expect(v.seeds).toEqual(["A@3"]);
    });

    it("A → B → A before B loaded: A is seeded again and its events apply", () => {
        const v = view();
        v.run("A", { id: "A", version: 3 });
        // Switch to B: B's payload is still loading (A's is still at hand).
        v.run("B", { id: "A", version: 3 }, false);
        // Straight back to A, from the cache.
        v.run("A", { id: "A", version: 3 });
        expect(v.seeds).toEqual(["A@3", "A@3"]);
        v.deliver(4);
        expect(v.applied).toEqual([4]);
    });

    it("never seeds the new board from the old board's payload", () => {
        const v = view();
        v.run("A", { id: "A", version: 3 });
        v.run("B", { id: "A", version: 3 }); // ready, but still A's data
        expect(v.seeds).toEqual(["A@3"]);
        v.run("B", { id: "B", version: 9 });
        expect(v.seeds).toEqual(["A@3", "B@9"]);
        v.deliver(10);
        expect(v.applied).toEqual([10]);
    });

    it("switching back after B loaded reseeds A from its payload", () => {
        const v = view();
        v.run("A", { id: "A", version: 3 });
        v.run("B", { id: "B", version: 9 });
        v.run("A", { id: "A", version: 5 });
        expect(v.seeds).toEqual(["A@3", "B@9", "A@5"]);
    });
});
