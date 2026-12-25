import { describe, expect, it } from "vitest";
import { createRoot } from "solid-js";
import { useFilterableItems, useMultiFilterableItems } from "./useFilterableItems";

const items = [
    { id: "a", name: "Ahri" },
    { id: "b", name: "Annie" },
    { id: "c", name: "Brand" },
    { id: "d", name: "Braum" }
];
const categoryMap = { mage: [0, 1, 2], support: [1, 3] };

describe("useMultiFilterableItems", () => {
    it("returns the same wrapper object for an item across searches and category toggles", () => {
        createRoot((dispose) => {
            const f = useMultiFilterableItems({ items, categoryMap });
            const all = f.filteredItems();
            expect(all.map((w) => w.originalIndex)).toEqual([0, 1, 2, 3]);

            f.setSearchText("an");
            expect(f.filteredItems().map((w) => w.item.id)).toEqual(["b", "c"]);
            expect(f.filteredItems()[0]).toBe(all[1]);
            expect(f.filteredItems()[1]).toBe(all[2]);

            f.setSearchText("");
            f.toggleCategory("support");
            expect(f.filteredItems()).toEqual([all[1], all[3]]);
            expect(f.filteredItems()[1]).toBe(all[3]);

            f.toggleCategory("mage");
            expect(f.filteredItems().map((w) => w.item.id)).toEqual(["a", "b", "c", "d"]);
            f.setSearchText("br");
            expect(f.filteredItems()).toEqual([all[2], all[3]]);
            expect(f.filteredItems()[0]).toBe(all[2]);

            f.clearFilters();
            f.filteredItems().forEach((w, i) => expect(w).toBe(all[i]));
            dispose();
        });
    });
});

describe("useFilterableItems", () => {
    it("returns the same wrapper object for an item across searches and categories", () => {
        createRoot((dispose) => {
            const f = useFilterableItems({ items, categoryMap });
            const all = f.filteredItems();
            f.setSelectedCategory("support");
            expect(f.filteredItems()[0]).toBe(all[1]);
            f.setSearchText("bra");
            expect(f.filteredItems()).toEqual([all[3]]);
            expect(f.filteredItems()[0]).toBe(all[3]);
            f.clearFilters();
            f.filteredItems().forEach((w, i) => expect(w).toBe(all[i]));
            dispose();
        });
    });
});
