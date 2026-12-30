import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { ApiError, apiPut } from "./apiClient";

// Round 6, MEDIUM 4: a refused PUT carries the server's `error` text, so the
// caller can show why.
vi.mock("solid-toast", () => ({
    default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() })
}));

afterEach(() => vi.unstubAllGlobals());

describe("apiPut errors", () => {
    test("a 400 with an error body rejects with that reason", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(JSON.stringify({ error: "No." }), { status: 400 })
            )
        );
        const error = await apiPut("/x", {}, z.unknown()).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(400);
        expect((error as ApiError).serverMessage).toBe("No.");
    });

    test("a body that is not JSON leaves no reason", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("oops", { status: 502 }))
        );
        const error = await apiPut("/x", {}, z.unknown()).catch((e: unknown) => e);
        expect((error as ApiError).status).toBe(502);
        expect((error as ApiError).serverMessage).toBeUndefined();
    });
});

// Merge of #33 and #40: a 413 keeps both the server's reason (serverMessage)
// and the readable message that #40 gives oversized bodies.
describe("apiPut 413", () => {
    test("carries the server's reason as both message and serverMessage", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(JSON.stringify({ error: "Too big (max 1 MB)" }), {
                        status: 413
                    })
            )
        );
        const error = await apiPut("/x", {}, z.unknown()).catch((e: unknown) => e);
        expect((error as ApiError).status).toBe(413);
        expect((error as ApiError).message).toBe("Too big (max 1 MB)");
        expect((error as ApiError).serverMessage).toBe("Too big (max 1 MB)");
    });

    test("a 413 without a JSON reason says the request was too large", async () => {
        vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 413 })));
        const error = await apiPut("/x", {}, z.unknown()).catch((e: unknown) => e);
        expect((error as ApiError).message).toBe("Request too large");
        expect((error as ApiError).serverMessage).toBeUndefined();
    });
});
