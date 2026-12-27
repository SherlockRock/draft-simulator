// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { RouteSectionProps } from "@solidjs/router";
import { lazyRoute, LazyRouteComponent } from "./components/lazyRoute";
import * as routes from "./routeComponents";

vi.mock("lucide-solid", () => ({
    LoaderCircle: () => null,
    RefreshCw: () => null
}));
vi.mock("./ShareCanvasPage", () => ({ default: () => "ShareCanvasPage loaded" }));
vi.mock("./pages/HomePage", () => ({ default: () => "HomePage loaded" }));
vi.mock("./pages/SettingsPage", () => ({ default: () => "SettingsPage loaded" }));
vi.mock("./pages/TeamsPage", () => ({ default: () => "TeamsPage loaded" }));
vi.mock("./pages/CanvasFlowDashboard", () => ({
    default: () => "CanvasFlowDashboard loaded"
}));
vi.mock("./pages/VersusFlowDashboard", () => ({
    default: () => "VersusFlowDashboard loaded"
}));
vi.mock("./pages/DraftDetailView", () => ({ default: () => "DraftDetailView loaded" }));
vi.mock("./pages/CanvasDetailView", () => ({
    default: () => "CanvasDetailView loaded"
}));
vi.mock("./pages/VersusSeriesOverview", () => ({
    default: () => "VersusSeriesOverview loaded"
}));
vi.mock("./pages/VersusRoleSelection", () => ({
    default: () => "VersusRoleSelection loaded"
}));
vi.mock("./pages/VersusDraftView", () => ({ default: () => "VersusDraftView loaded" }));
vi.mock("./pages/NavigatorDashboard", () => ({
    default: () => "NavigatorDashboard loaded"
}));
vi.mock("./pages/NavigatorSessionView", () => ({
    default: () => "NavigatorSessionView loaded"
}));
vi.mock("./workflows/DraftWorkflow", () => ({ default: () => "DraftWorkflow loaded" }));
vi.mock("./workflows/VersusWorkflow", () => ({ default: () => "VersusWorkflow loaded" }));
vi.mock("./workflows/NavigatorWorkflow", () => ({
    default: () => "NavigatorWorkflow loaded"
}));
vi.mock("./components/scouting/ScoutView", () => ({ default: () => "ScoutView loaded" }));

afterEach(() => {
    cleanup();
});

const routeProps: RouteSectionProps = {
    params: {},
    location: { pathname: "/", search: "", hash: "", query: {}, state: null, key: "" },
    data: undefined
};

const exported = routes as unknown as Record<string, LazyRouteComponent | undefined>;
const names = Object.keys(routes.routeLoaders) as (keyof typeof routes.routeLoaders)[];

it("covers all 17 code-split routes", () => {
    expect(names).toHaveLength(17);
});

describe.each(names)("route %s", (name) => {
    const loader = routes.routeLoaders[name];
    const Route = exported[name];

    it("is a lazyRoute that renders through its loader", async () => {
        expect(Route?.preload).toBeTypeOf("function");
        if (!Route) return;
        render(() => <Route {...routeProps} />);
        expect(await screen.findByText(`${name} loaded`)).toBeTruthy();
    });

    it("recovers through the error path when its chunk fails once", async () => {
        let attempts = 0;
        const Flaky = lazyRoute(() => {
            attempts += 1;
            return attempts === 1
                ? Promise.reject(
                      new TypeError("Failed to fetch dynamically imported module")
                  )
                : loader();
        });
        render(() => <Flaky {...routeProps} />);
        fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
        expect(await screen.findByText(`${name} loaded`)).toBeTruthy();
        expect(attempts).toBe(2);
    });
});

it("prefetch lists only name exported lazy routes", () => {
    const prefetched = [
        ...routes.versusEntryRoutes,
        ...routes.navigatorEntryRoutes,
        ...routes.nextLikelyRoutes("/canvas/c1")
    ];
    const all: object[] = names.map((name) => exported[name] as object);
    for (const route of prefetched) expect(all).toContain(route);
});

it("nav entries warm the workflow and the dashboard it opens on", () => {
    expect(routes.versusEntryRoutes).toEqual([
        routes.VersusWorkflow,
        routes.VersusFlowDashboard
    ]);
    expect(routes.navigatorEntryRoutes).toEqual([
        routes.NavigatorWorkflow,
        routes.NavigatorDashboard
    ]);
});

it("prefetches a draft when on a canvas, nothing elsewhere", () => {
    expect(routes.nextLikelyRoutes("/canvas/c1")).toEqual([
        routes.DraftWorkflow,
        routes.DraftDetailView
    ]);
    expect(routes.nextLikelyRoutes("/canvas/c1/draft/d1")).toEqual([]);
    expect(routes.nextLikelyRoutes("/canvas/dashboard")).toEqual([]);
    expect(routes.nextLikelyRoutes("/")).toEqual([]);
    expect(routes.nextLikelyRoutes("/versus")).toEqual([]);
});
