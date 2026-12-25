// posthog-js is ~180 KB of JavaScript. It is loaded with a dynamic import so it is
// not part of the entry chunk and never delays first paint. Calls made before it
// has loaded are queued and replayed in order once it is ready.
type PostHog = typeof import("posthog-js").default;
type Call = (posthog: PostHog) => void;

// Upper bound on calls held while posthog-js loads, so a load that never settles
// cannot grow the queue without limit.
const MAX_QUEUED_CALLS = 100;

let client: PostHog | null = null;
// null when analytics is off (no key, or posthog-js failed to load or init).
let queue: Call[] | null = null;

// Analytics must never break the app. A posthog-js error (blocked storage, a
// library bug) is swallowed here, so an action the server already accepted still
// resolves, a socket handler still updates state, and start-up still renders.
function safely(run: () => void): void {
    try {
        run();
    } catch {
        // Ignored on purpose: losing an event is better than failing the caller.
    }
}

function call(run: Call): void {
    const ready = client;
    if (ready) {
        safely(() => run(ready));
        return;
    }
    if (queue && queue.length < MAX_QUEUED_CALLS) queue.push(run);
}

// Resolves once posthog-js has loaded and been initialised (or analytics is off).
// Never rejects: a blocked or failed download just leaves analytics off.
export function initAnalytics(): Promise<void> {
    const key = import.meta.env.VITE_POSTHOG_KEY;
    const host = import.meta.env.VITE_POSTHOG_HOST;
    if (!key || client || queue) return Promise.resolve();

    queue = [];
    return import("posthog-js").then(
        ({ default: posthog }) => {
            safely(() => {
                posthog.init(key, {
                    api_host: host || "https://us.i.posthog.com",
                    // Our PostHog project is in the US region. When api_host is a first-party
                    // proxy, posthog-js can't derive the UI host, so set it explicitly.
                    ui_host: "https://us.posthog.com",
                    // The app reads no feature flags, but posthog-js still calls /flags on load,
                    // on identify and every 5 minutes per visible tab unless this is set.
                    // (advanced_disable_flags would also skip remote config, so don't use it.)
                    advanced_disable_feature_flags: true,
                    autocapture: true,
                    // true captures only the first page load. "history_change" also captures
                    // each in-app route change (pushState / replaceState / back-forward) when
                    // the pathname changes, so pageviews show which pages people visit.
                    capture_pageview: "history_change",
                    capture_pageleave: true
                });
                client = posthog;
            });
            const pending = queue ?? [];
            queue = null;
            for (const run of pending) call(run);
        },
        () => {
            // Download failed (offline, ad blocker): drop queued calls, stay off.
            queue = null;
        }
    );
}

export function identifyUser(
    userId: string,
    traits: { name?: string; email?: string }
): void {
    call((posthog) => posthog.identify(userId, traits));
}

export function resetUser(): void {
    call((posthog) => posthog.reset());
}

export function track(event: string, properties?: Record<string, unknown>): void {
    call((posthog) => posthog.capture(event, properties));
}
