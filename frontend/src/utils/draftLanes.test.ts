import { commitDraftLane, laneRole } from "./draftLanes";
import type { DraftLanes } from "@draft-sim/shared-types";
import { describe, expect, it, vi } from "vitest";
import {
    CanvasDraftInnerSchema,
    CanvasDraftUpdateSchema,
    DraftSchema,
    LaneSchema,
    laneOf,
    sanitizeLanes,
    sameLanes,
    setLane
} from "@draft-sim/shared-types";

const picks = [
    "Ban",
    ...Array.from({ length: 9 }, () => ""),
    "Aatrox",
    "LeeSin",
    "Ahri",
    "Jinx",
    "Lulu",
    "Gnar",
    "Vi",
    "Vex",
    "Ashe",
    "Nami"
];

describe("draft lanes", () => {
    it("swaps teammates and preserves opponents", () => {
        expect(
            setLane(
                { Aatrox: "top", LeeSin: "jungle", Gnar: "jungle" },
                picks,
                "Aatrox",
                "jungle"
            )
        ).toEqual({
            Aatrox: "jungle",
            LeeSin: "top",
            Gnar: "jungle"
        });
    });
    it("clears and assigns a champion without a previous lane", () => {
        expect(setLane({ LeeSin: "jungle" }, picks, "LeeSin", null)).toBeNull();
        expect(setLane({ LeeSin: "jungle" }, picks, "Aatrox", "jungle")).toEqual({
            Aatrox: "jungle"
        });
    });
    it("sanitizes partial, stale, banned and empty entries", () => {
        expect(
            sanitizeLanes({ Aatrox: "top", Ban: "mid", Gone: "bot", "": "top" }, picks)
        ).toEqual({ Aatrox: "top" });
        expect(setLane({ Gone: "mid", Ahri: "mid" }, picks, "Ban", "top")).toEqual({
            Ahri: "mid"
        });
        expect(sanitizeLanes({}, picks)).toBeNull();
        expect(sanitizeLanes({ Ban: "top" }, picks)).toBeNull();
    });
    it("handles duplicate mirror lanes deterministically", () => {
        expect(
            setLane({ Aatrox: "top", LeeSin: "top" }, picks, "Aatrox", "jungle")
        ).toEqual({ Aatrox: "jungle", LeeSin: "top" });
        expect(setLane({ Aatrox: "top", LeeSin: "top" }, picks, "Aatrox", "top")).toEqual(
            { Aatrox: "top", LeeSin: "top" }
        );
        expect(setLane({ LeeSin: "mid", Ahri: "mid" }, picks, "Aatrox", "mid")).toEqual({
            Aatrox: "mid"
        });
    });
    it("ignores junk without dropping other valid lanes", () => {
        for (const raw of [
            null,
            undefined,
            false,
            7,
            "top",
            [],
            { Aatrox: 5 },
            { Aatrox: { lane: "top" } },
            { Aatrox: "adc" }
        ]) {
            expect(sanitizeLanes(raw, picks)).toBeNull();
        }
        expect(
            sanitizeLanes({ Aatrox: "top", LeeSin: null, Ahri: "bad" }, picks)
        ).toEqual({ Aatrox: "top" });
    });
    it("reads pick lanes only", () => {
        const lanes = { Aatrox: "top", Ban: "mid" };
        const parsed = sanitizeLanes(lanes, picks);
        expect(laneOf(parsed, picks, 10)).toBe("top");
        for (const slot of [0, 1, 11, 20, -1]) {
            expect(laneOf(parsed, picks, slot)).toBeNull();
        }
        expect(laneOf(null, picks, 10)).toBeNull();
    });
    it("compares maps without order and treats empty forms equally", () => {
        expect(sameLanes(null, {})).toBe(true);
        expect(sameLanes(undefined, null)).toBe(true);
        expect(
            sameLanes({ Ahri: "mid", Jinx: "bot" }, { Jinx: "bot", Ahri: "mid" })
        ).toBe(true);
        expect(sameLanes({ Ahri: "mid" }, null)).toBe(false);
    });
    it("catches malformed lanes in all read schemas with a present null key", () => {
        const draft = {
            id: "draft",
            name: "Game",
            picks,
            type: "canvas",
            public: false,
            owner_id: null,
            firstPick: "blue",
            blueSideTeam: 1
        };
        for (const schema of [
            DraftSchema,
            CanvasDraftInnerSchema,
            CanvasDraftUpdateSchema
        ]) {
            for (const lanes of ["bad", { Aatrox: "adc" }, 3]) {
                const result = schema.parse({ ...draft, lanes });
                expect(result.lanes).toBeNull();
                expect(Object.hasOwn(result, "lanes")).toBe(true);
            }
            expect(schema.parse(draft).lanes).toBeUndefined();
            expect(schema.parse({ ...draft, lanes: { Aatrox: "top" } }).lanes).toEqual({
                Aatrox: "top"
            });
        }
    });
});

