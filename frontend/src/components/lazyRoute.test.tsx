// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { RouteSectionProps } from "@solidjs/router";
import {
    lazyRoute,
    prefetchOnIntent,
    prefetchRoutesWhenIdle,
    shouldPrefetch
} from "./lazyRoute";

vi.mock("lucide-solid", () => ({
    LoaderCircle: () => null,
    RefreshCw: () => null
}));

afterEach(() => {
    cleanup();
});

const routeProps: RouteSectionProps = {
    params: { id: "c1" },
    location: { pathname: "/", search: "", hash: "", query: {}, state: null, key: "" },
    data: undefined
};

const Page = (props: RouteSectionProps) => <p>page {props.params.id}</p>;

it("renders the loaded component with the route props", async () => {
    const Route = lazyRoute(() => Promise.resolve({ default: Page }));
    render(() => <Route {...routeProps} />);
    expect(await screen.findByText("page c1")).toBeTruthy();
});

it("shows a retry prompt when the chunk fails to load, and retrying fetches again", async () => {
    const load = vi
        .fn<() => Promise<{ default: typeof Page }>>()
        .mockRejectedValueOnce(
            new TypeError("Failed to fetch dynamically imported module")
        )
        .mockResolvedValue({ default: Page });
    const Route = lazyRoute(load);
    render(() => <Route {...routeProps} />);

    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByRole("alert").textContent).toContain("This page couldn't load");

    fireEvent.click(retry);
    expect(await screen.findByText("page c1")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
});

it("loads the chunk once, and preload warms it for the first render", async () => {
    const load = vi.fn(() => Promise.resolve({ default: Page }));
    const Route = lazyRoute(load);
    await Route.preload();
    render(() => <Route {...routeProps} />);
    // Already loaded: rendered synchronously, no spinner frame.
    expect(screen.getByText("page c1")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
});

type Load = () => Promise<{ default: typeof Page }>;
const chunkError = () => new TypeError("Failed to fetch dynamically imported module");
const runNow = (run: () => void) => run();
const now = { start: runNow };
const online = { ...now, nav: { onLine: true } };
// Lets every queued promise callback run.
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

it("keeps showing the prompt while retries keep failing, then recovers", async () => {
    const load = vi
        .fn<Load>()
        .mockRejectedValueOnce(chunkError())
        .mockRejectedValueOnce(chunkError())
        .mockResolvedValue({ default: Page });
    const Route = lazyRoute(load);
    render(() => <Route {...routeProps} />);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await flush();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("page c1")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(load).toHaveBeenCalledTimes(3);
});

it("shares one download between preload and a render that starts meanwhile", async () => {
    const load = vi.fn<Load>(() => Promise.resolve({ default: Page }));
    const Route = lazyRoute(load);
    const warming = Route.preload();
    render(() => <Route {...routeProps} />);
    await warming;
    expect(await screen.findByText("page c1")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
});

it("a failed preload is forgotten, so opening the route fetches again", async () => {
    const load = vi
        .fn<Load>()
        .mockRejectedValueOnce(chunkError())
        .mockResolvedValue({ default: Page });
    const Route = lazyRoute(load);
    await expect(Route.preload()).rejects.toThrow(TypeError);
    render(() => <Route {...routeProps} />);
    expect(await screen.findByText("page c1")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
});

it("waits for the idle trigger, then prefetches the given routes", () => {
    const loadA = vi.fn<Load>(() => Promise.resolve({ default: Page }));
    const loadB = vi.fn<Load>(() => Promise.resolve({ default: Page }));
    let trigger: () => void = () => undefined;
    prefetchRoutesWhenIdle([lazyRoute(loadA), lazyRoute(loadB)], {
        ...online,
        start: (run) => {
            trigger = run;
        }
    });
    expect(loadA).not.toHaveBeenCalled();
    trigger();
    expect(loadA).toHaveBeenCalledTimes(1);
    expect(loadB).toHaveBeenCalledTimes(1);
});

it("by default, prefetches after the load event when the browser is idle", () => {
    const idle = vi.fn((run: IdleRequestCallback) => {
        run({ didTimeout: false, timeRemaining: () => 50 });
        return 1;
    });
    vi.stubGlobal("requestIdleCallback", idle);
    const load = vi.fn<Load>(() => Promise.resolve({ default: Page }));
    // jsdom has finished loading the document, so only the idle step remains.
    prefetchRoutesWhenIdle([lazyRoute(load)], { nav: { onLine: true } });
    expect(idle).toHaveBeenCalledWith(expect.any(Function), { timeout: 2000 });
    expect(load).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
});

it("a failed prefetch is swallowed, and opening the route later fetches again", async () => {
    const load = vi
        .fn<Load>()
        .mockRejectedValueOnce(chunkError())
        .mockResolvedValue({ default: Page });
    const Route = lazyRoute(load);
    prefetchRoutesWhenIdle([Route], online);
    await flush();
    render(() => <Route {...routeProps} />);
    expect(await screen.findByText("page c1")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
});

it("hover / focus intent prefetches the target routes once", async () => {
    const load = vi.fn<Load>(() => Promise.resolve({ default: Page }));
    const onIntent = prefetchOnIntent([lazyRoute(load)]);
    onIntent();
    onIntent();
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
});

it("a failed intent prefetch is swallowed and retried on the next intent", async () => {
    const load = vi
        .fn<Load>()
        .mockRejectedValueOnce(chunkError())
        .mockResolvedValue({ default: Page });
    const onIntent = prefetchOnIntent([lazyRoute(load)]);
    onIntent();
    await flush();
    onIntent();
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
});

it("does not prefetch offline, with Save-Data, or on 2G", () => {
    const load = vi.fn<Load>(() => Promise.resolve({ default: Page }));
    const route = lazyRoute(load);
    prefetchRoutesWhenIdle([route], { ...now, nav: { onLine: false } });
    prefetchRoutesWhenIdle([route], {
        ...now,
        nav: { onLine: true, connection: { saveData: true } }
    });
    prefetchRoutesWhenIdle([route], {
        ...now,
        nav: { onLine: true, connection: { effectiveType: "2g" } }
    });
    expect(load).not.toHaveBeenCalled();

    expect(shouldPrefetch({ onLine: true })).toBe(true);
    expect(shouldPrefetch({ onLine: true, connection: { effectiveType: "4g" } })).toBe(
        true
    );
    expect(
        shouldPrefetch({ onLine: true, connection: { effectiveType: "slow-2g" } })
    ).toBe(false);
});

it("the failure prompt offers Reload first and warns about unsaved changes", async () => {
    const Route = lazyRoute(() => Promise.reject(chunkError()));
    render(() => <Route {...routeProps} />);
    const alert = await screen.findByRole("alert");
    const buttons = Array.from(alert.querySelectorAll("button")).map((b) =>
        b.textContent?.trim()
    );
    expect(buttons).toEqual(["Reload", "Try again"]);
    expect(alert.textContent).toContain("haven't finished saving");
});

it("re-checks the connection when the idle prefetch runs", () => {
    const load = vi.fn<Load>(() => Promise.resolve({ default: Page }));
    const nav = { onLine: true };
    let trigger: () => void = () => undefined;
    prefetchRoutesWhenIdle([lazyRoute(load)], {
        nav,
        start: (run) => {
            trigger = run;
        }
    });
    nav.onLine = false;
    trigger();
    expect(load).not.toHaveBeenCalled();
});
