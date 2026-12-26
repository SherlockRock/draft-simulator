import { describe, expect, it } from "vitest";
import { createStore } from "solid-js/store";
import {
    applyCanvasDraftDelta,
    applyCanvasGroupDelta,
    applyCanvasMetaDelta,
    canvasDraftDeltaPatch,
    definedOnly,
    patchCanvasDraftStore,
    patchCanvasGroupStore
} from "./canvasDeltas";
import {
    CanvasDraftUpdatedSchema,
    CanvasGroupUpdatedSchema,
    CanvasMetaUpdatedSchema,
    type CanvasDraft,
    type CanvasDraftUpdated,
    type CanvasGroup,
    type CanvasResponse
} from "./schemas";

const card = (id: string, extra: Partial<CanvasDraft> = {}): CanvasDraft => ({
    draft_id: id,
    positionX: 10,
    positionY: 20,
    group_id: "g1",
    team1Name: null,
    team2Name: null,
    Draft: {
        id,
        name: `Game ${id}`,
        picks: Array<string>(20).fill(""),
        type: "canvas",
        winner: null,
        completed: false,
        blueSideTeam: 1,
        firstPick: "blue"
    },
    ...extra
});

const group = (id: string, extra: Partial<CanvasGroup> = {}): CanvasGroup => ({
    id,
    canvas_id: "c1",
    name: `Series ${id}`,
    type: "series",
    positionX: 0,
    positionY: 0,
    width: 800,
    height: 600,
    metadata: { blueTeamName: "Blue", gameType: "scrim" },
    ...extra
});

const canvas = (): CanvasResponse => ({
    id: "c1",
    name: "Canvas",
    description: "desc",
    icon: "🎯",
    cardLayout: "vertical",
    drafts: [card("d1"), card("d2")],
    connections: [],
    groups: [group("g1"), group("g2")],
    annotations: [],
    pools: [],
    lastViewport: { x: 0, y: 0, zoom: 1 },
    userPermissions: "edit"
});

const delta = (raw: object): CanvasDraftUpdated => CanvasDraftUpdatedSchema.parse(raw);

describe("definedOnly", () => {
    it("keeps null (a real value) and drops undefined", () => {
        expect(definedOnly({ a: null, b: undefined, c: 0, d: "" })).toEqual({
            a: null,
            c: 0,
            d: ""
        });
        expect(Object.keys(definedOnly({ b: undefined }))).toEqual([]);
    });
});

describe("canvasDraftUpdated", () => {
    it("parses the server's wire shape and leaves absent keys out of the patch", () => {
        const patch = canvasDraftDeltaPatch(
            delta({ draftId: "d1", placement: { team1Name: "T1" }, draft: {} })
        );
        // An absent key must not become `undefined` in the patch: a shallow
        // store merge would then clobber the stored field.
        expect(Object.keys(patch.placement)).toEqual(["team1Name"]);
        expect(Object.keys(patch.draft)).toEqual([]);
    });

    it("patches only the target Card and keeps every other row's reference", () => {
        const drafts = [card("d1"), card("d2")];
        const next = applyCanvasDraftDelta(
            drafts,
            delta({
                draftId: "d1",
                placement: {},
                draft: { winner: "red", completed: true }
            })
        );
        expect(next[0].Draft.winner).toBe("red");
        expect(next[0].Draft.completed).toBe(true);
        expect(next[0].Draft.picks).toBe(drafts[0].Draft.picks);
        expect(next[1]).toBe(drafts[1]);
    });

    it("applies null as a value: ungroup, inherit team name, clear winner", () => {
        const drafts = [card("d1", { team1Name: "Old" })];
        const next = applyCanvasDraftDelta(
            drafts,
            delta({
                draftId: "d1",
                placement: { group_id: null, team1Name: null },
                draft: { winner: null, completed: false }
            })
        );
        expect(next[0].group_id).toBeNull();
        expect(next[0].team1Name).toBeNull();
        expect(next[0].Draft.winner).toBeNull();
    });

    it("keeps the Draft reference when the delta carries no Draft fields", () => {
        const drafts = [card("d1")];
        const next = applyCanvasDraftDelta(
            drafts,
            delta({ draftId: "d1", placement: { team2Name: "B" }, draft: {} })
        );
        expect(next[0].Draft).toBe(drafts[0].Draft);
    });

    it("is idempotent: the sender re-applying its own broadcast changes nothing", () => {
        const d = delta({
            draftId: "d1",
            placement: { team1Name: "T1" },
            draft: { blueSideTeam: 2 }
        });
        const once = applyCanvasDraftDelta([card("d1")], d);
        expect(applyCanvasDraftDelta(once, d)).toEqual(once);
    });

    it("converges for two editors writing different fields in either order", () => {
        const a = delta({ draftId: "d1", placement: { team1Name: "A" }, draft: {} });
        const b = delta({
            draftId: "d1",
            placement: {},
            draft: { winner: "blue", completed: true }
        });
        const ab = applyCanvasDraftDelta(applyCanvasDraftDelta([card("d1")], a), b);
        const ba = applyCanvasDraftDelta(applyCanvasDraftDelta([card("d1")], b), a);
        expect(ab).toEqual(ba);
    });

    it("patches the live store row in place", () => {
        const [store, setStore] = createStore<CanvasDraft[]>([card("d1"), card("d2")]);
        const row = store[0];
        const otherDraft = store[1].Draft;
        patchCanvasDraftStore(
            setStore,
            delta({
                draftId: "d1",
                placement: { positionX: 99, team2Name: "Red" },
                draft: { firstPick: "red" }
            })
        );
        expect(store[0]).toBe(row);
        expect(store[0].positionX).toBe(99);
        expect(store[0].positionY).toBe(20);
        expect(store[0].team2Name).toBe("Red");
        expect(store[0].Draft.firstPick).toBe("red");
        expect(store[0].Draft.name).toBe("Game d1");
        expect(store[1].Draft).toBe(otherDraft);
    });

    it("rejects a payload with no draftId", () => {
        expect(
            CanvasDraftUpdatedSchema.safeParse({ placement: {}, draft: {} }).success
        ).toBe(false);
    });
});

