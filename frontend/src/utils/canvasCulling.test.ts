import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRoot, createSignal } from "solid-js";
import {
    CULL_MIN_CARDS,
    FAR_CLASS,
    NEAR_MARGIN,
    createCulling,
    type ObserverFactory
} from "./canvasCulling";
import { MIN_ZOOM } from "./viewport";

/** Just enough of an Element for classList, focusin and identity. */
const fakeEl = () => {
    const classes = new Set<string>();
    const focusListeners = new Set<() => void>();
    return {
        addEventListener: (_type: "focusin", listener: () => void) => {
            focusListeners.add(listener);
        },
        removeEventListener: (_type: "focusin", listener: () => void) => {
            focusListeners.delete(listener);
        },
        focusIn: () => focusListeners.forEach((listener) => listener()),
        listenerCount: () => focusListeners.size,
        classList: {
            toggle: (name: string, force: boolean) => {
                if (force) classes.add(name);
                else classes.delete(name);
                return force;
            },
            contains: (name: string) => classes.has(name)
        }
    };
};
type FakeEl = ReturnType<typeof fakeEl>;

/** A recording IntersectionObserver whose callback the test drives. */
const fakeObservers = <R>() => {
    const made: {
        observed: Set<FakeEl>;
        options: { root: R; rootMargin: string };
        disconnected: boolean;
        report: (el: FakeEl, isIntersecting: boolean) => void;
    }[] = [];
    const factory: ObserverFactory<FakeEl, R> = (callback, options) => {
        const record = {
            observed: new Set<FakeEl>(),
            options,
            disconnected: false,
            report: (el: FakeEl, isIntersecting: boolean) =>
                callback([{ target: el, isIntersecting }])
        };
        made.push(record);
        return {
            observe: (el) => record.observed.add(el),
            unobserve: (el) => record.observed.delete(el),
            disconnect: () => {
                record.disconnected = true;
            }
        };
    };
    return { made, factory };
};

/** Build the registry under a root; effects have run by the time it returns. */
const mount = <R>(initialRoot?: R, minCards = 1) => {
    const { made, factory } = fakeObservers<R>();
    const { register, setRoot, dispose } = createRoot((dispose) => {
        const [root, setRoot] = createSignal<R | undefined>(initialRoot);
        return { register: createCulling(root, factory, minCards), setRoot, dispose };
    });
    return { made, register, setRoot, dispose };
};

const isFar = (el: FakeEl) => el.classList.contains(FAR_CLASS);

