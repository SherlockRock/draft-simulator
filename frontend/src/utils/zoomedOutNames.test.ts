import { describe, expect, it } from "vitest";
import {
    BAND_LINE_EM,
    DEFAULT_ZOOMED_OUT_TUNING,
    cardModeFor,
    zoomedOutBandFont,
    zoomedOutCssZoom
} from "./zoomedOutNames";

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

describe("zoomedOutBandFont", () => {
    it("is 14px on screen, capped by one line of the band and by the box's width", () => {
        expect(DEFAULT_ZOOMED_OUT_TUNING.groupNameMinPx).toBe(14);
        // A series band (170.5) in a Bo1 of wide cards (700).
        expect(zoomedOutBandFont(170.5, 700)).toBe(
            `min(calc(var(--zo-group, 14px) / var(--cz, 1)), ${
                Math.round((170.5 / BAND_LINE_EM) * 100) / 100
            }px, 77px)`
        );
    });

    it("lets a narrow box cap the font before its band does", () => {
        // A free group's 46px band in a 200px-wide group: 0.11 * 200 = 22 < 28.75.
        expect(zoomedOutBandFont(46, 200)).toContain(", 28.75px, 22px)");
    });
});
