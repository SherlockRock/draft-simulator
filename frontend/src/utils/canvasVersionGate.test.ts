import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCanvasVersionGate, type CanvasResync } from "./canvasVersionGate";

// A tiny model of client state: deltas set one value, a refetch replaces it.
function setup(serverVersion = () => 0, options: { failFirst?: number } = {}) {
    const applied: string[] = [];
    let failures = options.failFirst ?? 0;
    const refetch = vi.fn(async (): Promise<CanvasResync | null> => {
        if (failures > 0) {
            failures -= 1;
            throw new Error("network");
        }
        const version = serverVersion();
        return { version, apply: () => applied.push(`fresh@${version}`) };
    });
    const gate = createCanvasVersionGate({ refetch, gapDelayMs: 1000 });
    const delta = (version: number) =>
        gate.offer(version, "delta", () => applied.push(`d${version}`));
    const snapshot = (version: number) =>
        gate.offer(version, "snapshot", () => applied.push(`s${version}`));
    return { gate, applied, refetch, delta, snapshot };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("canvasVersionGate", () => {
    it("applies contiguous deltas in order", () => {
        const { gate, applied, delta, refetch } = setup();
        gate.reset(3);
        delta(4);
        delta(5);
        expect(applied).toEqual(["d4", "d5"]);
        expect(gate.current()).toBe(5);
        vi.runAllTimers();
        expect(refetch).not.toHaveBeenCalled();
    });

    it("ignores stale and duplicate events", () => {
        const { gate, applied, delta, snapshot } = setup();
        gate.reset(5);
        delta(5);
        delta(3);
        snapshot(4);
        delta(6);
        delta(6);
        expect(applied).toEqual(["d6"]);
    });

    it("reorders events that arrive out of order without refetching", () => {
        const { gate, applied, delta, refetch } = setup();
        gate.reset(0);
        delta(2);
        delta(3);
        expect(applied).toEqual([]);
        delta(1);
        expect(applied).toEqual(["d1", "d2", "d3"]);
        vi.advanceTimersByTime(5000);
        expect(refetch).not.toHaveBeenCalled();
    });

    it("refetches exactly once on a gap that does not close, then drains", async () => {
        const { gate, applied, delta, refetch } = setup(() => 2);
        gate.reset(0);
        delta(2); // 1 was dropped
        delta(3);
        delta(4);
        expect(applied).toEqual([]);
        await vi.advanceTimersByTimeAsync(999);
        expect(refetch).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(refetch).toHaveBeenCalledOnce();
        expect(applied).toEqual(["fresh@2", "d3", "d4"]);
        expect(gate.current()).toBe(4);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(refetch).toHaveBeenCalledOnce();
    });

    it("buffers events that arrive during the refetch", async () => {
        let resolveFetch: (value: CanvasResync) => void = () => {};
        const applied: string[] = [];
        const refetch = vi.fn(
            () =>
                new Promise<CanvasResync>((resolve) => {
                    resolveFetch = resolve;
                })
        );
        const gate = createCanvasVersionGate({ refetch, gapDelayMs: 1000 });
        gate.reset(0);
        gate.offer(2, "delta", () => applied.push("d2"));
        await vi.advanceTimersByTimeAsync(1000);
        gate.offer(3, "delta", () => applied.push("d3"));
        gate.offer(5, "delta", () => applied.push("d5"));
        resolveFetch({ version: 4, apply: () => applied.push("fresh@4") });
        await vi.advanceTimersByTimeAsync(0);
        expect(applied).toEqual(["fresh@4", "d5"]);
        expect(gate.current()).toBe(5);
    });

    it("a newer snapshot closes a gap without a refetch", async () => {
        const { gate, applied, delta, snapshot, refetch } = setup();
        gate.reset(0);
        delta(2);
        snapshot(3);
        delta(4);
        expect(applied).toEqual(["s3", "d4"]);
        await vi.advanceTimersByTimeAsync(5000);
        expect(refetch).not.toHaveBeenCalled();
    });

    it("catches a dropped trailing event through observeRemote", async () => {
        const { gate, applied, delta, refetch } = setup(() => 2);
        gate.reset(0);
        delta(1);
        // 2 was dropped and nothing follows it.
        await vi.advanceTimersByTimeAsync(5000);
        expect(refetch).not.toHaveBeenCalled();
        gate.observeRemote(2);
        await vi.advanceTimersByTimeAsync(1000);
        expect(refetch).toHaveBeenCalledOnce();
        expect(applied).toEqual(["d1", "fresh@2"]);
    });

    it("observeRemote at the current version does nothing", async () => {
        const { gate, refetch } = setup();
        gate.reset(7);
        gate.observeRemote(7);
        gate.observeRemote(6);
        await vi.advanceTimersByTimeAsync(5000);
        expect(refetch).not.toHaveBeenCalled();
    });

    it("observeRemote closes once the late event arrives", async () => {
        const { gate, delta, refetch } = setup();
        gate.reset(0);
        gate.observeRemote(1);
        delta(1);
        await vi.advanceTimersByTimeAsync(5000);
        expect(refetch).not.toHaveBeenCalled();
    });

    it("coalesces many triggers into one refetch", async () => {
        const { gate, delta, refetch } = setup(() => 10);
        gate.reset(0);
        delta(3);
        gate.observeRemote(9);
        gate.requestResync();
        gate.requestResync();
        delta(5);
        await vi.advanceTimersByTimeAsync(1000);
        expect(refetch).toHaveBeenCalledOnce();
    });

    it("retries a failed refetch with backoff", async () => {
        const { gate, applied, delta, refetch } = setup(() => 2, { failFirst: 2 });
        gate.reset(0);
        delta(2);
        await vi.advanceTimersByTimeAsync(1000);
        expect(refetch).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2000);
        expect(refetch).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(4000);
        expect(refetch).toHaveBeenCalledTimes(3);
        expect(applied).toEqual(["fresh@2"]);
    });

    it("does not let an older refetch roll the state back", async () => {
        const { gate, applied, delta } = setup(() => 1);
        gate.reset(0);
        gate.requestResync();
        delta(1);
        delta(2);
        await vi.advanceTimersByTimeAsync(1000);
        expect(applied).toEqual(["d1", "d2"]);
        expect(gate.current()).toBe(2);
    });

    it("buffers until seeded, then applies only what is newer", () => {
        const { gate, applied, delta } = setup();
        delta(4);
        delta(5);
        delta(6);
        gate.reset(5);
        expect(applied).toEqual(["d6"]);
    });

    it("unseed buffers again until the reload's reset", () => {
        const { gate, applied, delta } = setup();
        gate.reset(1);
        gate.unseed();
        delta(2);
        delta(3);
        expect(applied).toEqual([]);
        gate.reset(2);
        expect(applied).toEqual(["d3"]);
    });

    it("passes unversioned events straight through", () => {
        const { gate, applied } = setup();
        gate.reset(0);
        gate.offer(undefined, "delta", () => applied.push("live"));
        expect(applied).toEqual(["live"]);
    });

    it("works against a backend that sends no versions", () => {
        const { gate, applied } = setup();
        gate.offer(undefined, "delta", () => applied.push("a"));
        gate.reset(null);
        gate.offer(undefined, "snapshot", () => applied.push("b"));
        expect(applied).toEqual(["a", "b"]);
    });

    it("a remount with a stale cache catches up from a buffered newer event", async () => {
        const { gate, applied, delta, refetch } = setup(() => 9);
        delta(9);
        gate.reset(4); // stale cached canvas
        await vi.advanceTimersByTimeAsync(1000);
        expect(refetch).toHaveBeenCalledOnce();
        expect(applied).toEqual(["fresh@9"]);
    });

    it("stops after dispose", async () => {
        const { gate, delta, refetch } = setup();
        gate.reset(0);
        delta(3);
        gate.dispose();
        await vi.advanceTimersByTimeAsync(5000);
        expect(refetch).not.toHaveBeenCalled();
    });

    describe("switching canvases (forget)", () => {
        // Reproduces the council finding: reset(9) on A, A's delta 11 waits in
        // the buffer, the user switches to B (reset 10). A's callback must not
        // run on B, and B must not refetch forever chasing A's remote max.
        it("never applies a buffered event of the previous canvas", () => {
            const { gate, applied, delta } = setup(() => 10);
            gate.reset(9);
            delta(11);
            expect(applied).toEqual([]);
            gate.forget();
            gate.reset(10);
            vi.runAllTimers();
            expect(applied).not.toContain("d11");
            expect(gate.current()).toBe(10);
        });

        it("does not keep refetching against the previous canvas's remote max", async () => {
            let serverB = 1;
            const { gate, delta, refetch } = setup(() => serverB);
            gate.reset(9);
            delta(11);
            gate.forget();
            gate.reset(1);
            for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1000);
            expect(refetch).not.toHaveBeenCalled();
            serverB = 2;
            delta(2);
            expect(gate.current()).toBe(2);
        });

        it("drops a refetch of the previous canvas that resolves after the switch", async () => {
            const applied: string[] = [];
            let resolveA: (value: CanvasResync) => void = () => {};
            const refetch = vi
                .fn<() => Promise<CanvasResync | null>>()
                .mockImplementationOnce(
                    () => new Promise<CanvasResync>((resolve) => (resolveA = resolve))
                )
                .mockImplementation(async () => ({
                    version: 4,
                    apply: () => applied.push("freshB@4")
                }));
            const gate = createCanvasVersionGate({ refetch, gapDelayMs: 1000 });
            gate.reset(1);
            gate.offer(3, "delta", () => applied.push("dA3"));
            await vi.advanceTimersByTimeAsync(1000);
            expect(refetch).toHaveBeenCalledTimes(1);

            gate.forget();
            gate.reset(2);
            // A's refetch lands late: it must neither apply nor move B's version.
            resolveA({ version: 50, apply: () => applied.push("freshA@50") });
            await vi.advanceTimersByTimeAsync(0);
            expect(applied).toEqual([]);
            expect(gate.current()).toBe(2);

            // B still works, and can still refetch on its own gap.
            gate.offer(4, "delta", () => applied.push("dB4"));
            await vi.advanceTimersByTimeAsync(1000);
            expect(refetch).toHaveBeenCalledTimes(2);
            expect(applied).toEqual(["freshB@4"]);
            expect(gate.current()).toBe(4);
        });

        it("buffers the new canvas's events until it is seeded", () => {
            const { gate, applied, delta } = setup();
            gate.reset(9);
            gate.forget();
            delta(6);
            expect(applied).toEqual([]);
            gate.reset(5);
            expect(applied).toEqual(["d6"]);
        });

        it("switching BACK to a board reseeds from its cache and catches up once", async () => {
            // A at 5 (cached), the user opens B, A moves on to 8 meanwhile, and
            // the user comes back to A: Canvas.tsx forgets, reseeds from A's
            // cached payload (5) and polls the version (8).
            const applied: string[] = [];
            let resolveB: (value: CanvasResync) => void = () => {};
            const refetch = vi
                .fn<() => Promise<CanvasResync | null>>()
                .mockImplementationOnce(
                    () => new Promise<CanvasResync>((resolve) => (resolveB = resolve))
                )
                .mockImplementation(async () => ({
                    version: 8,
                    apply: () => applied.push("freshA@8")
                }));
            const gate = createCanvasVersionGate({ refetch, gapDelayMs: 1000 });
            gate.reset(5); // A
            gate.forget();
            gate.reset(2); // B, which starts a refetch on a gap
            gate.offer(4, "delta", () => applied.push("dB4"));
            await vi.advanceTimersByTimeAsync(1000);
            expect(refetch).toHaveBeenCalledTimes(1);

            gate.forget();
            gate.reset(5); // back on A, from the stale cache
            gate.observeRemote(8);
            // B's refetch lands after the switch back: dropped.
            resolveB({ version: 9, apply: () => applied.push("freshB@9") });
            await vi.advanceTimersByTimeAsync(1000);
            expect(refetch).toHaveBeenCalledTimes(2);
            expect(applied).toEqual(["freshA@8"]);
            expect(gate.current()).toBe(8);

            // A's next edit applies in order on top.
            gate.offer(9, "delta", () => applied.push("dA9"));
            expect(applied).toEqual(["freshA@8", "dA9"]);
        });

        it("unseed (same-canvas reload) still keeps buffered events", () => {
            const { gate, applied, delta } = setup();
            gate.reset(3);
            gate.unseed();
            delta(4);
            gate.reset(3);
            expect(applied).toEqual(["d4"]);
        });
    });

    // The council's reproduction, at the gate: a bulk delete's snapshot (v1)
    // was read BEFORE a concurrent move committed (v2) but emitted after it.
    // With the move versioned as one event, the snapshot cannot undo it.
    it("a move committed while an older snapshot was in flight survives the snapshot", () => {
        const cards = new Map<string, number>([["a", 0]]);
        const { gate, refetch } = setup(() => 2);
        gate.reset(0);
        gate.offer(2, "delta", () => cards.set("a", 100)); // the move, first
        expect(cards.get("a")).toBe(0); // waits for v1
        gate.offer(1, "snapshot", () => cards.set("a", 0)); // stale content
        expect(cards.get("a")).toBe(100);
        expect(gate.current()).toBe(2);
        vi.runAllTimers();
        expect(refetch).not.toHaveBeenCalled();
    });

    it("stops refetching when the server stays below a remote max it reported before the refetch", async () => {
        const { gate, refetch } = setup(() => 1);
        gate.reset(1);
        gate.observeRemote(11);
        for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1000);
        expect(refetch).toHaveBeenCalledTimes(1);
    });
});
