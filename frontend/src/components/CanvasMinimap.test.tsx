// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { CanvasMinimap, type MinimapPerson } from "./CanvasMinimap";
import {
    centreOn,
    minimapExtent,
    minimapFrame,
    toMap,
    toWorld,
    type NavItem
} from "../utils/canvasNav";

vi.mock("lucide-solid", () => ({
    ChevronDown: () => null,
    ChevronUp: () => null
}));

afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
});

const group: NavItem = {
    id: "group",
    kind: "group",
    label: "Scrims",
    teams: null,
    path: [],
    ancestorIds: [],
    depth: 0,
    bounds: { x: 0, y: 0, width: 3000, height: 2000 }
};
const nested: NavItem = {
    ...group,
    id: "nested",
    label: "Week 3",
    depth: 1,
    path: ["Scrims"],
    bounds: { x: 500, y: 500, width: 1500, height: 1000 }
};
const draft: NavItem = {
    ...nested,
    id: "draft",
    kind: "draft",
    label: "Game 1",
    teams: "T1 vs G2",
    bounds: { x: 700, y: 700, width: 10, height: 10 }
};
const items = [group, nested, draft];
const frame = minimapFrame(minimapExtent(items));
const containerSize = { width: 1000, height: 600 };
const initialViewport = { x: 0, y: 0, zoom: 0.5 };

function setup(people: MinimapPerson[] = []) {
    const [viewport, setViewport] = createSignal(initialViewport);
    const [currentItems, setItems] = createSignal(items);
    const [currentPeople, setPeople] = createSignal(people);
    let itemReads = 0;
    const onPan = vi.fn(setViewport);
    const onPanEnd = vi.fn();
    const onFlyTo = vi.fn();
    const onFlyToViewport = vi.fn();
    const onHover = vi.fn();
    const view = render(() => (
        <CanvasMinimap
            items={() => {
                itemReads++;
                return currentItems();
            }}
            people={currentPeople}
            viewport={viewport}
            container={() => containerSize}
            onPan={onPan}
            onPanEnd={onPanEnd}
            onFlyTo={onFlyTo}
            onFlyToViewport={onFlyToViewport}
            onHover={onHover}
        />
    ));
    const svg = view.getByRole("img") as unknown as SVGSVGElement;
    svg.setPointerCapture = vi.fn();
    svg.hasPointerCapture = vi.fn(() => true);
    svg.releasePointerCapture = vi.fn();
    const pointer = (type: string, x: number, y: number) => {
        const event = new MouseEvent(type, {
            bubbles: true,
            clientX: x,
            clientY: y,
            button: 0
        });
        Object.defineProperty(event, "pointerId", { value: 1 });
        fireEvent(svg, event);
    };
    return {
        ...view,
        svg,
        pointer,
        setViewport,
        setItems,
        setPeople,
        reads: () => itemReads,
        onPan,
        onPanEnd,
        onFlyTo,
        onFlyToViewport,
        onHover
    };
}

