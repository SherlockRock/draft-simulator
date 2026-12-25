import { createEffect, onCleanup, type Accessor } from "solid-js";

/**
 * Off-screen culling for Cards (index.css, `.canvas-world .canvas-card`).
 *
 * A Card far from the viewport gets `content-visibility: auto`, so the browser
 * skips its ~350 DOM nodes on every frame of a pan, drag, zoom or remote move.
 * A Card near the viewport carries NEAR_CLASS and has no containment at all:
 * `auto` brings paint containment, which clips children drawn outside the box
 * and moves sub-pixel image sampling, so what is on screen renders exactly as
 * it did before culling existed. Culling only ever touches Cards nobody sees.
 *
 * One IntersectionObserver for every Card, rooted on the canvas container (the
 * element that clips the world layer, so its margin is what counts). The
 * margin is a full container size on each side, so a Card is marked near well
 * before it can scroll into view; IntersectionObserver reports after a frame,
 * and until then Chromium still renders an `auto` Card it considers close.
 */
export const NEAR_CLASS = "cv-near";

/** One container size beyond each edge of the canvas container. */
export const NEAR_MARGIN = "100%";

/** Register a Card root; returns the unregister. */
export type RegisterCard<E = Element> = (el: E) => () => void;

type Markable = {
    classList: {
        toggle: (name: string, force: boolean) => unknown;
        remove: (name: string) => void;
    };
    addEventListener: (type: "focusin", listener: () => void) => void;
    removeEventListener: (type: "focusin", listener: () => void) => void;
};

/** The slice of IntersectionObserver this module uses, so tests can drive it. */
export type ObserverFactory<E, R> = (
    callback: (entries: readonly { target: E; isIntersecting: boolean }[]) => void,
    options: { root: R; rootMargin: string }
) => { observe: (el: E) => void; unobserve: (el: E) => void; disconnect: () => void };

const domFactory: ObserverFactory<Element, Element> | undefined =
    typeof IntersectionObserver === "undefined"
        ? undefined
        : (callback, options) => new IntersectionObserver(callback, options);

/**
 * The registry. Cards can mount before the container ref exists, so they
 * queue until it does; without an IntersectionObserver (tests) nothing is
 * marked, and a Card simply stays `auto`: still correct, only not
 * pixel-identical. Must run under a reactive owner (a component).
 */
export const createCulling = <E extends Markable, R>(
    root: Accessor<R | undefined>,
    factory: ObserverFactory<E, R> | undefined
): RegisterCard<E> => {
    const cards = new Set<E>();
    let observer: ReturnType<ObserverFactory<E, R>> | undefined;

    createEffect(() => {
        const rootEl = root();
        if (rootEl === undefined || !factory) return;
        const current = factory(
            (entries) => {
                for (const entry of entries) {
                    entry.target.classList.toggle(NEAR_CLASS, entry.isIntersecting);
                }
            },
            { root: rootEl, rootMargin: NEAR_MARGIN }
        );
        observer = current;
        for (const el of cards) current.observe(el);
        onCleanup(() => {
            current.disconnect();
            if (observer === current) observer = undefined;
        });
    });

    return (el) => {
        cards.add(el);
        observer?.observe(el);
        // Focus inside a far Card (Tab, a screen reader, find-in-page) renders
        // it: Chromium already does for `auto`, this also drops containment
        // at once instead of after the observer's next report.
        const onFocusIn = () => el.classList.toggle(NEAR_CLASS, true);
        el.addEventListener("focusin", onFocusIn);
        return () => {
            cards.delete(el);
            observer?.unobserve(el);
            el.removeEventListener("focusin", onFocusIn);
            el.classList.remove(NEAR_CLASS);
        };
    };
};

/** What Canvas hands every CanvasCard (`registerForCulling`). */
export const createCardCulling = (root: Accessor<Element | undefined>): RegisterCard =>
    createCulling(root, domFactory);
