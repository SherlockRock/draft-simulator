// The draft champion grid renders ~170 portraits at once. Over HTTP/1.1 (6
// connections per host) the browser would fetch them in no useful order, so the
// rows on screen could arrive last. Native loading="lazy" doesn't help: Chromium
// loads lazy images up to ~2,500 px away on slow connections, which is nearly the
// whole grid. Instead, the first rows (enough to fill a tall screen at 5 columns)
// are fetched at high priority and the rest at low priority. HTTP/2 handles this
// ordering itself; the hint just matches it.
export const HIGH_PRIORITY_TILE_COUNT = 50;

export function tileFetchPriority(index: number): "high" | "low" {
    return index < HIGH_PRIORITY_TILE_COUNT ? "high" : "low";
}
