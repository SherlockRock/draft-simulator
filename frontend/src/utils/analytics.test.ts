import { afterEach, beforeEach, expect, it, vi } from "vitest";

const posthog = vi.hoisted(() => ({
    init: vi.fn(),
    identify: vi.fn(),
    reset: vi.fn(),
    capture: vi.fn()
}));
vi.mock("posthog-js", () => ({ default: posthog }));

const boom = () => {
    throw new Error("posthog failed");
};

beforeEach(() => {
    // analytics.ts keeps its initialised flag in module state; start each test fresh.
    vi.resetModules();
    vi.stubEnv("VITE_POSTHOG_KEY", "phc_test");
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
});

it("captures a pageview on every in-app route change, not only the first load", async () => {
    const { initAnalytics } = await import("./analytics");
    initAnalytics();
    expect(posthog.init).toHaveBeenCalledExactlyOnceWith(
        "phc_test",
        expect.objectContaining({
            capture_pageview: "history_change",
            capture_pageleave: true
        })
    );
});

it("never lets a posthog error reach the caller", async () => {
    const { initAnalytics, identifyUser, resetUser, track } = await import("./analytics");
    initAnalytics();
    posthog.capture.mockImplementation(boom);
    posthog.identify.mockImplementation(boom);
    posthog.reset.mockImplementation(boom);

    expect(() => track("team_created")).not.toThrow();
    expect(() => identifyUser("u1", { name: "Test" })).not.toThrow();
    expect(() => resetUser()).not.toThrow();
});

it("a failing init leaves analytics off instead of breaking start-up", async () => {
    const { initAnalytics, track } = await import("./analytics");
    posthog.init.mockImplementation(boom);

    expect(() => initAnalytics()).not.toThrow();
    track("team_created");
    expect(posthog.capture).not.toHaveBeenCalled();
});

it("an action the server accepted still resolves when capture throws", async () => {
    const { initAnalytics } = await import("./analytics");
    const { createTeam } = await import("./actions");
    initAnalytics();
    posthog.capture.mockImplementation(boom);
    const team = { id: "t1", owner_id: "u1", name: "Team", region: "na1" };
    vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(new Response(JSON.stringify(team), { status: 200 })))
    );

    await expect(createTeam("Team")).resolves.toMatchObject({ id: "t1", name: "Team" });
    expect(posthog.capture).toHaveBeenCalledWith("team_created", undefined);
});
