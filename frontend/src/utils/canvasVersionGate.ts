/**
 * Orders canvas broadcasts by the per-canvas version the database assigns
 * (Canvases.version; see backend/services/canvasVersion.js).
 *
 * - A delta applies only when it is exactly the next version. An older or
 *   duplicate one is ignored; a newer one waits in a buffer.
 * - A snapshot (the whole canvas) applies whenever it is newer than what the
 *   client holds, and the buffer drains on top of it.
 * - A gap that does not close within `gapDelayMs` (the missing event may just
 *   be late: emits leave after commit, from more than one request or process)
 *   triggers ONE refetch of the canvas. The fresh payload resets the version
 *   and the buffer drains on top of it. Triggers that arrive while a refetch
 *   is pending or in flight coalesce into it.
 * - `observeRemote` takes a version learned out of band (the version poll, a
 *   tab regaining focus): if the server is ahead, that is a gap too — this is
 *   how a dropped LAST event is caught, when nothing newer arrives to show it.
 *
 * So a dropped, duplicated or reordered event can never leave the client
 * silently wrong: it either applies in order or ends in a refetch.
 *
 * Events without a version (an older backend, live drag frames) pass straight
 * through, as before. Pure and framework-free so it is unit-tested directly.
 *
 * Versions count per canvas, so a gate must never carry anything across a
 * canvas switch: `forget` drops the seed, the buffer, the remote maximum and
 * any retry state, and orphans a refetch still in flight. `unseed` is for a
 * reload of the SAME canvas (a reconnect), where buffered events stay valid.
 */

export type CanvasEventKind = "delta" | "snapshot";

/** What a refetch hands back: the fresh payload's version and how to apply it. */
export type CanvasResync = {
    version: number | null;
    apply: () => void;
};

export type CanvasVersionGateOptions = {
    /** Fetch the whole canvas; resolve to null when there is nothing to apply. */
    refetch: () => Promise<CanvasResync | null>;
    /** How long a gap may stay open before refetching. */
    gapDelayMs?: number;
    /** Ceiling for the retry delay after a failed refetch. */
    maxRetryDelayMs?: number;
};

type Pending = { kind: CanvasEventKind; apply: () => void };

export type CanvasVersionGate = {
    /** Seed from an authoritative payload (null: the backend sends no versions). */
    reset: (version: number | null) => void;
    /** Forget the seed and buffer everything until the next `reset` (a reload). */
    unseed: () => void;
    /**
     * Forget everything learned so far: seed, buffer, remote maximum, retry
     * state, and any refetch in flight (its result is dropped). For a switch
     * to another canvas, whose versions are unrelated; buffers until `reset`.
     */
    forget: () => void;
    offer: (
        version: number | undefined,
        kind: CanvasEventKind,
        apply: () => void
    ) => void;
    observeRemote: (version: number) => void;
    /** Refetch soon (debounced), whatever the versions say. */
    requestResync: () => void;
    current: () => number | null;
    dispose: () => void;
};

