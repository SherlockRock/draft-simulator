import { getPicksArrayIndex } from "./versusPickOrder";

// A champion the captain clicked, written into the draft cache before the
// server answers.
export type PendingSelection = {
    pickIndex: number; // the pick (order position) it was made for
    picksIndex: number; // its slot in the picks array
    champion: string;
};

export function startSelection(
    picks: string[],
    currentPickIndex: number,
    firstPick: "blue" | "red",
    champion: string
): { selection: PendingSelection; picks: string[] } {
    const picksIndex = getPicksArrayIndex(currentPickIndex, firstPick);
    return {
        selection: { pickIndex: currentPickIndex, picksIndex, champion },
        picks: picks.map((p, i) => (i === picksIndex ? champion : p))
    };
}

// Optimistic selections and what the server last said, kept apart. A
// refused selection falls back to the newest selection for the same slot
// still awaiting its answer, else to the server's value. Never to the value
// the cache showed when the selection started: that may itself have been a
// selection the server went on to refuse.
export function createSelectionTracker() {
    let authoritative: string[] | null = null;
    let outstanding: PendingSelection[] = [];
    const settle = (selection: PendingSelection) => {
        outstanding = outstanding.filter((s) => s !== selection);
    };
    return {
        // Picks from the server (draftStateSync, draftUpdate).
        serverPicks(picks: string[]) {
            authoritative = [...picks];
        },
        start(
            picks: string[],
            currentPickIndex: number,
            firstPick: "blue" | "red",
            champion: string
        ) {
            // Before any server picks, the cache holds what was fetched.
            if (authoritative === null) authoritative = [...picks];
            const started = startSelection(picks, currentPickIndex, firstPick, champion);
            outstanding.push(started.selection);
            return started;
        },
        accept(selection: PendingSelection) {
            settle(selection);
        },
        // The socket dropped or was replaced: acks for selections sent on it
        // may never come, so none of them is outstanding any more. The
        // reconnect's draftStateSync then seeds the server picks.
        invalidate() {
            outstanding = [];
        },
        // The server refused the selection: undo the optimistic write, but
        // only while the cache still shows it at the same pick. An
        // authoritative update may have arrived before the refusal (the pick
        // locked, possibly with this very champion), and that must not be
        // cleared.
        reject(
            picks: string[],
            selection: PendingSelection,
            currentPickIndex: number
        ): string[] {
            // Sent before a disconnect: the reconnect sync already replaced
            // the cache with the server's picks.
            if (!outstanding.includes(selection)) return picks;
            settle(selection);
            if (currentPickIndex !== selection.pickIndex) return picks;
            if (picks[selection.picksIndex] !== selection.champion) return picks;
            const pending = outstanding.filter(
                (s) =>
                    s.pickIndex === selection.pickIndex &&
                    s.picksIndex === selection.picksIndex
            );
            const restore =
                pending.at(-1)?.champion ?? authoritative?.[selection.picksIndex] ?? "";
            return picks.map((p, i) => (i === selection.picksIndex ? restore : p));
        }
    };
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
    return !state.synced || state.timerStartedAt !== null || state.currentPickIndex > 0;
}

// Whether entering a Game 2+ may alternate sides from the previous game.
export function shouldAutoAlternateSides(state: SettingsState): boolean {
    return !state.completed && !gameSettingsLocked(state);
}
