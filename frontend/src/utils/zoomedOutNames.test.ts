import { describe, expect, it } from "vitest";
import {
    cardModeFor,
    groupLabelsOn,
    nextGrowState,
    zoomedOutCssZoom
} from "./zoomedOutNames";

describe("zoomed-out name bands", () => {
    it("turns on below enterZoom and off only above enterZoom × 1.1", () => {
        expect(nextGrowState(false, 0.62, 0.6)).toBe(false);
        expect(nextGrowState(false, 0.59, 0.6)).toBe(true);
        expect(nextGrowState(true, 0.65, 0.6)).toBe(true);
        expect(nextGrowState(true, 0.67, 0.6)).toBe(false);
    });

    it("holds its state on an unusable zoom", () => {
        expect(nextGrowState(true, Number.NaN, 0.6)).toBe(true);
        expect(nextGrowState(false, 0, 0.6)).toBe(false);
    });
});

describe("cardModeFor / groupLabelsOn", () => {
    it("draws the header only for grow inside the band", () => {
        expect(cardModeFor("grow", true)).toBe("header");
        expect(cardModeFor("grow", false)).toBe(null);
        expect(cardModeFor("off", true)).toBe(null);
    });

    it("shows group names only for grow inside the band", () => {
        expect(groupLabelsOn("grow", true)).toBe(true);
        expect(groupLabelsOn("grow", false)).toBe(false);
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
