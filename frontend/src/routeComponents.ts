import { lazy } from "solid-js";
import { lazyRoute, Preloadable } from "./components/lazyRoute";

// Pages that were already code-split before; unchanged (solid-js lazy).
export const ShareCanvasPage = lazy(() => import("./ShareCanvasPage"));
export const HomePage = lazy(() => import("./pages/HomePage"));
export const SettingsPage = lazy(() => import("./pages/SettingsPage"));
export const TeamsPage = lazy(() => import("./pages/TeamsPage"));
export const CanvasFlowDashboard = lazy(() => import("./pages/CanvasFlowDashboard"));
export const VersusFlowDashboard = lazy(() => import("./pages/VersusFlowDashboard"));
export const DraftDetailView = lazy(() => import("./pages/DraftDetailView"));
export const CanvasDetailView = lazy(() => import("./pages/CanvasDetailView"));
export const VersusSeriesOverview = lazy(() => import("./pages/VersusSeriesOverview"));
export const VersusRoleSelection = lazy(() => import("./pages/VersusRoleSelection"));
export const VersusDraftView = lazy(() => import("./pages/VersusDraftView"));
export const NavigatorDashboard = lazy(() => import("./pages/NavigatorDashboard"));
export const NavigatorSessionView = lazy(() => import("./pages/NavigatorSessionView"));

// Workflows split out of the entry chunk. CanvasWorkflow stays eager: "/" and the
// post-login redirect land on home and the canvas flow, so that path is unchanged.
// These go through lazyRoute: a spinner while the chunk downloads, and a
// Try again / Reload prompt if it fails.
export const workflowLoaders = {
    DraftWorkflow: () => import("./workflows/DraftWorkflow"),
    VersusWorkflow: () => import("./workflows/VersusWorkflow"),
    NavigatorWorkflow: () => import("./workflows/NavigatorWorkflow"),
    ScoutView: () => import("./components/scouting/ScoutView")
};

export const DraftWorkflow = lazyRoute(workflowLoaders.DraftWorkflow);
export const VersusWorkflow = lazyRoute(workflowLoaders.VersusWorkflow);
export const NavigatorWorkflow = lazyRoute(workflowLoaders.NavigatorWorkflow);
export const ScoutView = lazyRoute(workflowLoaders.ScoutView);

// Prefetched on hover / focus of the nav entries. Only the workflows (lazyRoute):
// the dashboards inside them are solid-js lazy() pages, loaded on open as before.
export const versusEntryRoutes: Preloadable[] = [VersusWorkflow];
export const navigatorEntryRoutes: Preloadable[] = [NavigatorWorkflow];

// The one route a visitor is most likely to open next, prefetched when idle: on
// a canvas, that is a draft in it.
export function nextLikelyRoutes(pathname: string): Preloadable[] {
    const onCanvas =
        /^\/canvas\/[^/]+\/?$/.test(pathname) &&
        !/^\/canvas\/dashboard\/?$/.test(pathname);
    if (onCanvas) return [DraftWorkflow];
    return [];
}
