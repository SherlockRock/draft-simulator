import { resolveChampion } from "./constants";

/**
 * The accessible name on a culled Card's root (`role="group"`). CanvasCard
 * sets it only while the Card is culled, so a rendered Card keeps its plain
 * semantics and nothing is announced twice.
 *
 * Off-screen Cards are culled with `content-visibility: auto` (index.css,
 * utils/canvasCulling.ts), and Chromium leaves a skipped subtree out of the
 * accessibility tree, so the Card's own inputs and slots only appear there
 * once it renders. The root is never skipped, so its name carries what those
 * contents say: the draft's name, the two teams, and each side's bans and
 * picks in slot order. A screen reader lists every Card with the same meaning
 * as before; Tab or find-in-page into a culled Card renders it and its
 * controls rejoin the tree.
 *
 * Slot indices follow the card layout: team 1 (left column) bans 0-4 and
 * picks 10-14, team 2 (right column) bans 5-9 and picks 15-19.
 */
const TEAM1_BANS = [0, 1, 2, 3, 4];
const TEAM2_BANS = [5, 6, 7, 8, 9];
const TEAM1_PICKS = [10, 11, 12, 13, 14];
const TEAM2_PICKS = [15, 16, 17, 18, 19];

const championsAt = (picks: readonly string[], indices: readonly number[]): string => {
    const names = indices
        .map((i) => picks[i] ?? "")
        .filter((pick) => pick !== "")
        .map((pick) => resolveChampion(pick)?.name ?? pick);
    return names.length > 0 ? names.join(", ") : "none";
};

export const cardAccessibleName = (card: {
    name: string;
    leftTeam: string;
    rightTeam: string;
    picks: readonly string[];
}): string => {
    const side = (team: string, bans: number[], picks: number[]) =>
        `${team} bans ${championsAt(card.picks, bans)}; picks ${championsAt(card.picks, picks)}`;
    return [
        `${card.name}: ${card.leftTeam} vs ${card.rightTeam}`,
        side(card.leftTeam, TEAM1_BANS, TEAM1_PICKS),
        side(card.rightTeam, TEAM2_BANS, TEAM2_PICKS)
    ].join(". ");
};

/**
 * The root's ARIA attributes. Only a culled Card (contents skipped) is a named
 * group; a rendered Card gets none, so its own inputs and slots speak for it
 * exactly as before culling existed and nothing is announced twice.
 */
export const cardRootA11y = (
    culled: boolean,
    card: Parameters<typeof cardAccessibleName>[0]
): { role: "group" | undefined; "aria-label": string | undefined } =>
    culled
        ? { role: "group", "aria-label": cardAccessibleName(card) }
        : { role: undefined, "aria-label": undefined };
