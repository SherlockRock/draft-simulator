import { describe, expect, it } from "vitest";
import { cardModeFor, groupLabelsOn, zoomedOutCssZoom } from "./zoomedOutNames";

describe("cardModeFor / groupLabelsOn", () => {
    it("draws the look only while the LOD is on, never when off", () => {
        expect(cardModeFor("thirds", true)).toBe("thirds");
        expect(cardModeFor("name", true)).toBe("name");
        expect(cardModeFor("thirds", false)).toBe(null);
        expect(cardModeFor("off", true)).toBe(null);
    });

    it("shows group names with either look while the LOD is on", () => {
        expect(groupLabelsOn("thirds", true)).toBe(true);
        expect(groupLabelsOn("name", true)).toBe(true);
        expect(groupLabelsOn("name", false)).toBe(false);
        expect(groupLabelsOn("off", true)).toBe(false);
    });
});

describe("zoomedOutCssZoom", () => {
    it("is 1 at and above zoom 1, and for unusable input", () => {
        expect(zoomedOutCssZoom(1)).toBe(1);
        expect(zoomedOutCssZoom(2.5)).toBe(1);
        expect(zoomedOutCssZoom(Number.NaN)).toBe(1);
        expect(zoomedOutCssZoom(0)).toBe(1);
    });

    it("stays within ~2% of the real zoom", () => {
        for (const zoom of [0.1, 0.13, 0.27, 0.42, 0.5, 0.79, 0.95]) {
            expect(Math.abs(zoomedOutCssZoom(zoom) / zoom - 1)).toBeLessThan(0.021);
        }
    });

    it("collapses nearby zooms onto the same step", () => {
        expect(zoomedOutCssZoom(0.3001)).toBe(zoomedOutCssZoom(0.3002));
    });
});
