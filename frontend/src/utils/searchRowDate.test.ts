import { describe, expect, it } from "vitest";
import { formatRowDate, rowDateTitle } from "./searchRowDate";

describe("formatRowDate", () => {
    const now = new Date(2026, 11, 14);

    it("shows month and day for this year", () => {
        expect(formatRowDate(new Date(2026, 2, 4, 18).toISOString(), now)).toBe(
            new Date(2026, 2, 4).toLocaleDateString(undefined, {
                month: "short",
                day: "numeric"
            })
        );
    });

    it("adds the year for an earlier year", () => {
        const label = formatRowDate(new Date(2025, 2, 4, 18).toISOString(), now);
        expect(label).toContain("2025");
    });
});

describe("rowDateTitle", () => {
    const iso = new Date(2026, 2, 4, 18, 12).toISOString();

    it("says played, with the time, for a played date", () => {
        const title = rowDateTitle(iso, "played");
        expect(title.startsWith("Played ")).toBe(true);
        expect(title).toContain("2026");
        expect(title).toContain(
            new Date(iso).toLocaleTimeString(undefined, {
                hour: "2-digit",
                minute: "2-digit"
            })
        );
    });

    it("says added to canvas otherwise", () => {
        expect(rowDateTitle(iso, "added").startsWith("Added to canvas ")).toBe(true);
    });
});
