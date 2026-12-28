import { describe, expect, it } from "vitest";
import { arrowheadPaths } from "./connectionArrowheads";

const a = { x: 0, y: 0 };
const b = { x: 100, y: 0 };

describe("arrowheadPaths", () => {
    it("draws nothing when no source resolves and there are no vertices", () => {
        // A direct connection whose only source card was just deleted
        // optimistically: this used to throw reading prevPoint.x.
        expect(arrowheadPaths([], [b], [], 1)).toEqual([]);
        expect(arrowheadPaths([null, undefined], [b], [], 1)).toEqual([]);
    });

    it("draws nothing when no source resolves, even with vertices", () => {
        // The path builder draws no line without a source, so there is nothing
        // to cap (main drew a lone arrowhead off the last vertex here).
        expect(arrowheadPaths([], [b], [{ x: 50, y: 50 }], 1)).toEqual([]);
    });

    it("draws nothing without a resolved target", () => {
        expect(arrowheadPaths([a], [], [], 1)).toEqual([]);
        expect(arrowheadPaths([a], [null], [], 1)).toEqual([]);
    });

    it("points from the first resolved source on a direct connection", () => {
        const [path] = arrowheadPaths([null, a], [b], [], 1);
        // Pointing along +x: both wings sit behind the tip (x < 100).
        const nums = path.match(/-?\d+(\.\d+)?/g)!.map(Number);
        expect(nums.slice(0, 2)).toEqual([100, 0]);
        expect(nums[2]).toBeLessThan(100);
        expect(nums[4]).toBeLessThan(100);
    });

    it("points from the last vertex when there are vertices", () => {
        const [path] = arrowheadPaths([a], [b], [{ x: 100, y: -50 }], 1);
        const nums = path.match(/-?\d+(\.\d+)?/g)!.map(Number);
        // Coming down from above: both wings sit above the tip (y < 0).
        expect(nums[3]).toBeLessThan(0);
        expect(nums[5]).toBeLessThan(0);
    });

    it("keeps a 12 screen-px arrow at any zoom", () => {
        const [near] = arrowheadPaths([a], [b], [], 1);
        const [far] = arrowheadPaths([a], [b], [], 0.5);
        const wing = (p: string) => 100 - p.match(/-?\d+(\.\d+)?/g)!.map(Number)[2];
        expect(wing(far)).toBeCloseTo(wing(near) * 2);
    });
});
