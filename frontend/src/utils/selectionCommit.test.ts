import { afterEach, expect, it, vi } from "vitest";
import { updateCanvasDraftPositions } from "./actions";

afterEach(() => vi.unstubAllGlobals());

it("persists a mixed selection, including pools, through one position request", async () => {
    const fetch = vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({ success: true })));
    vi.stubGlobal("fetch", fetch);
    const payload = {
        positions: [{ draft_id: "draft", positionX: 10, positionY: 20 }],
        groups: [{ id: "group", positionX: 30, positionY: 40 }],
        annotations: [{ id: "note", positionX: 50, positionY: 60 }],
        pools: [{ id: "pool", positionX: 70, positionY: 80 }]
    };

    await expect(
        updateCanvasDraftPositions({ canvasId: "canvas", ...payload })
    ).resolves.toEqual({ success: true });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/canvas/canvas/draft-positions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
            positions: payload.positions,
            annotations: payload.annotations,
            pools: payload.pools,
            groups: payload.groups
        })
    });
});
