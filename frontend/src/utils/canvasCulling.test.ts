import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRoot, createSignal } from "solid-js";
import {
    NEAR_CLASS,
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
            remove: (name: string) => {
                classes.delete(name);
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
const mount = <R>(initialRoot?: R) => {
    const { made, factory } = fakeObservers<R>();
    const { register, setRoot, dispose } = createRoot((dispose) => {
        const [root, setRoot] = createSignal<R | undefined>(initialRoot);
        return { register: createCulling(root, factory), setRoot, dispose };
    });
    return { made, register, setRoot, dispose };
};

describe("createCulling", () => {
    it("queues Cards until the container exists, then marks only intersecting ones near", () => {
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

        made[0].report(a, true);
        made[0].report(b, false);
        expect(a.classList.contains(NEAR_CLASS)).toBe(true);
        expect(b.classList.contains(NEAR_CLASS)).toBe(false);
        made[0].report(a, false);
        expect(a.classList.contains(NEAR_CLASS)).toBe(false);
        dispose();
        expect(made[0].disconnected).toBe(true);
    });

    it("unregistering stops observing and drops the near mark", () => {
        const { made, register, dispose } = mount("container");
        const a = fakeEl();
        const stop = register(a);
        made[0].report(a, true);
        expect(a.classList.contains(NEAR_CLASS)).toBe(true);
        stop();
        expect(made[0].observed.has(a)).toBe(false);
        expect(a.classList.contains(NEAR_CLASS)).toBe(false);
        dispose();
    });

    it("marks a Card near as soon as focus moves into it, until unregistered", () => {
        const { made, register, dispose } = mount("container");
        const a = fakeEl();
        const stop = register(a);
        made[0].report(a, false);
        a.focusIn();
        expect(a.classList.contains(NEAR_CLASS)).toBe(true);
        stop();
        expect(a.listenerCount()).toBe(0);
        expect(a.classList.contains(NEAR_CLASS)).toBe(false);
        dispose();
    });

    it("re-observes every Card on a new container", () => {
        const { made, register, setRoot, dispose } = mount("first");
        const a = fakeEl();
        register(a);
        setRoot("second");
        expect(made).toHaveLength(2);
        expect(made[0].disconnected).toBe(true);
        expect(made[1].observed.has(a)).toBe(true);
        dispose();
    });

    it("does nothing without an IntersectionObserver", () => {
        const { register, dispose } = createRoot((dispose) => ({
            register: createCulling<FakeEl, string>(() => "container", undefined),
            dispose
        }));
        const a = fakeEl();
        expect(() => register(a)()).not.toThrow();
        expect(a.classList.contains(NEAR_CLASS)).toBe(false);
        dispose();
    });
});

describe("index.css culling rule", () => {
    const css = readFileSync(join(__dirname, "..", "index.css"), "utf8");
    const rule = /\.canvas-world \.canvas-card:not\(\.cv-near\)\s*\{([^}]*)\}/.exec(css);

    it("contains only Cards not marked near", () => {
        expect(NEAR_CLASS).toBe("cv-near");
        expect(rule?.[1]).toContain("content-visibility: auto");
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
