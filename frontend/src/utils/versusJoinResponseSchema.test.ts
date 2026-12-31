import { describe, it, expect } from "vitest";
import { VersusJoinResponseSchema } from "@draft-sim/shared-types";

// The server answers a failed versusJoin with only { success: false, error }
// (versusHandlers.js: draft not found, manual series, unexpected error). The
// schema must accept that shape, or the client drops the reply as invalid and
// shows a generic "Something went wrong" instead of the server's reason.
describe("VersusJoinResponseSchema", () => {
    it.each([
        "Versus draft not found",
        "This series does not support live sessions",
        "Failed to join versus session"
    ])("accepts the server's failure reply: %s", (error) => {
        const parsed = VersusJoinResponseSchema.safeParse({ success: false, error });
        expect(parsed.success).toBe(true);
        if (parsed.success && !parsed.data.success) {
            expect(parsed.data.error).toBe(error);
        }
    });

    it("still rejects a success reply that lacks the session data", () => {
        expect(VersusJoinResponseSchema.safeParse({ success: true }).success).toBe(false);
    });

    it("rejects a failure reply without an error message", () => {
        expect(VersusJoinResponseSchema.safeParse({ success: false }).success).toBe(false);
    });
});
