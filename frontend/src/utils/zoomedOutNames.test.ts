import { describe, expect, it } from "vitest";
import { cardModeFor, zoomedOutCssZoom } from "./zoomedOutNames";

describe("cardModeFor", () => {
    it("draws the name header only while the LOD is on", () => {
        expect(cardModeFor(true)).toBe("name");
        expect(cardModeFor(false)).toBe(null);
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