describe("canvasGroupUpdated", () => {
    it("merges the written columns; a cleared metadata field disappears", () => {
        const groups = [group("g1"), group("g2")];
        const next = applyCanvasGroupDelta(groups, {
            id: "g1",
            name: "Renamed",
            metadata: { blueTeamName: "Blue" }
        });
        expect(next[0].name).toBe("Renamed");
        expect(next[0].metadata).toEqual({ blueTeamName: "Blue" });
        expect(next[0].width).toBe(800);
        expect(next[1]).toBe(groups[1]);
    });

    it("does not clobber a concurrent move with a stale position", () => {
        // Another editor moved the Group; this rename delta names no position.
        const moved = [group("g1", { positionX: 500, positionY: 40 })];
        const next = applyCanvasGroupDelta(moved, { id: "g1", name: "Renamed" });
        expect(next[0]).toMatchObject({ name: "Renamed", positionX: 500, positionY: 40 });
    });

    it("an unlinked Team arrives as null and is applied", () => {
        const linked = [
            group("g1", {
                team1_id: "t1",
                Team1: { id: "t1", owner_id: "u1", name: "One", region: "EUW" }
            })
        ];
        const next = applyCanvasGroupDelta(linked, {
            id: "g1",
            team1_id: null,
            Team1: null
        });
        expect(next[0].team1_id).toBeNull();
        expect(next[0].Team1).toBeNull();
    });

    it("ignores a Group this client does not hold (the resync restores it)", () => {
        const groups = [group("g1")];
        expect(applyCanvasGroupDelta(groups, { id: "gX", name: "?" })).toEqual(groups);
    });

    it("patches the live store row in place, replacing metadata whole", () => {
        const [store, setStore] = createStore<CanvasGroup[]>([group("g1"), group("g2")]);
        const row = store[0];
        patchCanvasGroupStore(
            setStore,
            CanvasGroupUpdatedSchema.parse({
                group: { id: "g1", name: "R", metadata: { blueTeamName: "B2" } }
            }).group
        );
        expect(store[0]).toBe(row);
        expect(store[0].name).toBe("R");
        expect(store[0].metadata).toEqual({ blueTeamName: "B2" });
        expect(store[0].positionX).toBe(0);
        expect(store[1].name).toBe("Series g2");
    });

    it("rejects a delta with no Group id", () => {
        expect(CanvasGroupUpdatedSchema.safeParse({ group: { name: "x" } }).success).toBe(
            false
        );
    });

    it("carries the linked Teams through validation", () => {
        const parsed = CanvasGroupUpdatedSchema.safeParse({
            group: {
                ...group("g1"),
                team1_id: "t1",
                Team1: {
                    id: "t1",
                    owner_id: "u1",
                    name: "Team One",
                    region: "EUW",
                    TeamPlayers: []
                }
            }
        });
        expect(parsed.success).toBe(true);
    });
});

describe("canvasMetaUpdated", () => {
    it("a card-layout delta leaves name/description/icon alone", () => {
        const before = canvas();
        const next = applyCanvasMetaDelta(
            before,
            CanvasMetaUpdatedSchema.parse({ canvasId: "c1", cardLayout: "wide" })
        );
        expect(next.cardLayout).toBe("wide");
        expect(next.name).toBe("Canvas");
        expect(next.description).toBe("desc");
        expect(next.drafts).toBe(before.drafts);
        expect(next).not.toHaveProperty("canvasId");
    });

    it("a rename can clear description and icon", () => {
        const next = applyCanvasMetaDelta(
            canvas(),
            CanvasMetaUpdatedSchema.parse({
                canvasId: "c1",
                name: "New",
                description: null,
                icon: null
            })
        );
        expect(next.name).toBe("New");
        expect(next.description).toBeNull();
        expect(next.icon).toBeNull();
        expect(next.cardLayout).toBe("vertical");
    });
});
