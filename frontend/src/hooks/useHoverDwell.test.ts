// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import {
    HOVER_DWELL_MS,
    HOVER_LEAVE_GRACE_MS,
    itemFromTarget,
    useHoverDwell
} from "./useHoverDwell";

const disposers: (() => void)[] = [];
afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    document.body.innerHTML = "";
    vi.useRealTimers();
});

const build = () => {
    document.body.innerHTML = `
        <div id="canvas">
            <div data-group-id="g1"><div data-draft-id="d1"><span id="inside">x</span></div></div>
            <div data-annotation-id="n1"></div>
            <div id="empty"></div>
            <div data-selection-toolbar="true"><button id="tb">t</button></div>
        </div>`;
    const container = document.getElementById("canvas")!;
    const [enabled, setEnabled] = createSignal(true);
    const hook = createRoot((dispose) => {
        disposers.push(dispose);
        return useHoverDwell({ container: () => container, enabled });
    });
    const move = (id: string, buttons = 0) =>
        document
            .getElementById(id)!
            .dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons }));
    const at = (selector: string) => document.querySelector(selector)!;
    return { hook, move, at, container, setEnabled };
};

describe("itemFromTarget", () => {
    it("resolves the innermost item and the toolbar", () => {
        const { at } = build();
        expect(itemFromTarget(document.getElementById("inside"))).toEqual({
            kind: "draft",
            id: "d1"
        });
        expect(itemFromTarget(at('[data-group-id="g1"]'))).toEqual({
            kind: "group",
            id: "g1"
        });
        expect(itemFromTarget(document.getElementById("tb"))).toBe("toolbar");
        expect(itemFromTarget(document.getElementById("empty"))).toBeNull();
    });
});

describe("useHoverDwell", () => {
    it("reports an item only after the dwell, and restarts on a new item", () => {
        vi.useFakeTimers();
        const { hook, move } = build();
        move("inside");
        vi.advanceTimersByTime(HOVER_DWELL_MS - 1);
        expect(hook.hovered()).toBeNull();
        vi.advanceTimersByTime(1);
        expect(hook.hovered()).toEqual({ kind: "draft", id: "d1" });
        (
            document.querySelector('[data-annotation-id="n1"]') as HTMLElement
        ).dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
        expect(hook.hovered()).toBeNull();
        vi.advanceTimersByTime(HOVER_DWELL_MS);
        expect(hook.hovered()).toEqual({ kind: "annotation", id: "n1" });
    });

    it("keeps the item across the gap to its toolbar, then drops it after the grace", () => {
        vi.useFakeTimers();
        const { hook, move } = build();
        move("inside");
        vi.advanceTimersByTime(HOVER_DWELL_MS);
        move("empty");
        vi.advanceTimersByTime(HOVER_LEAVE_GRACE_MS - 1);
        move("tb");
        vi.advanceTimersByTime(HOVER_LEAVE_GRACE_MS);
        expect(hook.hovered()).toEqual({ kind: "draft", id: "d1" });
        move("empty");
        vi.advanceTimersByTime(HOVER_LEAVE_GRACE_MS);
        expect(hook.hovered()).toBeNull();
    });

    it("ignores moves with a button held, and a press or disabling cancels", () => {
        vi.useFakeTimers();
        const { hook, move, setEnabled } = build();
        move("inside", 1);
        vi.advanceTimersByTime(HOVER_DWELL_MS);
        expect(hook.hovered()).toBeNull();
        move("inside");
        vi.advanceTimersByTime(HOVER_DWELL_MS);
        document
            .getElementById("inside")!
            .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
        expect(hook.hovered()).toBeNull();
        move("empty");
        move("inside");
        vi.advanceTimersByTime(HOVER_DWELL_MS);
        setEnabled(false);
        expect(hook.hovered()).toBeNull();
    });
});
