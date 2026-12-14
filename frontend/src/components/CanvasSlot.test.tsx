// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { CanvasSlot } from "./CanvasSlot";
import type { RemoteFocus } from "../hooks/useInputFocusPresence";

vi.mock("lucide-solid", () => ({
    X: () => null,
    Crown: (p: Record<string, unknown>) => (
        <svg data-winner-mark={p["data-winner-mark"]} />
    )
}));

afterEach(cleanup);

const focus: RemoteFocus = {
    coaches: [{ userId: "bob", name: "Bob", color: "#3399ff" }]
};

const renderSlot = (remoteFocus: RemoteFocus | null, strokePx?: number) =>
    render(() => (
        <CanvasSlot
            pick=""
            label="B1"
            side="team1"
            disabled={false}
            isPickerTarget={false}
            firstPick
            remoteFocus={remoteFocus}
            strokePx={strokePx}
            onOpen={() => {}}
            onClear={() => {}}
        />
    ));

describe("first-pick underline under a co-coach's focus ring", () => {
    it("sits at the slot's bottom edge with no ring", () => {
        const { container } = renderSlot(null);
        const mark = container.querySelector<HTMLElement>(
            '[data-first-pick-mark="slot"]'
        )!;
        expect(mark.classList.contains("bottom-px")).toBe(true);
        expect(mark.style.bottom).toBe("");
    });

    it("thickens with the zoom-scaled stroke so it stays visible zoomed out", () => {
        const { container } = renderSlot(null, 5);
        const mark = container.querySelector<HTMLElement>(
            '[data-first-pick-mark="slot"]'
        )!;
        expect(mark.style.height).toBe("5px");
    });

    it("draws above the ring, lifted clear of its width", () => {
        const { container } = renderSlot(focus, 5);
        const mark = container.querySelector<HTMLElement>(
            '[data-first-pick-mark="slot"]'
        )!;
        expect(container.querySelector("[data-remote-focus]")).not.toBeNull();
        expect(mark.classList.contains("z-[7]")).toBe(true);
        expect(mark.classList.contains("bottom-px")).toBe(false);
        expect(mark.style.bottom).toBe("6px");
    });
});

describe("series winner's crown", () => {
    const renderWinner = (side: "team1" | "team2", winner: boolean) =>
        render(() => (
            <CanvasSlot
                pick=""
                label={side === "team1" ? "B1" : "R1"}
                displayMode="wide-art"
                side={side}
                disabled
                isPickerTarget={false}
                winner={winner}
                onOpen={() => {}}
                onClear={() => {}}
            />
        ));

    it("sits inside the slot, in the label's row", () => {
        const { container, getByText } = renderWinner("team1", true);
        const crown = container.querySelector('[data-winner-mark="slot"]');
        expect(crown).not.toBeNull();
        expect(crown!.parentElement).toBe(getByText("B1").parentElement);
    });

    it("mirrors on red: same row, which runs right to left", () => {
        const { container, getByText } = renderWinner("team2", true);
        const row = getByText("R1").parentElement!;
        expect(container.querySelector('[data-winner-mark="slot"]')!.parentElement).toBe(
            row
        );
        expect(row.classList.contains("flex-row-reverse")).toBe(true);
    });

    it("is absent on every other slot", () => {
        const { container } = renderWinner("team1", false);
        expect(container.querySelector('[data-winner-mark="slot"]')).toBeNull();
    });
});
