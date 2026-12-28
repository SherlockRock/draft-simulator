import { describe, expect, it } from "vitest";
import {
    gameSettingsLocked,
    rollbackSelection,
    shouldAutoAlternateSides,
    startSelection
} from "./versusDraftClient";

const empty = () => Array<string>(20).fill("");

describe("optimistic selection", () => {
    it("records the pick it was made for and writes the slot", () => {
        const { selection, picks } = startSelection(empty(), 0, "blue", "Ahri");
        expect(selection).toEqual({
            pickIndex: 0,
            picksIndex: 0,
            champion: "Ahri",
            previous: ""
        });
        expect(picks[0]).toBe("Ahri");
    });

    it("a rejection restores the slot while it still holds the selection", () => {
        const before = empty();
        before[0] = "Lux"; // an earlier pending selection the server has
        const { selection, picks } = startSelection(before, 0, "blue", "Ahri");
        expect(rollbackSelection(picks, selection, 0)[0]).toBe("Lux");
    });

    it("a rejection after the authoritative update does not clear the locked champion", () => {
        const { selection } = startSelection(empty(), 0, "blue", "Ahri");
        // draftUpdate arrived first: pick 0 locked with another champion.
        const authoritative = empty();
        authoritative[0] = "Zed";
        expect(rollbackSelection(authoritative, selection, 1)).toEqual(authoritative);
    });

    it("a rejection after the selection itself locked keeps it", () => {
        const { selection, picks } = startSelection(empty(), 0, "blue", "Ahri");
        // The same champion was locked (an earlier click won), the draft advanced.
        expect(rollbackSelection(picks, selection, 1)[0]).toBe("Ahri");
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
