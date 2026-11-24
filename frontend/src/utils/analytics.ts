import posthog from "posthog-js";

let initialized = false;

export function initAnalytics(): void {
    const key = import.meta.env.VITE_POSTHOG_KEY;
    const host = import.meta.env.VITE_POSTHOG_HOST;
    if (!key) return;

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
    initialized = true;
}

export function identifyUser(
    userId: string,
    traits: { name?: string; email?: string }
): void {
    if (!initialized) return;
    posthog.identify(userId, traits);
}

export function resetUser(): void {
    if (!initialized) return;
    posthog.reset();
}

export function track(event: string, properties?: Record<string, unknown>): void {
    if (!initialized) return;
    posthog.capture(event, properties);
}
