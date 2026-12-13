import { describe, expect, it } from "vitest";
import { firstPickSlotIndex } from "./seriesFirstPick";

describe("firstPickSlotIndex", () => {
    it("is blue's first pick slot for blue or unset", () => {
        expect(firstPickSlotIndex("blue")).toBe(10);
        expect(firstPickSlotIndex(undefined)).toBe(10);
        expect(firstPickSlotIndex(null)).toBe(10);
    });
    it("is red's first pick slot for red", () => {
        expect(firstPickSlotIndex("red")).toBe(15);
    });
});
