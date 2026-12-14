import { laneOf, PICK_SLOTS, type Lane } from "@draft-sim/shared-types";
import type { CanvasDraft, CanvasGroup } from "./schemas";
import {
    isDraftInProgress,
    type DraftMatch,
    type SlotPhase,
    type SlotSide
} from "./canvasSearch";
import { winnerColumn } from "./seriesResult";
import { resolveTeamNames } from "./teamNames";

/**
 * Everything one result row renders (design decision 4: the complete draft —
 * all 20 slots, picks and bans, plus teams, winner + side, label, date). Plain
 * serializable data so the panel's store can reconcile it keyed by draftId.
 */
export type SearchRowModel = {
    draftId: string;
    /** Raw pick values in picks[] layout; the row resolves them via resolveChampion. */
    picks: string[];
    /** Matched slot index -> phase from the CURRENT query; {} for pinned rows it doesn't match. */
    matchedSlots: Record<number, SlotPhase>;
    /** Pick slot index -> confirmed role (Draft.lanes); picks without one are absent. */
    lanes: Record<number, Lane>;
    leftTeam: string | null;
    rightTeam: string | null;
    label: string;
    /**
     * ISO date string or null: when the game was played (Draft.playedAt, esclub
     * imports and live versus games) or else when it reached the canvas
     * (Draft.createdAt, then the card's createdAt).
     */
    date: string | null;
    /** Which of the two `date` is; null with no date. */
    dateKind: "played" | "added" | null;
    /**
     * A series game: the only cards that mark the first pick (gold underline)
     * and the winner (crown), so the rows match them.
     */
    isSeriesGame: boolean;
    /** The winner's column (left = blue), series games only; else null. */
    winner: "left" | "right" | null;
    /** Side the searched team played (R2's side marker); null without a team filter. */
    teamSide: SlotSide | null;
    /** Side that picked first this game (blue when unset); drives the pick-order underlines. */
    firstPick: SlotSide;
    inProgress: boolean;
};

export const buildSearchRowModel = (
    canvasDraft: CanvasDraft,
    group: CanvasGroup | undefined,
    match: DraftMatch | null
): SearchRowModel => {
    const names = resolveTeamNames(canvasDraft, group);
    const matchedSlots: Record<number, SlotPhase> = {};
    for (const slot of match?.slots ?? []) matchedSlots[slot.index] = slot.phase;
    const lanes: Record<number, Lane> = {};
    for (const index of PICK_SLOTS) {
        const lane = laneOf(canvasDraft.Draft.lanes, canvasDraft.Draft.picks, index);
        if (lane) lanes[index] = lane;
    }
    const playedAt = canvasDraft.Draft.playedAt ?? null;
    const isSeriesGame = group?.type === "series";
    const addedAt = canvasDraft.Draft.createdAt ?? canvasDraft.createdAt ?? null;
    return {
        draftId: canvasDraft.Draft.id,
        picks: [...canvasDraft.Draft.picks],
        matchedSlots,
        lanes,
        leftTeam: names.left ?? null,
        rightTeam: names.right ?? null,
        label: canvasDraft.Draft.name,
        date: playedAt ?? addedAt,
        dateKind: playedAt ? "played" : addedAt ? "added" : null,
        isSeriesGame,
        winner: isSeriesGame ? winnerColumn(canvasDraft.Draft.winner) : null,
        teamSide: match?.teamSide ?? null,
        firstPick: canvasDraft.Draft.firstPick ?? "blue",
        inProgress: match?.inProgress ?? isDraftInProgress(canvasDraft)
    };
};
