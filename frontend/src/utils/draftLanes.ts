import {
    setLane,
    sameLanes,
    type DraftLanes,
    type Lane,
    type Role
} from "@draft-sim/shared-types";

export function laneRole(lane: Lane): Role {
    return lane === "bot" ? "adc" : lane;
}

/**
 * Optimistic lane edits roll back on failure unless a newer value arrived.
 * Overlapping edits of one draft can't be undone locally when they fail (each
 * one's "previous" holds the other's unsaved change), so after a failure
 * `reload`, when given, fetches the server's lanes and those win; a `null`
 * from it (draft gone, or the reload failed) leaves the local rollback.
 */
export async function commitDraftLane(target: {
    read: () => DraftLanes | null | undefined;
    picks: readonly string[];
    champion: string;
    lane: Lane | null;
    apply: (lanes: DraftLanes | null) => void;
    save: () => Promise<void>;
    onError: () => void;
    reload?: () => Promise<{ lanes: DraftLanes | null } | null>;
}): Promise<void> {
    const current = target.read();
    const previous = current ? { ...current } : null;
    const next = setLane(previous, target.picks, target.champion, target.lane);
    target.apply(next);
    try {
        await target.save();
    } catch {
        if (sameLanes(target.read(), next)) target.apply(previous);
        target.onError();
        if (!target.reload) return;
        const fresh = await target.reload().catch(() => null);
        if (fresh) target.apply(fresh.lanes);
    }
}
