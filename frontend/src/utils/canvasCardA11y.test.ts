import { describe, expect, it } from "vitest";
import { cardAccessibleName } from "./canvasCardA11y";

const picks = (filled: Record<number, string>): string[] =>
    Array.from({ length: 20 }, (_, i) => filled[i] ?? "");

describe("cardAccessibleName", () => {
    it("names the draft, the teams and each side's bans and picks in slot order", () => {
        expect(
            cardAccessibleName({
                name: "Game 1",
                leftTeam: "T1",
                rightTeam: "G2",
                picks: picks({ 0: "Ahri", 4: "Zed", 5: "Aatrox", 10: "Jinx", 19: "Lulu" })
            })
        ).toBe(
            "Game 1: T1 vs G2. T1 bans Ahri, Zed; picks Jinx. G2 bans Aatrox; picks Lulu"
        );
    });

    it("says none for empty slots and keeps unknown ids rather than dropping them", () => {
        expect(
            cardAccessibleName({
                name: "Enter Draft Name",
                leftTeam: "Team 1",
                rightTeam: "Team 2",
                picks: picks({ 12: "not-a-champion" })
            })
        ).toBe(
            "Enter Draft Name: Team 1 vs Team 2. Team 1 bans none; picks not-a-champion. Team 2 bans none; picks none"
        );
    });
});
