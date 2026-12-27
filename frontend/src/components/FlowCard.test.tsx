// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import FlowCard from "./FlowCard";

afterEach(() => {
    cleanup();
});

const renderCard = () => {
    const onClick = vi.fn();
    const onCtaClick = vi.fn();
    render(() => (
        <FlowCard
            title="Versus"
            description="Head-to-head"
            icon={null}
            onClick={onClick}
            onCtaClick={onCtaClick}
            ctaLabel="Create Versus"
        />
    ));
    const card = screen.getAllByRole("button").find((el) => el.tagName === "DIV");
    if (!card) throw new Error("card not found");
    return { onClick, onCtaClick, card, cta: screen.getByText("Create Versus") };
};

it("Enter or Space on the card opens the flow", () => {
    const { onClick, card } = renderCard();
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onClick).toHaveBeenCalledTimes(2);
});

it("Enter or Space on the CTA button is left to the button, not the card", () => {
    const { onClick, cta } = renderCard();
    // fireEvent returns false when a handler called preventDefault, which would
    // cancel the button's own activation.
    expect(fireEvent.keyDown(cta, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(cta, { key: " " })).toBe(true);
    expect(onClick).not.toHaveBeenCalled();
});

it("clicking the CTA runs its action without opening the flow", () => {
    const { onClick, onCtaClick, cta } = renderCard();
    fireEvent.click(cta);
    expect(onCtaClick).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();
});
