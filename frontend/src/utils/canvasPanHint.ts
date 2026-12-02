export const PAN_HINT_STORAGE_KEY = "canvas:hint:pan-moved:v1";

export type PanHintStorage = Pick<Storage, "getItem" | "setItem"> | null;

// Persists for this page load even when storage is disabled or starts throwing.
let shownThisPage = false;

export const shouldShowPanHint = (storage: PanHintStorage): boolean => {
    if (shownThisPage) return false;
    try {
        return storage === null || storage.getItem(PAN_HINT_STORAGE_KEY) === null;
    } catch {
        return true;
    }
};

export const markPanHintShown = (storage: PanHintStorage): void => {
    shownThisPage = true;
    try {
        storage?.setItem(PAN_HINT_STORAGE_KEY, "1");
    } catch {
        // The page-load flag still prevents repeat hints.
    }
};