describe("createCulling", () => {
    it("queues Cards until the container exists, then marks only reported-far ones", () => {
        const { made, register, setRoot, dispose } = mount<{ id: string }>();
        const a = fakeEl();
        const b = fakeEl();
        register(a);
        register(b);
        expect(made).toHaveLength(0);

        setRoot({ id: "container" });
        expect(made).toHaveLength(1);
        expect(made[0].options).toEqual({
            root: { id: "container" },
            rootMargin: NEAR_MARGIN
        });
        expect([...made[0].observed]).toEqual([a, b]);
        // Observed but not yet reported: nothing is contained.
        expect(isFar(a) || isFar(b)).toBe(false);

        made[0].report(a, true);
        made[0].report(b, false);
        expect(isFar(a)).toBe(false);
        expect(isFar(b)).toBe(true);
        made[0].report(a, false);
        expect(isFar(a)).toBe(true);
        dispose();
        expect(made[0].disconnected).toBe(true);
        // Unmount leaves nothing contained.
        expect(isFar(a) || isFar(b)).toBe(false);
    });

    it("tells the Card when its far state changes, once per change", () => {
        const { made, register, dispose } = mount("container");
        const a = fakeEl();
        const heard: boolean[] = [];
        register(a, (far) => heard.push(far));
        made[0].report(a, false);
        made[0].report(a, false);
        made[0].report(a, true);
        expect(heard).toEqual([true, false]);
        dispose();
    });

    it("unregistering stops observing and drops the far mark", () => {
        const { made, register, dispose } = mount("container");
        const a = fakeEl();
        const heard: boolean[] = [];
        const stop = register(a, (far) => heard.push(far));
        made[0].report(a, false);
        expect(isFar(a)).toBe(true);
        stop();
        expect(made[0].observed.has(a)).toBe(false);
        expect(isFar(a)).toBe(false);
        expect(heard).toEqual([true, false]);
        dispose();
    });

    it("uncontains a Card as soon as focus moves into it, until unregistered", () => {
        const { made, register, dispose } = mount("container");
        const a = fakeEl();
        const stop = register(a);
        made[0].report(a, false);
        a.focusIn();
        expect(isFar(a)).toBe(false);
        stop();
        expect(a.listenerCount()).toBe(0);
        dispose();
    });

    it("re-observes every Card on a new container, uncontained until it reports", () => {
        const { made, register, setRoot, dispose } = mount("first");
        const a = fakeEl();
        register(a);
        made[0].report(a, false);
        setRoot("second");
        expect(made).toHaveLength(2);
        expect(made[0].disconnected).toBe(true);
        expect(made[1].observed.has(a)).toBe(true);
        expect(isFar(a)).toBe(false);
        dispose();
    });

    // The council's fallback finding: the old rule contained every Card NOT
    // marked near, so without an observer the whole board was contained.
    it("contains nothing without an IntersectionObserver", () => {
        const { register, dispose } = createRoot((dispose) => ({
            register: createCulling<FakeEl, string>(() => "container", undefined, 1),
            dispose
        }));
        const a = fakeEl();
        const heard: boolean[] = [];
        expect(() => register(a, (far) => heard.push(far))()).not.toThrow();
        expect(isFar(a)).toBe(false);
        expect(heard).toEqual([]);
        dispose();
    });

    it("runs no observer on a small board, and starts and stops at the threshold", () => {
        const { made, register, dispose } = mount("container", 3);
        const cards = [fakeEl(), fakeEl(), fakeEl()];
        const stop0 = register(cards[0]);
        register(cards[1]);
        expect(made).toHaveLength(0);

        register(cards[2]);
        expect(made).toHaveLength(1);
        expect(made[0].observed.size).toBe(3);
        made[0].report(cards[1], false);
        expect(isFar(cards[1])).toBe(true);

        // Back under the threshold: observer gone, nothing left contained.
        stop0();
        expect(made[0].disconnected).toBe(true);
        expect(cards.some(isFar)).toBe(false);
        dispose();
    });

    it("keeps one observer while Cards come and go above the threshold", () => {
        const { made, register, dispose } = mount("container", 200);
        const stops = Array.from({ length: 300 }, () => register(fakeEl()));
        expect(made).toHaveLength(1);
        expect(made[0].observed.size).toBe(300);
        stops[299]();
        stops[298]();
        expect(made).toHaveLength(1);
        expect(made[0].observed.size).toBe(298);
        dispose();
    });

    it("crosses the threshold both ways (199 -> 201 -> 199) with one observer per crossing", () => {
        const { made, register, dispose } = mount("container", 200);
        const els = Array.from({ length: 201 }, () => fakeEl());
        const stops = els.slice(0, 199).map((el) => register(el));
        expect(made).toHaveLength(0);
        stops.push(register(els[199]));
        stops.push(register(els[200]));
        expect(made).toHaveLength(1);
        made[0].report(els[0], false);
        expect(isFar(els[0])).toBe(true);
        stops[200]();
        expect(made).toHaveLength(1);
        expect(made[0].disconnected).toBe(false);
        stops[199]();
        expect(made[0].disconnected).toBe(true);
        expect(els.some(isFar)).toBe(false);
        stops.push(register(els[199]));
        expect(made).toHaveLength(2);
        dispose();
    });

    it("ignores a late report from an observer that has been disconnected", () => {
        const { made, register, dispose } = mount("container", 2);
        const a = fakeEl();
        register(a);
        const stopB = register(fakeEl());
        expect(made).toHaveLength(1);
        stopB();
        expect(made[0].disconnected).toBe(true);
        made[0].report(a, false);
        expect(isFar(a)).toBe(false);
        dispose();
    });

    it("defaults to a threshold of a few hundred Cards", () => {
        expect(CULL_MIN_CARDS).toBeGreaterThanOrEqual(100);
        expect(CULL_MIN_CARDS).toBeLessThanOrEqual(300);
    });
});

describe("index.css culling rule", () => {
    const css = readFileSync(join(__dirname, "..", "index.css"), "utf8");
    const rule = /\.canvas-world \.canvas-card\.cv-far\s*\{([^}]*)\}/.exec(css);

    it("contains only Cards marked far (opt-in, so no observer means no containment)", () => {
        expect(FAR_CLASS).toBe("cv-far");
        expect(rule?.[1]).toContain("content-visibility: auto");
        expect(css).not.toMatch(/canvas-card:not\(/);
        // Groups stay uncontained: a dragged Card lives in its Group's DOM.
        expect(css).not.toMatch(/group-container[^{]*\{[^}]*content-visibility/);
    });

    it("pushes the clip edge past everything a Card draws outside its box", () => {
        const margin = Number(
            /overflow-clip-margin:\s*(\d+)px/.exec(rule?.[1] ?? "")?.[1]
        );
        // RemoteFocusMarker: max-w-32 (128px) + mr-1, scaled by
        // CanvasCard's remoteFocusTagScale, capped at 2.5.
        const coachTag = 128 * 2.5 + 4;
        // AnchorPoints: max(6, 8 / zoom), centred on the edge.
        const anchor = Math.max(6, 8 / MIN_ZOOM) / 2;
        // -top-8 "Locked" tooltip, -top-2.5 "In progress" badge.
        const tooltip = 32;
        const badge = 10;
        expect(margin).toBeGreaterThanOrEqual(Math.max(coachTag, anchor, tooltip, badge));
    });
});
