import { describe, expect, it } from "vitest";
import { rowRevisionsBehind, sumRowRevisions } from "./canvasRowRevisions";

const drafts = (...versions: number[]) =>
    versions.map((v) => ({ Draft: { picksVersion: v } }));
const pools = (...versions: number[]) => versions.map((v) => ({ Pool: { version: v } }));

describe("row revisions (picks / pools) in the version poll", () => {
    it("sums the revisions the client holds", () => {
        expect(sumRowRevisions(drafts(2, 3), pools(4))).toEqual({ picks: 5, pools: 4 });
        expect(sumRowRevisions([{ Draft: {} }], [])).toEqual({ picks: 0, pools: 0 });
    });

    it("a dropped last pick event: the server's sum is ahead", () => {
        const local = sumRowRevisions(drafts(2, 3), pools(4));
        expect(rowRevisionsBehind(local, { picksRevision: 6, poolsRevision: 4 })).toBe(
            true
        );
    });

    it("a dropped last pool event: the server's sum is ahead", () => {
        const local = sumRowRevisions(drafts(2, 3), pools(4));
        expect(rowRevisionsBehind(local, { picksRevision: 5, poolsRevision: 5 })).toBe(
            true
        );
    });

    it("in step, or the server read a moment earlier, or an older backend: nothing to do", () => {
        const local = sumRowRevisions(drafts(2, 3), pools(4));
        expect(rowRevisionsBehind(local, { picksRevision: 5, poolsRevision: 4 })).toBe(
            false
        );
        expect(rowRevisionsBehind(local, { picksRevision: 4, poolsRevision: 3 })).toBe(
            false
        );
        expect(rowRevisionsBehind(local, {})).toBe(false);
    });
});
