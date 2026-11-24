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

/** Optimistic lane edits roll back on failure unless a newer value arrived. */
export async function commitDraftLane(target: {
    read: () => DraftLanes | null | undefined;
    picks: readonly string[];
    champion: string;
    lane: Lane | null;
    apply: (lanes: DraftLanes | null) => void;
    save: () => Promise<void>;
    onError: () => void;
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
    }
}
