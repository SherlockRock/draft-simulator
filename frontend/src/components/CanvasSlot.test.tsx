// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { CanvasSlot } from "./CanvasSlot";
import type { RemoteFocus } from "../hooks/useInputFocusPresence";

vi.mock("lucide-solid", () => ({
    X: () => null,
    Crown: (p: { class?: string; classList?: Record<string, boolean> }) => (
        <svg data-winner-mark="slot" class={p.class} classList={p.classList} />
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
    const renderWinner = (
        side: "team1" | "team2",
        winner: boolean,
        pick = "",
        disabled = true
    ) =>
        render(() => (
            <CanvasSlot
                pick={pick}
                label={side === "team1" ? "B1" : "R1"}
                displayMode="wide-art"
                side={side}
                disabled={disabled}
                isPickerTarget={false}
                winner={winner}
                onOpen={() => {}}
                onClear={() => {}}
            />
        ));
    const crownOf = (container: HTMLElement) =>
        container.querySelector<SVGElement>('[data-winner-mark="slot"]');

    it("blue: the slot's top-left corner, above B1 rather than beside it", () => {
        const { container, getByText } = renderWinner("team1", true);
        const crown = crownOf(container)!;
        expect(crown.classList.contains("top-2")).toBe(true);
        expect(crown.classList.contains("left-3")).toBe(true);
        expect(crown.parentElement).not.toBe(getByText("B1").parentElement);
    });

    it("red: mirrored to the top-right corner", () => {
        const { container } = renderWinner("team2", true);
        const crown = crownOf(container)!;
        expect(crown.classList.contains("right-3")).toBe(true);
        expect(crown.classList.contains("left-3")).toBe(false);
    });

    it("red: steps inward past the clear button when there is one", () => {
        const { container } = renderWinner("team2", true, "Ahri", false);
        const crown = crownOf(container)!;
        expect(crown.classList.contains("right-9")).toBe(true);
        expect(crown.classList.contains("right-3")).toBe(false);
    });

    it("is absent on every other slot", () => {
        const { container } = renderWinner("team1", false);
        expect(crownOf(container)).toBeNull();
    });
});
