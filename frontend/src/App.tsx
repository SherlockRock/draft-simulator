import { Component, createEffect } from "solid-js";
import { RouteSectionProps, useLocation } from "@solidjs/router";
import { Toaster } from "solid-toast";
import { prefetchRoutesWhenIdle } from "./components/lazyRoute";
import { nextLikelyRoutes } from "./routeComponents";

const App: Component<RouteSectionProps<unknown>> = (props) => {
    // No startup preload needed: on a match the router already calls preload() on
    // every matched route component at once, parents and children alike.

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
