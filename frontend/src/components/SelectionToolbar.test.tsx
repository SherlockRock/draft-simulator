// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { SelectionToolbar } from "./SelectionToolbar";

vi.mock("lucide-solid", () => ({ ChevronRight: () => null }));

beforeAll(() => {
    globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver;
});
afterEach(cleanup);

describe("SelectionToolbar", () => {
    it("a leading action sits before the heading; the rest after it", () => {
        const { getByRole } = render(() => (
            <SelectionToolbar
                anchor={{ left: 0, top: 100, width: 50, height: 50 }}
                heading="2 selected"
                targetKey="k"
                actions={[
                    { id: "zoom", label: "Zoom", onClick: () => {} },
                    { id: "move", label: "Move", onDragStart: () => {}, leading: true }
                ]}
            />
        ));
        const row = getByRole("toolbar").firstElementChild!;
        const order = [...row.children].map(
            (el) => el.getAttribute("data-toolbar-action") ?? el.textContent
        );
        expect(order).toEqual(["move", "2 selected", "zoom"]);
    });
});
