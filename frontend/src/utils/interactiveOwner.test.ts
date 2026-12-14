// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { interactiveOwnerOf } from "./interactiveOwner";

afterEach(() => {
    document.body.innerHTML = "";
});

const mount = (html: string) => {
    document.body.innerHTML = html;
    return (selector: string) => document.querySelector(selector);
};

describe("interactiveOwnerOf", () => {
    it("a field in a card inside a series: the card, not the series", () => {
        const q = mount(`
            <div data-group-id="s1">
                <div class="canvas-card" data-draft-id="d1"><input id="t" /></div>
            </div>`);
        expect(interactiveOwnerOf(q("#t"))).toEqual({ kind: "draft", id: "d1" });
    });

    it("a series game's toggle: the series", () => {
        const q = mount(`<div data-group-id="s1"><button id="t">Won</button></div>`);
        expect(interactiveOwnerOf(q("#t"))).toEqual({ kind: "group", id: "s1" });
    });

    it("a note's text: the note", () => {
        const q = mount(`
            <div class="canvas-annotation" data-annotation-id="n1">
                <div contenteditable="true" id="t">text</div>
            </div>`);
        expect(interactiveOwnerOf(q("#t"))).toEqual({ kind: "annotation", id: "n1" });
    });

    it("champion inputs select nothing: their picker is their toolbar", () => {
        const q = mount(`
            <div class="canvas-card" data-draft-id="d1">
                <div data-canvas-slot-root="true"><span id="slot">B1</span></div>
            </div>
            <div class="canvas-pool-card" data-pool-id="p1">
                <button data-champion-input="true" id="role">+</button>
            </div>`);
        expect(interactiveOwnerOf(q("#slot"))).toBeNull();
        expect(interactiveOwnerOf(q("#role"))).toBeNull();
    });

    it("the item body, or a control outside every item: null", () => {
        const q = mount(`
            <div class="canvas-card" data-draft-id="d1"><div id="body"></div></div>
            <div class="toolbar"><button id="tool">Copy</button></div>`);
        expect(interactiveOwnerOf(q("#body"))).toBeNull();
        expect(interactiveOwnerOf(q("#tool"))).toBeNull();
        expect(interactiveOwnerOf(null)).toBeNull();
    });
});
