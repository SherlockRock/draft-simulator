import { lazyRoute, Preloadable } from "./components/lazyRoute";

// Every code-split route goes through lazyRoute: a spinner while the chunk
// downloads, a Reload / Try again prompt if it fails, and a failed load is
// forgotten so the next attempt fetches again (solid-js 1.9.11 lazy() keeps a
// failed load until a reload, and renders nothing while loading without Suspense).
//
// CanvasWorkflow stays eager: "/" and the post-login redirect land on home and the
// canvas flow, so that path is unchanged.
export const routeLoaders = {
    ShareCanvasPage: () => import("./ShareCanvasPage"),
    HomePage: () => import("./pages/HomePage"),
    SettingsPage: () => import("./pages/SettingsPage"),
    TeamsPage: () => import("./pages/TeamsPage"),
    CanvasFlowDashboard: () => import("./pages/CanvasFlowDashboard"),
    VersusFlowDashboard: () => import("./pages/VersusFlowDashboard"),
    DraftDetailView: () => import("./pages/DraftDetailView"),
    CanvasDetailView: () => import("./pages/CanvasDetailView"),
    VersusSeriesOverview: () => import("./pages/VersusSeriesOverview"),
    VersusRoleSelection: () => import("./pages/VersusRoleSelection"),
    VersusDraftView: () => import("./pages/VersusDraftView"),
    NavigatorDashboard: () => import("./pages/NavigatorDashboard"),
    NavigatorSessionView: () => import("./pages/NavigatorSessionView"),
    DraftWorkflow: () => import("./workflows/DraftWorkflow"),
    VersusWorkflow: () => import("./workflows/VersusWorkflow"),
    NavigatorWorkflow: () => import("./workflows/NavigatorWorkflow"),
    ScoutView: () => import("./components/scouting/ScoutView")
};

export const ShareCanvasPage = lazyRoute(routeLoaders.ShareCanvasPage);
export const HomePage = lazyRoute(routeLoaders.HomePage);
export const SettingsPage = lazyRoute(routeLoaders.SettingsPage);
export const TeamsPage = lazyRoute(routeLoaders.TeamsPage);
export const CanvasFlowDashboard = lazyRoute(routeLoaders.CanvasFlowDashboard);
export const VersusFlowDashboard = lazyRoute(routeLoaders.VersusFlowDashboard);
export const DraftDetailView = lazyRoute(routeLoaders.DraftDetailView);
export const CanvasDetailView = lazyRoute(routeLoaders.CanvasDetailView);
export const VersusSeriesOverview = lazyRoute(routeLoaders.VersusSeriesOverview);
export const VersusRoleSelection = lazyRoute(routeLoaders.VersusRoleSelection);
export const VersusDraftView = lazyRoute(routeLoaders.VersusDraftView);
export const NavigatorDashboard = lazyRoute(routeLoaders.NavigatorDashboard);
export const NavigatorSessionView = lazyRoute(routeLoaders.NavigatorSessionView);
export const DraftWorkflow = lazyRoute(routeLoaders.DraftWorkflow);
export const VersusWorkflow = lazyRoute(routeLoaders.VersusWorkflow);
export const NavigatorWorkflow = lazyRoute(routeLoaders.NavigatorWorkflow);
export const ScoutView = lazyRoute(routeLoaders.ScoutView);

// Prefetched on focus of the nav links and on hover / focus of the home page flow
// cards: the workflow and the dashboard it opens on.
export const versusEntryRoutes: Preloadable[] = [VersusWorkflow, VersusFlowDashboard];
export const navigatorEntryRoutes: Preloadable[] = [
    NavigatorWorkflow,
    NavigatorDashboard
];

// The route a visitor is most likely to open next, prefetched when idle: on a
// canvas, that is a draft in it.
export function nextLikelyRoutes(pathname: string): Preloadable[] {
    const onCanvas =
        /^\/canvas\/[^/]+\/?$/.test(pathname) &&
        !/^\/canvas\/dashboard\/?$/.test(pathname);
    if (onCanvas) return [DraftWorkflow, DraftDetailView];
    return [];
}
