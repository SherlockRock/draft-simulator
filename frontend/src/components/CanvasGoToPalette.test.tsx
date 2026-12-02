// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { CanvasGoToPalette } from "./CanvasGoToPalette";
import type { NavItem } from "../utils/canvasNav";

// These behavior tests do not need the icon barrel's thousands of SVG modules.
vi.mock("lucide-solid", () => ({
    Folder: () => null,
    LayoutGrid: () => null,
    Search: () => null,
    Swords: () => null
}));

afterEach(cleanup);

const item = (id: string, overrides: Partial<NavItem> = {}): NavItem => ({
    id,
    kind: "group",
    label: id,
    teams: null,
    path: [],
    ancestorIds: [],
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    depth: 0,
    ...overrides
});
const alpha = item("Alpha");
const beta = item("Beta", { kind: "series" });
const game = item("Game 1", {
    kind: "draft",
    teams: "T1 vs G2",
    path: ["Scrims"],
    depth: 1
});
const origin = { x: 900, y: 800, zoom: 0.5 };

const setup = (leadingSections?: { title: string; rows: NavItem[] }[]) => {
    const [items, setItems] = createSignal([
        beta,
        game,
        alpha,
        item("Nested", { depth: 1 })
    ]);
    const onPreview = vi.fn();
    const onHover = vi.fn();
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const currentViewport = { ...origin };
    const view = render(() => (
        <CanvasGoToPalette
            items={items}
            viewport={() => currentViewport}
            onPreview={onPreview}
            onHover={onHover}
            onCommit={onCommit}
            onCancel={onCancel}
            leadingSections={() => leadingSections ?? []}
            rowMeta={(row) => <span>Meta {row.id}</span>}
        />
    ));
    const input = view.getByRole("combobox");
    const key = (value: string) => fireEvent.keyDown(input, { key: value });
    return {
        ...view,
        input,
        key,
        setItems,
        onPreview,
        onHover,
        onCommit,
        onCancel,
        currentViewport
    };
};

describe("CanvasGoToPalette", () => {
    it("lists top-level containers alphabetically and Enter defaults to the first", () => {
        const view = setup();
        const rows = view.getAllByRole("option");
        expect(rows).toHaveLength(2);
        expect(rows[0].textContent).toContain("Alpha");
        expect(rows[1].textContent).toContain("Beta");
        expect(view.input.getAttribute("aria-controls")).toBe(
            view.getByRole("listbox").id
        );
        expect(view.input.getAttribute("aria-expanded")).toBe("true");
        view.key("Enter");
        expect(view.onCommit).toHaveBeenCalledWith(alpha);
        expect(view.onPreview).not.toHaveBeenCalled();
    });

    it("previews with arrows, exposes the active option and restores the open snapshot", () => {
        const view = setup();
        view.key("ArrowDown");
        view.key("ArrowDown");
        expect(view.onPreview.mock.calls.map(([row]) => row.id)).toEqual([
            "Alpha",
            "Beta"
        ]);
        const selected = view.getAllByRole("option")[1];
        expect(selected.getAttribute("aria-selected")).toBe("true");
        expect(view.input.getAttribute("aria-activedescendant")).toBe(selected.id);
        view.currentViewport.x = 5000;
        view.key("Escape");
        expect(view.onCancel).toHaveBeenCalledWith(origin);
    });

    it("keeps selection when items are replaced and resets it when typing", () => {
        const view = setup();
        view.key("ArrowDown");
        const activeId = view.input.getAttribute("aria-activedescendant");
        expect(activeId).toBe(view.getAllByRole("option")[0].id);
        view.setItems((items) =>
            items.map((row) => ({
                ...row,
                bounds: { ...row.bounds, x: row.bounds.x + 100 }
            }))
        );
        expect(view.input.getAttribute("aria-activedescendant")).toBe(activeId);
        expect(view.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
        fireEvent.input(view.input, { target: { value: "Alpha" } });
        expect(view.input.getAttribute("aria-activedescendant")).toBeNull();
        expect(view.getAllByRole("option")[0].getAttribute("aria-selected")).toBe(
            "false"
        );
    });

    it("hover rings without flying; Escape without preview does not restore", () => {
        const view = setup();
        const row = view.getAllByRole("option")[1];
        fireEvent.mouseEnter(row);
        expect(view.onHover).toHaveBeenCalledWith(beta);
        expect(view.onPreview).not.toHaveBeenCalled();
        fireEvent.mouseLeave(row);
        expect(view.onHover).toHaveBeenLastCalledWith(null);
        view.key("Escape");
        expect(view.onCancel).toHaveBeenCalledWith(null);
    });

    it("searches teams and path together, resets selection, and commits a clicked draft", () => {
        const view = setup();
        view.key("ArrowDown");
        fireEvent.input(view.input, { target: { value: "g2 scrims" } });
        const rows = view.getAllByRole("option");
        expect(rows).toHaveLength(1);
        expect(rows[0].textContent).toContain("Game 1");
        expect(rows[0].getAttribute("aria-selected")).toBe("false");
        fireEvent.click(rows[0]);
        expect(view.onCommit).toHaveBeenCalledWith(game);
    });

    it("navigates extension sections with independent indices for repeated items", () => {
        const view = setup([{ title: "Pinned", rows: [beta, alpha] }]);
        for (let index = 0; index < 4; index++) view.key("ArrowDown");
        expect(view.onPreview.mock.calls.map(([row]) => row.id)).toEqual([
            "Beta",
            "Alpha",
            "Alpha",
            "Beta"
        ]);
        const selected = view
            .getAllByRole("option")
            .filter((row) => row.getAttribute("aria-selected") === "true");
        expect(selected).toHaveLength(1);
        expect(selected[0].textContent).toContain("Meta Beta");
        fireEvent.input(view.input, { target: { value: "Alpha" } });
        expect(view.queryByRole("group", { name: "Pinned" })).toBeNull();
    });

    it("cancels on outside pointerdown and keeps typed shortcuts from reaching the canvas", () => {
        const view = setup();
        const onWindowKey = vi.fn();
        window.addEventListener("keydown", onWindowKey);
        try {
            view.key("f");
            view.key("Delete");
            expect(onWindowKey).not.toHaveBeenCalled();
            fireEvent.pointerDown(view.input);
            expect(view.onCancel).not.toHaveBeenCalled();
            view.key("ArrowDown");
            fireEvent.pointerDown(document.body);
            expect(view.onCancel).toHaveBeenCalledWith(origin);
        } finally {
            window.removeEventListener("keydown", onWindowKey);
        }
    });
});
