import { describe, expect, it } from "vitest";
import {
    createSelectionTracker,
    gameSettingsLocked,
    shouldAutoAlternateSides,
    startSelection
} from "./versusDraftClient";

const empty = () => Array<string>(20).fill("");

describe("optimistic selection", () => {
    it("records the pick it was made for and writes the slot", () => {
        const { selection, picks } = startSelection(empty(), 0, "blue", "Ahri");
        expect(selection).toEqual({ pickIndex: 0, picksIndex: 0, champion: "Ahri" });
        expect(picks[0]).toBe("Ahri");
    });

    it("a rejection restores the slot while it still holds the selection", () => {
        const tracker = createSelectionTracker();
        const before = empty();
        before[0] = "Lux"; // an earlier pending selection the server has
        tracker.serverPicks(before);
        const { selection, picks } = tracker.start(before, 0, "blue", "Ahri");
        expect(tracker.reject(picks, selection, 0)[0]).toBe("Lux");
    });

    it("a rejection after the authoritative update does not clear the locked champion", () => {
        const tracker = createSelectionTracker();
        tracker.serverPicks(empty());
        const { selection } = tracker.start(empty(), 0, "blue", "Ahri");
        // draftUpdate arrived first: pick 0 locked with another champion.
        const authoritative = empty();
        authoritative[0] = "Zed";
        tracker.serverPicks(authoritative);
        expect(tracker.reject(authoritative, selection, 1)).toEqual(authoritative);
    });

    it("a rejection after the selection itself locked keeps it", () => {
        const tracker = createSelectionTracker();
        tracker.serverPicks(empty());
        const { selection, picks } = tracker.start(empty(), 0, "blue", "Ahri");
        // The same champion was locked (an earlier click won), the draft advanced.
        tracker.serverPicks(picks);
        expect(tracker.reject(picks, selection, 1)[0]).toBe("Ahri");
    });
});

describe("consecutive rejected selections", () => {
    it("two rejections from an empty slot leave it empty, not the first refused champion", () => {
        const tracker = createSelectionTracker();
        tracker.serverPicks(empty());
        const ahri = tracker.start(empty(), 0, "blue", "Ahri");
        const lux = tracker.start(ahri.picks, 0, "blue", "Lux");

        const afterAhri = tracker.reject(lux.picks, ahri.selection, 0);
        expect(afterAhri[0]).toBe("Lux"); // Lux still outstanding
        const afterLux = tracker.reject(afterAhri, lux.selection, 0);
        expect(afterLux[0]).toBe(""); // what the server has
    });

    it("rejections in reverse order restore the outstanding selection, then the server's value", () => {
        const tracker = createSelectionTracker();
        const server = empty();
        server[0] = "Zed"; // a pending selection the server stored
        tracker.serverPicks(server);
        const ahri = tracker.start(server, 0, "blue", "Ahri");
        const lux = tracker.start(ahri.picks, 0, "blue", "Lux");

        const afterLux = tracker.reject(lux.picks, lux.selection, 0);
        expect(afterLux[0]).toBe("Ahri"); // still awaiting its answer
        const afterAhri = tracker.reject(afterLux, ahri.selection, 0);
        expect(afterAhri[0]).toBe("Zed");
    });

    it("an accepted selection is what a later rejection restores", () => {
        const tracker = createSelectionTracker();
        tracker.serverPicks(empty());
        const ahri = tracker.start(empty(), 0, "blue", "Ahri");
        const stored = empty();
        stored[0] = "Ahri"; // the server stored it and broadcast it
        tracker.serverPicks(stored);
        tracker.accept(ahri.selection);

        const lux = tracker.start(stored, 0, "blue", "Lux");
        expect(tracker.reject(lux.picks, lux.selection, 0)[0]).toBe("Ahri");
    });

    it("a rejection at another pick keeps the authoritative picks", () => {
        const tracker = createSelectionTracker();
        tracker.serverPicks(empty());
        const ahri = tracker.start(empty(), 0, "blue", "Ahri");
        const locked = empty();
        locked[0] = "Zed";
        tracker.serverPicks(locked);
        expect(tracker.reject(locked, ahri.selection, 1)).toEqual(locked);
    });
});

describe("game settings on a recovered draft", () => {
    const fresh = {
        synced: true,
        completed: false,
        timerStartedAt: null,
        currentPickIndex: 0
    };

    it("alternates sides only for an unstarted, synced game", () => {
        expect(shouldAutoAlternateSides(fresh)).toBe(true);
        expect(shouldAutoAlternateSides({ ...fresh, synced: false })).toBe(false);
        expect(shouldAutoAlternateSides({ ...fresh, timerStartedAt: 1 })).toBe(false);
        expect(shouldAutoAlternateSides({ ...fresh, completed: true })).toBe(false);
    });

    it("does not alternate a rejoined game with locked picks and no timer", () => {
        expect(shouldAutoAlternateSides({ ...fresh, currentPickIndex: 3 })).toBe(false);
    });

    it("locks settings editing once a pick has locked, even with no timer", () => {
        expect(gameSettingsLocked(fresh)).toBe(false);
        expect(gameSettingsLocked({ ...fresh, timerStartedAt: 1 })).toBe(true);
        expect(gameSettingsLocked({ ...fresh, currentPickIndex: 3 })).toBe(true);
        expect(gameSettingsLocked({ ...fresh, synced: false })).toBe(true);
    });
});

// Round 3 re-check, Medium: an ack lost on disconnect left its selection
// outstanding forever, and a later rejection restored it.
describe("a reconnect", () => {
    it("drops selections whose ack was lost, and a later rejection restores the synced value", () => {
        const tracker = createSelectionTracker();
        tracker.serverPicks(empty());
        tracker.start(empty(), 0, "blue", "Ahri"); // its ack is lost on disconnect
        tracker.invalidate(); // disconnect or socket replaced
        tracker.serverPicks(empty()); // reconnect sync: the server never stored Ahri
        const { selection, picks } = tracker.start(empty(), 0, "blue", "Lux");
        expect(tracker.reject(picks, selection, 0)[0]).toBe("");
    });

    it("a late rejection of a selection sent before the disconnect leaves the synced picks", () => {
        const tracker = createSelectionTracker();
        tracker.serverPicks(empty());
        const { selection } = tracker.start(empty(), 0, "blue", "Ahri");
        tracker.invalidate();
        const synced = empty();
        synced[0] = "Ahri"; // the reconnect sync shows the server's value
        tracker.serverPicks(synced);
        expect(tracker.reject(synced, selection, 0)).toEqual(synced);
    });
});
