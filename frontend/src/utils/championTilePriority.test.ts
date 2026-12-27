import { expect, it } from "vitest";
import { HIGH_PRIORITY_TILE_COUNT, tileFetchPriority } from "./championTilePriority";

it("fetches the first rows of the grid at high priority and the rest at low", () => {
    expect(tileFetchPriority(0)).toBe("high");
    expect(tileFetchPriority(HIGH_PRIORITY_TILE_COUNT - 1)).toBe("high");
    expect(tileFetchPriority(HIGH_PRIORITY_TILE_COUNT)).toBe("low");
    expect(tileFetchPriority(169)).toBe("low");
});
