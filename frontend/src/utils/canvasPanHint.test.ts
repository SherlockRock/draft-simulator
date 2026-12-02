import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanHintStorage } from "./canvasPanHint";

const memoryStorage = (): NonNullable<PanHintStorage> => {
    const values = new Map<string, string>();
    return {
        getItem: vi.fn((key: string) => values.get(key) ?? null),
        setItem: vi.fn((key: string, value: string) => {
            values.set(key, value);
        })
    };
};

describe("pan hint", () => {
    beforeEach(() => {
        vi.resetModules();
    });

    it("shows until marked and persists the versioned key across page loads", async () => {
        const storage = memoryStorage();
        const hint = await import("./canvasPanHint");
        expect(hint.PAN_HINT_STORAGE_KEY).toBe("canvas:hint:pan-moved:v1");
        expect(hint.shouldShowPanHint(storage)).toBe(true);
        expect(hint.shouldShowPanHint(storage)).toBe(true);
        hint.markPanHintShown(storage);
        expect(storage.setItem).toHaveBeenCalledWith("canvas:hint:pan-moved:v1", "1");
        expect(hint.shouldShowPanHint(storage)).toBe(false);

        vi.resetModules();
        const nextPage = await import("./canvasPanHint");
        expect(nextPage.shouldShowPanHint(storage)).toBe(false);
    });

    it("does not show if a previous page stored the marker", async () => {
        const storage = memoryStorage();
        storage.setItem("canvas:hint:pan-moved:v1", "1");
        const hint = await import("./canvasPanHint");
        expect(hint.shouldShowPanHint(storage)).toBe(false);
    });

    it("falls back to once per page when storage is null", async () => {
        const hint = await import("./canvasPanHint");
        expect(hint.shouldShowPanHint(null)).toBe(true);
        hint.markPanHintShown(null);
        expect(hint.shouldShowPanHint(null)).toBe(false);
        vi.resetModules();
        expect((await import("./canvasPanHint")).shouldShowPanHint(null)).toBe(true);
    });

    it("catches throwing reads and writes and still shows at most once per page", async () => {
        const storage = {
            getItem: vi.fn(() => {
                throw new Error("storage unavailable");
            }),
            setItem: vi.fn(() => {
                throw new Error("storage unavailable");
            })
        };
        const hint = await import("./canvasPanHint");
        expect(hint.shouldShowPanHint(storage)).toBe(true);
        expect(() => hint.markPanHintShown(storage)).not.toThrow();
        expect(hint.shouldShowPanHint(storage)).toBe(false);
        expect(storage.getItem).toHaveBeenCalledTimes(1);
        expect(storage.setItem).toHaveBeenCalledTimes(1);
    });

    it("keeps the page flag if the read works but persisting fails", async () => {
        const storage = {
            getItem: () => null,
            setItem: () => {
                throw new Error("quota exceeded");
            }
        };
        const hint = await import("./canvasPanHint");
        expect(hint.shouldShowPanHint(storage)).toBe(true);
        hint.markPanHintShown(storage);
        expect(hint.shouldShowPanHint(storage)).toBe(false);
        expect(hint.shouldShowPanHint(memoryStorage())).toBe(false);
        expect(hint.shouldShowPanHint(null)).toBe(false);
    });
});
