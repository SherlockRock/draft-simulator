import { afterEach, expect, it, vi } from "vitest";

const init = vi.hoisted(() => vi.fn());
vi.mock("posthog-js", () => ({
    default: { init, identify: vi.fn(), reset: vi.fn(), capture: vi.fn() }
}));

afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
});

it("captures a pageview on every in-app route change, not only the first load", async () => {
    vi.stubEnv("VITE_POSTHOG_KEY", "phc_test");
    const { initAnalytics } = await import("./analytics");
    initAnalytics();
    expect(init).toHaveBeenCalledExactlyOnceWith(
        "phc_test",
        expect.objectContaining({
            capture_pageview: "history_change",
            capture_pageleave: true
        })
    );
});