export function createCanvasVersionGate(
    options: CanvasVersionGateOptions
): CanvasVersionGate {
    const gapDelayMs = options.gapDelayMs ?? 1000;
    const maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000;

    let seeded = false;
    let last: number | null = null;
    let remote: number | null = null;
    const buffer = new Map<number, Pending>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let resyncing = false;
    let forced = false;
    let failures = 0;
    let disposed = false;
    // Bumped by `forget`: a refetch started under an older generation belongs
    // to another canvas and must neither apply nor touch the state.
    let generation = 0;

    const clearTimer = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
    };

    const dropThrough = (version: number) => {
        for (const key of [...buffer.keys()]) if (key <= version) buffer.delete(key);
    };

    const behind = () =>
        last !== null && (buffer.size > 0 || (remote !== null && remote > last));

    const schedule = (delay: number) => {
        if (disposed || resyncing || timer !== null) return;
        timer = setTimeout(() => {
            timer = null;
            if (forced || behind()) void resync();
        }, delay);
    };

    const drain = () => {
        if (last === null) return;
        for (;;) {
            let newestSnapshot: number | null = null;
            for (const [version, pending] of buffer) {
                if (
                    pending.kind === "snapshot" &&
                    version > last &&
                    (newestSnapshot === null || version > newestSnapshot)
                ) {
                    newestSnapshot = version;
                }
            }
            if (newestSnapshot !== null) {
                const pending = buffer.get(newestSnapshot);
                last = newestSnapshot;
                dropThrough(newestSnapshot);
                pending?.apply();
                continue;
            }
            const next = buffer.get(last + 1);
            if (!next) break;
            buffer.delete(last + 1);
            last += 1;
            next.apply();
        }
        if (behind()) schedule(gapDelayMs);
        else if (!forced) clearTimer();
    };

    const resync = async () => {
        if (disposed || resyncing) return;
        clearTimer();
        resyncing = true;
        forced = false;
        const startedIn = generation;
        const remoteAtStart = remote;
        const stale = () => disposed || startedIn !== generation;
        try {
            const fresh = await options.refetch();
            if (stale()) return;
            failures = 0;
            if (fresh) {
                if (fresh.version === null) {
                    fresh.apply();
                } else if (last === null || fresh.version >= last) {
                    last = fresh.version;
                    dropThrough(fresh.version);
                    // The refetch read the server after every version we had
                    // been told about when it started, so a remote maximum
                    // from then that is above it cannot be real (it would
                    // refetch forever). One learned during the refetch may be
                    // newer, so it stands; buffered events count via the buffer.
                    if (
                        remoteAtStart !== null &&
                        remote === remoteAtStart &&
                        remote > fresh.version
                    ) {
                        remote = fresh.version;
                    }
                    fresh.apply();
                }
            }
        } catch {
            if (stale()) return;
            failures += 1;
            forced = true;
        } finally {
            // A forgotten refetch's flag was already cleared by `forget`, and
            // a newer refetch may own it now.
            if (startedIn === generation) resyncing = false;
        }
        if (stale()) return;
        if (forced) {
            schedule(Math.min(gapDelayMs * 2 ** failures, maxRetryDelayMs));
        } else {
            drain();
        }
    };

    return {
        reset(version) {
            seeded = true;
            last = version;
            if (version !== null) dropThrough(version);
            drain();
            if (version === null) {
                // No versions from this backend: whatever was buffered while
                // unseeded applies in arrival order, as it always did.
                const pending = [...buffer.values()];
                buffer.clear();
                for (const entry of pending) entry.apply();
            }
        },
        unseed() {
            seeded = false;
            last = null;
            clearTimer();
        },
        forget() {
            generation += 1;
            seeded = false;
            last = null;
            remote = null;
            buffer.clear();
            clearTimer();
            resyncing = false;
            forced = false;
            failures = 0;
        },
        offer(version, kind, apply) {
            if (disposed) return;
            if (version === undefined) {
                apply();
                return;
            }
            if (remote === null || version > remote) remote = version;
            if (!seeded || resyncing) {
                // Kept for after the seed / refetch: whatever it turns out to
                // be at, newer events apply on top of it.
                buffer.set(version, { kind, apply });
                return;
            }
            if (last === null) {
                // Seeded from a backend that sent no version: adopt this one.
                last = version;
                apply();
                return;
            }
            if (version <= last) return;
            if (kind === "snapshot" || version === last + 1) {
                last = version;
                dropThrough(version);
                apply();
                drain();
                return;
            }
            buffer.set(version, { kind, apply });
            schedule(gapDelayMs);
        },
        observeRemote(version) {
            if (remote === null || version > remote) remote = version;
            if (seeded && behind()) schedule(gapDelayMs);
        },
        requestResync() {
            forced = true;
            schedule(gapDelayMs);
        },
        current: () => last,
        dispose() {
            disposed = true;
            clearTimer();
            buffer.clear();
        }
    };
}
