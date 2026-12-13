import { describe, expect, it } from "vitest";
import {
    cardModeFor,
    groupLabelsOn,
    nextGrowState,
    nextTileState,
    zoomedOutCssZoom
} from "./zoomedOutNames";

describe("zoomed-out name bands", () => {
    it("grow turns on below 0.8 and off only above 0.88", () => {
        expect(nextGrowState(false, 0.85)).toBe(false);
        expect(nextGrowState(false, 0.79)).toBe(true);
        expect(nextGrowState(true, 0.85)).toBe(true);
        expect(nextGrowState(true, 0.9)).toBe(false);
    });

    it("tile turns on below 0.5 and off only above 0.575", () => {
        expect(nextTileState(false, 0.55)).toBe(false);
        expect(nextTileState(false, 0.49)).toBe(true);
        expect(nextTileState(true, 0.55)).toBe(true);
        expect(nextTileState(true, 0.6)).toBe(false);
    });

    it("holds its state on an unusable zoom", () => {
        expect(nextGrowState(true, Number.NaN)).toBe(true);
        expect(nextTileState(false, 0)).toBe(false);
    });
});

describe("cardModeFor / groupLabelsOn", () => {
    it("maps each look to what a card draws", () => {
        expect(cardModeFor("grow", true, true)).toBe("header");
        expect(cardModeFor("grow", false, true)).toBe(null);
        expect(cardModeFor("tile", true, true)).toBe("tile");
        expect(cardModeFor("tile", true, false)).toBe(null);
        expect(cardModeFor("off", true, true)).toBe(null);
    });

    it("shows group labels on the grow band in both looks, never when off", () => {
        expect(groupLabelsOn("grow", true)).toBe(true);
        expect(groupLabelsOn("tile", true)).toBe(true);
        expect(groupLabelsOn("tile", false)).toBe(false);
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
