/** Search result row dates (Rourke, 2026-12-14). */

/** "Dec 3", with the year when it isn't this year ("Dec 3, 2025"). */
export const formatRowDate = (iso: string, now: Date = new Date()): string => {
    const date = new Date(iso);
    return date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {})
    });
};

/** Hover text: a played date gets its time too, a canvas date says so. */
export const rowDateTitle = (iso: string, kind: "played" | "added" | null): string => {
    const date = new Date(iso);
    const day = date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric"
    });
    if (kind !== "played") return `Added to canvas ${day}`;
    const time = date.toLocaleTimeString(undefined, {
        hour: "2-digit",
        minute: "2-digit"
    });
    return `Played ${day}, ${time}`;
};
