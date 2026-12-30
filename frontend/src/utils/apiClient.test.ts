import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, resetAuthExpired } from "./apiClient";
import { importJsonToCanvas } from "./actions";

// Small-fixes item 12: an over-limit import used to surface as the bare
// "API error: 413". The JSON import panel toasts error.message, so a 413
// must carry the server's reason.

afterEach(() => {
    resetAuthExpired();
    vi.unstubAllGlobals();
});

const runImport = () =>
    importJsonToCanvas({
        canvasId: "canvas-1",
        data: { drafts: [], versusSeries: [] },
        options: { dedupeStrategy: "skip" }
    });

describe("413 responses", () => {
    it("carry the server's JSON error as the message", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                new Response(JSON.stringify({ error: "Import too large (max 10 MB)" }), {
                    status: 413,
                    headers: { "Content-Type": "application/json" }
                })
            )
        );

        const error = await runImport().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(413);
        expect((error as ApiError).message).toBe("Import too large (max 10 MB)");
    });

    it("fall back to a readable message when the 413 body is not JSON", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                new Response("<html>413 Request Entity Too Large</html>", {
                    status: 413,
                    headers: { "Content-Type": "text/html" }
                })
            )
        );

        const error = await runImport().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(413);
        expect((error as ApiError).message).toBe("Request too large");
    });

    it("leave other statuses' messages unchanged", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                new Response(JSON.stringify({ error: "Canvas not found" }), { status: 404 })
            )
        );

        const error = await runImport().catch((e: unknown) => e);
        expect((error as ApiError).message).toBe("API error: 404");
    });
});