describe("CanvasMinimap", () => {
    it("renders group and series labels above their boxes after draft blocks", () => {
        const view = setup();
        view.setItems(
            items.map((item) =>
                item.id === "nested" ? { ...item, kind: "series" } : item
            )
        );
        const rects = view.svg.querySelectorAll("rect");
        const labels = view.svg.querySelectorAll("text");
        expect(labels).toHaveLength(2);
        for (const [index, label] of Array.from(labels).entries()) {
            expect(Number(label.getAttribute("y"))).toBeLessThan(
                Number(rects[index].getAttribute("y"))
            );
            expect(label.getAttribute("font-size")).toBe("9");
            expect(label.getAttribute("font-weight")).toBe("600");
            expect(label.getAttribute("stroke-width")).toBe("3");
            expect(label.getAttribute("paint-order")).toBe("stroke");
            expect(label.style.pointerEvents).toBe("none");
            expect(label.parentElement).toBe(view.svg);
        }
        expect(labels[0].getAttribute("fill")).toBe("#D8B8E8");
        expect(labels[1].getAttribute("fill")).toBe("#F0A0A8");
        expect(rects[2].nextElementSibling).toBe(labels[0]);
        expect(labels[1].nextElementSibling).toBe(rects[3]);
    });

    it("leaves label nodes untouched when own and people viewports change", () => {
        const view = setup();
        const labels = Array.from(view.svg.querySelectorAll("text"));
        const observer = new MutationObserver(() => {});
        for (const label of labels)
            observer.observe(label, {
                attributes: true,
                childList: true,
                characterData: true,
                subtree: true
            });
        try {
            view.setViewport({ x: 10000, y: -10000, zoom: 0.1 });
            view.setPeople([
                {
                    id: "coach",
                    name: "Coach",
                    color: "#123456",
                    viewport: { x: 0, y: 0, zoom: 1 },
                    live: true,
                    note: "here now"
                }
            ]);
            expect(labels.length).toBeGreaterThan(0);
            const current = view.svg.querySelectorAll("text");
            for (const [index, label] of labels.entries()) {
                expect(label.isConnected).toBe(true);
                expect(current[index]).toBe(label);
            }
            expect(observer.takeRecords()).toHaveLength(0);
        } finally {
            observer.disconnect();
        }
    });

    it("uses the content-only frame and leaves content nodes untouched during pan", () => {
        const view = setup();
        const rects = view.svg.querySelectorAll("rect");
        const block = rects[2];
        const reads = view.reads();
        expect(view.svg.getAttribute("width")).toBe(String(frame.width));
        expect(view.svg.getAttribute("height")).toBe(String(frame.height));
        expect(block.getAttribute("width")).toBe("2");
        expect(block.getAttribute("height")).toBe("2");
        const ownX = rects[3].getAttribute("x");
        view.setViewport({ x: 10000, y: -10000, zoom: 0.1 });
        expect(view.reads()).toBe(reads);
        expect(view.svg.querySelectorAll("rect")[2]).toBe(block);
        expect(rects[3].getAttribute("x")).not.toBe(ownX);
        expect(view.svg.getAttribute("height")).toBe(String(frame.height));
    });

    it("reuses group, draft and people rects when their objects are replaced", () => {
        const person: MinimapPerson = {
            id: "coach",
            name: "Coach",
            color: "#123456",
            viewport: { x: 0, y: 0, zoom: 1 },
            live: true,
            note: "here now"
        };
        const view = setup([person]);
        const rects = Array.from(view.svg.querySelectorAll("rect"));
        const originalXs = rects.map((rect) => rect.getAttribute("x"));
        view.setItems(
            items.map((item) => ({
                ...item,
                bounds: {
                    ...item.bounds,
                    x: item.bounds.x + (item.kind === "draft" ? 100 : 0),
                    width: item.bounds.width + (item.id === "group" ? 100 : 0)
                }
            }))
        );
        view.setPeople([{ ...person, viewport: { ...person.viewport, x: 100 } }]);
        const updatedRects = view.svg.querySelectorAll("rect");
        expect(updatedRects).toHaveLength(rects.length);
        for (const [index, rect] of rects.entries()) {
            expect(rect.isConnected).toBe(true);
            expect(updatedRects[index]).toBe(rect);
            expect(rect.getAttribute("x")).not.toBe(originalXs[index]);
        }
        const personRect = rects[3];
        const personX = personRect.getAttribute("x");
        view.setPeople([{ ...person, viewport: { ...person.viewport, x: 200 } }]);
        expect(view.svg.querySelectorAll("rect")[3]).toBe(personRect);
        expect(personRect.getAttribute("x")).not.toBe(personX);
    });

    it("hits minimum-sized drafts before the deepest group for hover and click", () => {
        const view = setup();
        const point = toMap(frame, draft.bounds.x, draft.bounds.y);
        view.pointer("pointermove", point.x + 1, point.y + 1);
        expect(view.onHover).toHaveBeenLastCalledWith(draft.bounds);
        expect(view.container.textContent).toContain("Scrims › Game 1");
        expect(view.container.textContent).toContain("T1 vs G2");
        view.pointer("pointerdown", point.x + 1, point.y + 1);
        view.pointer("pointerup", point.x + 1, point.y + 1);
        expect(view.onFlyTo).toHaveBeenLastCalledWith(draft);
        const groupPoint = toMap(frame, 1500, 1200);
        view.pointer("pointerdown", groupPoint.x, groupPoint.y);
        view.pointer("pointerup", groupPoint.x, groupPoint.y);
        expect(view.onFlyTo).toHaveBeenLastCalledWith(nested);
    });

    it("pans only after four pixels, persists once on release and centres empty clicks", () => {
        const view = setup();
        view.pointer("pointerdown", 10, 10);
        view.pointer("pointermove", 14, 10);
        expect(view.onPan).not.toHaveBeenCalled();
        view.pointer("pointermove", 20, 10);
        expect(view.onPan).toHaveBeenCalledTimes(1);
        expect(view.onPanEnd).not.toHaveBeenCalled();
        view.pointer("pointerup", 20, 10);
        expect(view.onPanEnd).toHaveBeenCalledWith(view.onPan.mock.calls[0][0]);
        expect(view.onFlyTo).not.toHaveBeenCalled();
        view.setViewport(initialViewport);
        view.pointer("pointerdown", 5, 5);
        view.pointer("pointerup", 5, 5);
        expect(view.onFlyToViewport).toHaveBeenCalledWith(
            centreOn(initialViewport, toWorld(frame, 5, 5), containerSize)
        );
    });

    it("clips a last-known viewport and marks an off-map live viewport at the edge", () => {
        const view = setup([
            {
                id: "offline",
                name: "Coach",
                color: "#123456",
                viewport: { x: 0, y: 0, zoom: 1 },
                live: false,
                note: "3h ago"
            },
            {
                id: "live",
                name: "Other",
                color: "#654321",
                viewport: { x: 100000, y: 100000, zoom: 1 },
                live: true,
                note: "here now"
            }
        ]);
        const dashed = view.svg.querySelector('[stroke-dasharray="3 2"]');
        expect(dashed?.getAttribute("stroke")).toBe("#123456");
        expect(view.svg.textContent).toContain("Coach · 3h ago");
        const marker = view.svg.querySelector("circle");
        expect(marker?.getAttribute("fill")).toBe("#654321");
        expect(marker?.getAttribute("cx")).toBe(String(frame.width - 4));
    });

    it("remembers collapse and works when localStorage access is denied", () => {
        const view = setup();
        fireEvent.click(view.getByRole("button", { name: "Collapse minimap" }));
        expect(view.queryByRole("img")).toBeNull();
        expect(localStorage.getItem("canvasNav.minimapCollapsed")).toBe("true");
        cleanup();
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new Error("denied");
        });
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("denied");
        });
        const next = setup();
        fireEvent.click(next.getByRole("button", { name: "Collapse minimap" }));
        expect(next.queryByRole("img")).toBeNull();
    });
});
