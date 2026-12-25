import { Component, createEffect } from "solid-js";
import { RouteSectionProps, useLocation, usePreloadRoute } from "@solidjs/router";
import { Toaster } from "solid-toast";
import { prefetchRoutesWhenIdle } from "./components/lazyRoute";
import { nextLikelyRoutes } from "./routeComponents";

const App: Component<RouteSectionProps<unknown>> = (props) => {
    // Routes are code-split and nested (e.g. canvas -> draft workflow -> draft
    // view). Start every chunk the first URL needs at once, instead of each one
    // only after its parent has loaded and rendered.
    usePreloadRoute()(window.location.pathname + window.location.search);

    // After each navigation, once idle, warm the route the visitor is most likely
    // to open next (e.g. a draft when on a canvas).
    const location = useLocation();
    createEffect(() => prefetchRoutesWhenIdle(nextLikelyRoutes(location.pathname)));

    return (
        <div class="h-screen overflow-clip bg-darius-card-hover">
            {props.children}
            <Toaster
                toastOptions={{
                    duration: 3000
                }}
            />
        </div>
    );
};

export default App;
