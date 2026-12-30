// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { anchorDotAttrs, ANCHOR_SELECT_EVENT, selectNearestAnchorDot } from "./anchorDotHit";

/**
 * Unit cases for the nearest-centre rule behind PR #44 round 5 (Codex re-check
 * of round 4): the pointer position must keep its sub-pixel part, and a dot
 * hidden behind non-anchor content must never take the click.
 */

afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
});

/** A dot whose layout box is a `size` square centred on (cx, cy). */
const dot = (id: string, owner: "item" | "group", cx: number, cy: number, size = 4) => {
    const el = document.createElement("div");
    el.id = id;
    for (const [k, v] of Object.entries(anchorDotAttrs(owner, "bottom"))) el.setAttribute(k, v);
    el.getBoundingClientRect = () => new DOMRect(cx - size / 2, cy - size / 2, size, size);
    document.body.appendChild(el);
    return el;
};

const stubStack = (stack: Element[]) => {
    (document as Document & { elementsFromPoint: unknown }).elementsFromPoint = () => stack;
};

const selections = (...els: Element[]) => {
    // Names, not elements: toEqual would call two attribute-identical divs equal.
    const hits: string[] = [];
    for (const el of els)
        el.addEventListener(ANCHOR_SELECT_EVENT, () => hits.push(el.id));
    return hits;
};

/** Chrome reports integer coordinates on mousedown but keeps fractions on pointerdown. */
const press = (target: Element, x: number, y: number) => {
    const pointer = new Event("pointerdown", { bubbles: true });
    Object.defineProperties(pointer, { clientX: { value: x }, clientY: { value: y } });
    target.dispatchEvent(pointer);
    const mouse = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    Object.defineProperties(mouse, {
        clientX: { value: Math.trunc(x) },
        clientY: { value: Math.trunc(y) }
    });
    target.addEventListener("mousedown", (e) =>
        selectNearestAnchorDot(e as MouseEvent & { currentTarget: Element })
    );
    target.dispatchEvent(mouse);
};

describe("selectNearestAnchorDot", () => {
    it("uses the pointer's fractional position, not the truncated mouse position", () => {
        // At (446.8, 359.9) the group dot's centre is nearest; at the truncated
        // (446, 359) the card dot's would be.
        const group = dot("group", "group", 447, 360);
        const card = dot("card", "item", 445.5, 358.5);
        stubStack([group, card]);
        const hits = selections(group, card);
        press(group, 446.8, 359.9);
        expect(hits).toEqual(["group"]);
    });

    it("ignores a dot hidden behind non-anchor content", () => {
        // The front card's dot is pressed off-centre; the rear card's dot is
        // nearer but sits behind the front card's content layer.
        const front = dot("front", "item", 100, 100);
        const content = document.createElement("div");
        document.body.appendChild(content);
        const rear = dot("rear", "item", 101.5, 100);
        stubStack([front, content, rear]);
        const hits = selections(front, rear);
        press(front, 101, 100);
        expect(hits).toEqual(["front"]);
    });

    it("still resolves directly overlapping dots by nearest centre", () => {
        const group = dot("group", "group", 100, 100);
        const card = dot("card", "item", 102, 100);
        stubStack([group, card]);
        const hits = selections(group, card);
        press(group, 101.8, 100);
        expect(hits).toEqual(["card"]);
    });

    it("forgets a pointer press that ended without a mousedown", () => {
        // A pointer press at (446.9, 359.9) ends elsewhere; a later mouse-only
        // press at (446, 359) must resolve from its own position (card nearer),
        // not the stale fraction (group nearer).
        const group = dot("group", "group", 447, 360);
        const card = dot("card", "item", 445.5, 358.5);
        stubStack([group, card]);
        const hits = selections(group, card);
        const pointer = new Event("pointerdown", { bubbles: true });
        Object.defineProperties(pointer, { clientX: { value: 446.9 }, clientY: { value: 359.9 } });
        document.body.dispatchEvent(pointer);
        document.body.dispatchEvent(new Event("pointerup", { bubbles: true }));
        const mouse = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        Object.defineProperties(mouse, { clientX: { value: 446 }, clientY: { value: 359 } });
        group.addEventListener("mousedown", (e) =>
            selectNearestAnchorDot(e as MouseEvent & { currentTarget: Element })
        );
        group.dispatchEvent(mouse);
        expect(hits).toEqual(["card"]);
    });
});
