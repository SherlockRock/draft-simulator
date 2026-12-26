import {
    createEffect,
    createMemo,
    createSignal,
    onCleanup,
    type Accessor
} from "solid-js";

/**
 * Off-screen culling for Cards (index.css, `.canvas-world .canvas-card.cv-far`).
 *
 * A Card the observer has reported FAR from the viewport gets FAR_CLASS and,
 * through index.css, `content-visibility: auto`, so the browser skips its
 * ~350 DOM nodes on every frame of a pan, drag, zoom or remote move.
 *
 * Opt-in, never opt-out: a Card is only ever contained after an
 * IntersectionObserver has positively reported it far. Without an observer
 * (an old engine, tests), before the container exists, before the first
 * report, below CULL_MIN_CARDS, or once focus moves into it, a Card carries
 * no class and renders exactly as it did before culling existed. (An earlier
 * version contained every Card NOT marked near, so a missing observer left the
 * whole board contained.)
 *
 * Small boards are left alone: under CULL_MIN_CARDS Cards no observer runs.
 * The author's traces showed culling only pays from a few hundred Cards; at
 * 50 Cards a zoom step got slower (76 -> 108 ms), at 300 a pan got faster
 * (134 -> 39 ms).
 *
 * One IntersectionObserver for every Card, rooted on the canvas container (the
 * element that clips the world layer, so its margin is what counts). The
 * margin is a full container size on each side, so a Card is un-marked well
 * before it can scroll into view; IntersectionObserver reports after a frame,
 * and until then Chromium still renders an `auto` Card it considers close.
 */
export const FAR_CLASS = "cv-far";

/** One container size beyond each edge of the canvas container. */
export const NEAR_MARGIN = "100%";

/** Below this many registered Cards, nothing is culled and no observer runs. */
export const CULL_MIN_CARDS = 200;

/**
 * Register a Card root; returns the unregister. `onFarChange` hears every
 * change of the Card's far state (CanvasCard uses it for the accessible name
 * it only needs while its contents are skipped).
 */
export type RegisterCard<E = Element> = (
    el: E,
    onFarChange?: (far: boolean) => void
) => () => void;

type Markable = {
    classList: {
        toggle: (name: string, force: boolean) => unknown;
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
 * queue until it does. Must run under a reactive owner (a component).
 */
export const createCulling = <E extends Markable, R>(
    root: Accessor<R | undefined>,
    factory: ObserverFactory<E, R> | undefined,
    minCards: number = CULL_MIN_CARDS
): RegisterCard<E> => {
    const cards = new Map<E, ((far: boolean) => void) | undefined>();
    const far = new Set<E>();
    const [count, setCount] = createSignal(0);
    let observer: ReturnType<ObserverFactory<E, R>> | undefined;

    const mark = (el: E, isFar: boolean) => {
        if (far.has(el) === isFar) return;
        if (isFar) far.add(el);
        else far.delete(el);
        el.classList.toggle(FAR_CLASS, isFar);
        cards.get(el)?.(isFar);
    };

    // Memoized: the effect below must re-run only when culling turns on or
    // off, not on every registration (that rebuilt the observer and
    // re-observed the whole board once per Card).
    const active = createMemo(() => count() >= minCards);

    createEffect(() => {
        const rootEl = root();
        if (rootEl === undefined || !factory || !active()) return;
        const current = factory(
            (entries) => {
                // A report queued by an observer that has since been
                // disconnected must not re-mark anything.
                if (observer !== current) return;
                for (const entry of entries) {
                    if (cards.has(entry.target))
                        mark(entry.target, !entry.isIntersecting);
                }
            },
            { root: rootEl, rootMargin: NEAR_MARGIN }
        );
        observer = current;
        for (const el of cards.keys()) current.observe(el);
        onCleanup(() => {
            current.disconnect();
            if (observer === current) observer = undefined;
            // Whatever made culling stop (fewer Cards, a new container,
            // unmount), nothing stays contained without an observer.
            for (const el of [...far]) mark(el, false);
        });
    });

    return (el, onFarChange) => {
        cards.set(el, onFarChange);
        setCount(cards.size);
        observer?.observe(el);
        // Focus inside a far Card (Tab, a screen reader, find-in-page) renders
        // it: Chromium already does for `auto`, this also drops containment
        // at once instead of after the observer's next report.
        const onFocusIn = () => mark(el, false);
        el.addEventListener("focusin", onFocusIn);
        return () => {
            observer?.unobserve(el);
            mark(el, false);
            el.removeEventListener("focusin", onFocusIn);
            cards.delete(el);
            setCount(cards.size);
        };
    };
};

/** What Canvas hands every CanvasCard (`registerForCulling`). */
export const createCardCulling = (root: Accessor<Element | undefined>): RegisterCard =>
    createCulling(root, domFactory);