describe("lane UI helpers", () => {
    it("maps Bot to the adc glyph and leaves other role names unchanged", () => {
        expect(laneRole("bot")).toBe("adc");
        for (const lane of ["top", "jungle", "mid", "support"]) {
            const parsed = LaneSchema.parse(lane);
            expect(laneRole(parsed)).toBe(lane);
        }
    });
    it("applies the swap before saving and keeps it on success", async () => {
        let lanes: DraftLanes | null = { Aatrox: "top", LeeSin: "jungle" };
        const save = vi.fn(async () => {
            expect(lanes).toEqual({ Aatrox: "jungle", LeeSin: "top" });
        });
        const onError = vi.fn();
        await commitDraftLane({
            read: () => lanes,
            picks,
            champion: "Aatrox",
            lane: "jungle",
            apply: (next) => {
                lanes = next;
            },
            save,
            onError
        });
        expect(save).toHaveBeenCalledOnce();
        expect(onError).not.toHaveBeenCalled();
        expect(lanes).toEqual({ Aatrox: "jungle", LeeSin: "top" });
    });
    it("rolls back failed edits and reports the error", async () => {
        let lanes: DraftLanes | null = { Aatrox: "top" };
        const onError = vi.fn();
        await commitDraftLane({
            read: () => lanes,
            picks,
            champion: "Aatrox",
            lane: null,
            apply: (next) => {
                lanes = next;
            },
            save: async () => {
                throw new Error("offline");
            },
            onError
        });
        expect(lanes).toEqual({ Aatrox: "top" });
        expect(onError).toHaveBeenCalledOnce();
    });
    it("preserves a newer broadcast if the request fails afterwards", async () => {
        let lanes: DraftLanes | null = null;
        await commitDraftLane({
            read: () => lanes,
            picks,
            champion: "Aatrox",
            lane: "top",
            apply: (next) => {
                lanes = next;
            },
            save: async () => {
                lanes = { Aatrox: "mid" };
                throw new Error("late error");
            },
            onError: vi.fn()
        });
        expect(lanes).toEqual({ Aatrox: "mid" });
    });
    it("overlapping failed edits end on the server's lanes when reload is given", async () => {
        const original: DraftLanes = { Aatrox: "top", LeeSin: "jungle", Ahri: "mid" };
        let lanes: DraftLanes | null = { ...original };
        const deferred = () => {
            let reject: (error: Error) => void = () => {};
            const promise = new Promise<void>((_resolve, rej) => {
                reject = rej;
            });
            return { promise, reject };
        };
        const failA = deferred();
        const failB = deferred();
        const common = {
            read: () => lanes,
            picks,
            apply: (next: DraftLanes | null) => {
                lanes = next;
            },
            onError: vi.fn(),
            reload: async () => ({ lanes: { ...original } })
        };
        const a = commitDraftLane({
            ...common,
            champion: "Aatrox",
            lane: "jungle",
            save: () => failA.promise
        });
        const b = commitDraftLane({
            ...common,
            champion: "Ahri",
            lane: "bot",
            save: () => failB.promise
        });
        failA.reject(new Error("offline"));
        await a;
        failB.reject(new Error("offline"));
        await b;
        expect(lanes).toEqual(original);
    });
    it("keeps the local rollback when the reload fails", async () => {
        let lanes: DraftLanes | null = { Aatrox: "top" };
        await commitDraftLane({
            read: () => lanes,
            picks,
            champion: "Aatrox",
            lane: null,
            apply: (next) => {
                lanes = next;
            },
            save: async () => {
                throw new Error("offline");
            },
            onError: vi.fn(),
            reload: async () => {
                throw new Error("still offline");
            }
        });
        expect(lanes).toEqual({ Aatrox: "top" });
    });
});
