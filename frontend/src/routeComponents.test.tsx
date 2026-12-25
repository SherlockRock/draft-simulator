// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { RouteSectionProps } from "@solidjs/router";
import { lazyRoute } from "./components/lazyRoute";
import * as routes from "./routeComponents";

vi.mock("lucide-solid", () => ({
    LoaderCircle: () => null,
    RefreshCw: () => null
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

const lazyWorkflows = {
    DraftWorkflow: routes.DraftWorkflow,
    VersusWorkflow: routes.VersusWorkflow,
    NavigatorWorkflow: routes.NavigatorWorkflow,
    ScoutView: routes.ScoutView
};

describe.each(Object.keys(routes.workflowLoaders))("lazy route %s", (name) => {
    const loader = Object.entries(routes.workflowLoaders).find(
        ([key]) => key === name
    )?.[1];
    const Route = Object.entries(lazyWorkflows).find(([key]) => key === name)?.[1];

    it("renders through the loader", async () => {
        expect(Route?.preload).toBeTypeOf("function");
        if (!Route) return;
        render(() => <Route {...routeProps} />);
        expect(await screen.findByText(`${name} loaded`)).toBeTruthy();
    });

    it("recovers through the error path when its chunk fails once", async () => {
        if (!loader) throw new Error(`no loader for ${name}`);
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

it("only lazyRoute workflows are prefetched, never solid-js lazy() pages", () => {
    const prefetched = [
        ...routes.versusEntryRoutes,
        ...routes.navigatorEntryRoutes,
        ...routes.nextLikelyRoutes("/canvas/c1")
    ];
    const workflows: object[] = Object.values(lazyWorkflows);
    for (const route of prefetched) expect(workflows).toContain(route);
});

it("every workflow loader has an exported lazy route", () => {
    expect(Object.keys(lazyWorkflows).sort()).toEqual(
        Object.keys(routes.workflowLoaders).sort()
    );
});

it("prefetches a draft when on a canvas, nothing elsewhere", () => {
    expect(routes.nextLikelyRoutes("/canvas/c1")).toEqual([routes.DraftWorkflow]);
    expect(routes.nextLikelyRoutes("/canvas/c1/draft/d1")).toEqual([]);
    expect(routes.nextLikelyRoutes("/canvas/dashboard")).toEqual([]);
    expect(routes.nextLikelyRoutes("/")).toEqual([]);
    expect(routes.nextLikelyRoutes("/versus")).toEqual([]);
});
