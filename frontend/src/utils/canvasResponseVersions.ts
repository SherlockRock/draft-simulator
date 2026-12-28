/**
 * The editor's own REST responses for versioned canvas writes (a rename) go
 * through the same ordering as the broadcasts, so a response that arrives
 * after a newer edit's delta cannot put the older value back.
 *
 * While the canvas view is mounted it registers its version gate as the
 * `sink` and the response is offered there like any delta: the gate drops it
 * when the broadcast of the same version (or a newer one) already applied,
 * and orders it otherwise. With no canvas view (the draft view) the newest
 * version applied per canvas is remembered here, so two responses arriving in
 * reverse order still end at the newer one.
 *
 * Pure and framework-free so it is unit-tested directly.
 */

export type CanvasDeltaSink = (
    canvasId: string,
    version: number,
    apply: () => void
) => void;

export type VersionedResponseApplier = {
    setSink: (sink: CanvasDeltaSink | null) => void;
    apply: (canvasId: string, version: number | undefined, apply: () => void) => void;
};

export function createVersionedResponseApplier(): VersionedResponseApplier {
    let sink: CanvasDeltaSink | null = null;
    const newest = new Map<string, number>();
    return {
        setSink(next) {
            sink = next;
        },
        apply(canvasId, version, apply) {
            // An older backend sends no version: apply as before.
            if (version === undefined) {
                apply();
                return;
            }
            const seen = newest.get(canvasId);
            if (seen !== undefined && version <= seen) return;
            newest.set(canvasId, version);
            if (sink) sink(canvasId, version, apply);
            else apply();
        }
    };
}
