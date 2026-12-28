import { getPicksArrayIndex } from "./versusPickOrder";

// A champion the captain clicked, written into the draft cache before the
// server answers.
export type PendingSelection = {
    pickIndex: number; // the pick (order position) it was made for
    picksIndex: number; // its slot in the picks array
    champion: string;
    previous: string; // the slot's value before the optimistic write
};

export function startSelection(
    picks: string[],
    currentPickIndex: number,
    firstPick: "blue" | "red",
    champion: string
): { selection: PendingSelection; picks: string[] } {
    const picksIndex = getPicksArrayIndex(currentPickIndex, firstPick);
    return {
        selection: {
            pickIndex: currentPickIndex,
            picksIndex,
            champion,
            previous: picks[picksIndex] ?? ""
        },
        picks: picks.map((p, i) => (i === picksIndex ? champion : p))
    };
}

// The server refused the selection: undo the optimistic write, but only
// while the cache still shows it at the same pick. An authoritative update
// may have arrived before the refusal (the pick locked, possibly with this
// very champion), and that must not be cleared.
export function rollbackSelection(
    picks: string[],
    selection: PendingSelection,
    currentPickIndex: number
): string[] {
    if (currentPickIndex !== selection.pickIndex) return picks;
    if (picks[selection.picksIndex] !== selection.champion) return picks;
    return picks.map((p, i) => (i === selection.picksIndex ? selection.previous : p));
}

type SettingsState = {
    synced: boolean;
    completed: boolean;
    timerStartedAt: number | null;
    currentPickIndex: number;
};

// Side and first pick are fixed once a pick has locked. A draft rebuilt after
// a restart has locked picks but no timer, so the timer alone cannot say;
// before the first sync nothing is known yet.
export function gameSettingsLocked(state: SettingsState): boolean {
    return (
        !state.synced || state.timerStartedAt !== null || state.currentPickIndex > 0
    );
}

// Whether entering a Game 2+ may alternate sides from the previous game.
export function shouldAutoAlternateSides(state: SettingsState): boolean {
    return !state.completed && !gameSettingsLocked(state);
}
