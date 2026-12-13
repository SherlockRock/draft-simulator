import { describe, expect, it } from "vitest";
import { winnerColumn } from "./seriesResult";

describe("winnerColumn", () => {
    it("puts a blue win on the left and a red win on the right", () => {
        expect(winnerColumn("blue")).toBe("left");
        expect(winnerColumn("red")).toBe("right");
    });
    it("is null for a game without a winner", () => {
        expect(winnerColumn(null)).toBeNull();
        expect(winnerColumn(undefined)).toBeNull();
    });
});
