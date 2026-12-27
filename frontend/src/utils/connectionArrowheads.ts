type Point = { x: number; y: number };

/**
 * SVG paths for the arrowhead at each resolved target of a connection.
 *
 * Endpoints resolve to nothing while their card, group or note is gone (e.g.
 * just after an optimistic delete, before the server prunes the connection).
 * An arrowhead needs a point to come from: the last vertex, else the first
 * resolved source. With neither there is no line to cap, so no arrowhead,
 * matching the path builder, which also draws nothing without a source.
 */
export function arrowheadPaths(
    sources: (Point | null | undefined)[],
    targets: (Point | null | undefined)[],
    vertices: Point[],
    zoom: number
): string[] {
    if (sources.length === 0 || targets.length === 0) return [];
    const from =
        vertices.length > 0
            ? vertices[vertices.length - 1]
            : sources.find((src): src is Point => src != null);
    if (!from) return [];

    // 12 screen px, expressed in world units
    const arrowLength = 12 / zoom;
    return targets
        .filter((tgt): tgt is Point => tgt != null)
        .map((tgt) => {
            const angle = Math.atan2(tgt.y - from.y, tgt.x - from.x);
            const x1 = tgt.x - arrowLength * Math.cos(angle - Math.PI / 6);
            const y1 = tgt.y - arrowLength * Math.sin(angle - Math.PI / 6);
            const x2 = tgt.x - arrowLength * Math.cos(angle + Math.PI / 6);
            const y2 = tgt.y - arrowLength * Math.sin(angle + Math.PI / 6);
            return `M ${tgt.x} ${tgt.y} L ${x1} ${y1} L ${x2} ${y2} Z`;
        });
}
