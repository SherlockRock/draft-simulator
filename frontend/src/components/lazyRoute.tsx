import {
    Component,
    Match,
    Show,
    Switch,
    createComponent,
    createSignal,
    onCleanup
} from "solid-js";
import { RouteSectionProps } from "@solidjs/router";
import { LoaderCircle, RefreshCw } from "lucide-solid";

type RouteComponent = Component<RouteSectionProps>;

export type LazyRouteComponent = RouteComponent & {
    // Called by @solidjs/router when the route matches (so parent and child chunks
    // start together) and when a link to it is hovered.
    preload: () => Promise<RouteComponent>;
};

// Show the spinner only if the chunk takes a moment, so fast loads don't flash it.
const SPINNER_DELAY_MS = 200;

const RouteLoading = () => {
    const [visible, setVisible] = createSignal(false);
    const timer = window.setTimeout(() => setVisible(true), SPINNER_DELAY_MS);
    onCleanup(() => window.clearTimeout(timer));
    return (
        <div class="flex h-full w-full items-center justify-center" aria-busy="true">
            <Show when={visible()}>
                <LoaderCircle size={32} class="animate-spin text-teal-400" />
            </Show>
        </div>
    );
};

const RouteLoadError = (props: { onRetry: () => void }) => (
    <div
        class="flex h-full w-full flex-col items-center justify-center gap-4 p-6 text-center"
        role="alert"
    >
        <p class="text-lg font-semibold text-slate-50">This page couldn't load</p>
        <p class="max-w-md text-sm text-slate-200">
            First Pick was probably just updated: reload to get the latest version.
            Reloading drops changes that haven't finished saving. If you're offline, try
            again once you're back online.
        </p>
        <div class="flex gap-3">
            <button
                type="button"
                class="flex items-center gap-2 rounded-md bg-teal-700 px-4 py-2 text-sm font-medium text-slate-50 hover:bg-teal-600"
                onClick={() => window.location.reload()}
            >
                <RefreshCw size={14} />
                Reload
            </button>
            <button
                type="button"
                class="rounded-md border border-slate-500 px-4 py-2 text-sm font-medium text-slate-50 hover:bg-slate-700"
                onClick={() => props.onRetry()}
            >
                Try again
            </button>
        </div>
    </div>
);

/**
 * Code-split a route component, like solid-js `lazy`, but without Suspense.
 *
 * A Suspense boundary around routes would also catch the page's own data reads: a
 * solid-query read suspends until its first data arrives, and a createResource
 * read suspends again on every refetch. That would replace the page's own loading
 * states, and since the router navigates inside a transition, navigations would
 * hold the previous page until the next one's data arrives.
 * This wrapper only waits for the code: it shows a spinner while the chunk
 * downloads and, if the download fails (a chunk removed by a deploy while the tab
 * was open, or offline), a reload / retry prompt instead of a blank screen.
 *
 * There is deliberately no automatic reload: unsent draft picks live in memory
 * (utils/draftPickSync.ts) and survive navigation between child routes, so a
 * silent reload could drop them. The user decides.
 */
export function lazyRoute(
    load: () => Promise<{ default: RouteComponent }>
): LazyRouteComponent {
    let loaded: RouteComponent | undefined;
    let pending: Promise<RouteComponent> | undefined;

    const preload = (): Promise<RouteComponent> => {
        if (loaded) return Promise.resolve(loaded);
        pending ??= load().then(
            (module) => {
                loaded = module.default;
                return module.default;
            },
            (error: Error) => {
                // Forget the failure so the next attempt fetches again.
                pending = undefined;
                throw error;
            }
        );
        return pending;
    };

    const Route: RouteComponent = (props) => {
        const [component, setComponent] = createSignal<RouteComponent | undefined>(
            loaded
        );
        const [failed, setFailed] = createSignal(false);

        const attempt = () => {
            setFailed(false);
            preload().then(
                (loadedComponent) => setComponent(() => loadedComponent),
                () => setFailed(true)
            );
        };
        if (!loaded) attempt();

        return (
            <Switch fallback={<RouteLoading />}>
                <Match when={component()} keyed>
                    {(Loaded) => createComponent(Loaded, props)}
                </Match>
                <Match when={failed()}>
                    <RouteLoadError onRetry={attempt} />
                </Match>
            </Switch>
        );
    };

    return Object.assign(Route, {
        // The router calls this without handling the result; a failure is
        // reported when the route renders, so don't surface it as unhandled here.
        preload: () => {
            const loading = preload();
            loading.catch(() => undefined);
            return loading;
        }
    });
}

// Only lazyRoute components are prefetched (every code-split route is one). A
// solid-js 1.9.11 lazy() component keeps a failed load until a reload, so a
// prefetch that failed while offline would break that page; lazyRoute forgets it.
export type Preloadable = LazyRouteComponent;

// Network Information API hints (Chromium only; absent elsewhere, which counts as
// "prefetch is fine").
type ConnectionHints = {
    onLine: boolean;
    connection?: { saveData?: boolean; effectiveType?: string };
};

export function shouldPrefetch(nav: ConnectionHints): boolean {
    if (!nav.onLine) return false;
    const connection = nav.connection;
    if (!connection) return true;
    if (connection.saveData) return false;
    return connection.effectiveType !== "slow-2g" && connection.effectiveType !== "2g";
}

type Schedule = (run: () => void) => void;

// After the load event, at the browser's next idle period (at most 2 s later).
const IDLE_TIMEOUT_MS = 2_000;

const afterLoadWhenIdle: Schedule = (run) => {
    const idle = () => {
        if (typeof window.requestIdleCallback === "function") {
            window.requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS });
        } else {
            window.setTimeout(run, 1);
        }
    };
    if (document.readyState === "complete") idle();
    else window.addEventListener("load", idle, { once: true });
};

function preloadQuietly(route: Preloadable): Promise<RouteComponent> {
    const loading = route.preload();
    // A failure (offline) is reported when the route is opened, not here.
    loading.catch(() => undefined);
    return loading;
}

/**
 * Download the given route chunks once the page has loaded and the browser is
 * idle. Skipped offline, when the user asked to save data, or on 2G.
 */
export function prefetchRoutesWhenIdle(
    routes: Preloadable[],
    {
        start = afterLoadWhenIdle,
        nav = navigator
    }: { start?: Schedule; nav?: ConnectionHints } = {}
): void {
    if (routes.length === 0 || !shouldPrefetch(nav)) return;
    start(() => {
        // The connection may have changed while waiting (up to the load event plus 2 s).
        if (!shouldPrefetch(nav)) return;
        for (const route of routes) void preloadQuietly(route);
    });
}

/**
 * Handler for a control's hover / focus: starts the target route's chunks so they
 * are usually ready by the time the click lands. Only the chunks the user is about
 * to open, so it runs regardless of Save-Data.
 *
 * For router <A> links, hover is covered by the router itself (after 20 ms), but
 * @solidjs/router 0.15.4's focusin / touchstart preload never fires: it rejects
 * events whose `button !== 0`, and focus / touch events have no `button`. So links
 * still need this on focus; FlowCards (not links) need it on hover too.
 */
export function prefetchOnIntent(routes: Preloadable[]): () => void {
    return () => {
        for (const route of routes) void preloadQuietly(route);
    };
}
