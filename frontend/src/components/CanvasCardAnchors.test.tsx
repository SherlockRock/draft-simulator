// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { CanvasCard } from "./CanvasCard";
import { GroupAnchorPoints } from "./CustomGroupContainer";
import type { CanvasDraft } from "../utils/schemas";
import type { CardLayout } from "../utils/canvasCardLayout";

/**
 * In connection mode the card's anchors must stack above everything else on
 * the card that covers its edges: the low-zoom mosaic content layer
 * (`absolute inset-0 z-10`) and the zoomed-out name header (z-20). Otherwise
 * the inner half of each anchor is painted over and a click on its centre
 * lands on the card body (small-fixes item 17).
 *
 * jsdom does no layout and loads no Tailwind CSS, so `elementFromPoint` can't
 * answer this; the test reads the Tailwind z-index classes instead. The
 * anchor layer and the layers it must beat all paint in the card root's
 * stacking context (no z-indexed element sits between them and the root; the
 * test checks that), so comparing their z classes decides the paint order.
 */

afterEach(() => cleanup());

const noop = () => {};

const draft: CanvasDraft = {
    draft_id: "d1",
    positionX: 0,
    positionY: 0,
    group_id: null,
    source_type: "canvas",
    Draft: { id: "d1", name: "Game 1", picks: Array(20).fill(""), type: "canvas" }
} as CanvasDraft;

const renderCard = (isConnectionMode: boolean, group?: "series" | "custom") =>
    render(() => (
        <CanvasCard
            canvasId="c1"
            isGrouped={group !== undefined}
            groupType={group}
            canvasDraft={draft}
            addBox={noop}
            deleteBox={noop}
            handleNameChange={noop}
            handlePickChange={noop}
            onLaneChange={noop}
            onBoxMouseDown={noop}
            cardLayout={() => "wide" as CardLayout}
            zoom={() => 0.2}
            lodActive={() => true}
            zoomedOutMode={() => "name"}
            isConnectionMode={isConnectionMode}
            onAnchorClick={noop}
            connectionSource={() => null}
            sourceAnchor={() => null}
            pickerTarget={() => null}
            onSlotOpen={noop}
            canEdit={() => true}
        />
    ));

const zIndexOf = (el: Element): number => {
    const match = /(?:^|\s)z-(?:\[(\d+)\]|(\d+))(?:\s|$)/.exec(el.className);
    return match ? Number(match[1] ?? match[2]) : 0; // no class: z-index auto
};

const anchorDots = (root: ParentNode) =>
    Array.from(root.querySelectorAll<HTMLElement>("div.rounded-full.cursor-pointer"));

describe("CanvasCard connection anchors", () => {
    it("stack above the mosaic content layer and the name header", () => {
        const { container } = renderCard(true);
        const cardRoot = container.querySelector<HTMLElement>(
            "[data-canvas-drag-root]"
        )!;

        const dots = anchorDots(cardRoot);
        expect(dots).toHaveLength(4);
        const anchorLayer = dots[0].parentElement!;
        expect(anchorLayer.parentElement).toBe(cardRoot);

        const contentLayer = Array.from(cardRoot.querySelectorAll("div")).find((el) =>
            /\babsolute inset-0 z-10\b/.test(el.className)
        );
        expect(contentLayer, "mosaic content layer rendered").toBeTruthy();
        const nameHeader = Array.from(cardRoot.children).find((el) =>
            el.className.includes("rounded-t-xl")
        );
        expect(nameHeader, "zoomed-out name header rendered").toBeTruthy();

        // Same stacking context: nothing between the content layer and the
        // card root sets a z-index of its own.
        for (let el = contentLayer!.parentElement!; el !== cardRoot; el = el.parentElement!)
            expect(zIndexOf(el)).toBe(0);

        expect(zIndexOf(anchorLayer)).toBeGreaterThan(zIndexOf(contentLayer!));
        expect(zIndexOf(anchorLayer)).toBeGreaterThan(zIndexOf(nameHeader!));
        // The anchor layer itself must not catch clicks: only the dots do.
        expect(anchorLayer.className).toContain("pointer-events-none");
    });

    it("stay below the group's anchors without isolating the series card", () => {
        // A series card (and a note in a custom group) sits inside its group
        // with no z-index of its own, so its anchor layer competes in the
        // group's stacking context. The group's anchors must outrank it, or at
        // minimum zoom a click on the group's bottom anchor selects the draft
        // or note instead. The card must not become a stacking context itself
        // (e.g. `isolate`): that would trap its co-coach hover labels under the
        // next series card and put its top anchors under the group's name band.
        const { container } = renderCard(true, "series");
        const cardRoot = container.querySelector<HTMLElement>(
            "[data-canvas-drag-root]"
        )!;
        const cardAnchorLayer = anchorDots(cardRoot)[0].parentElement!;
        expect(cardRoot.classList.contains("isolate")).toBe(false);
        expect(zIndexOf(cardRoot)).toBe(0);

        const group = render(() => (
            <GroupAnchorPoints
                groupId="g1"
                width={400}
                height={300}
                zoom={0.1}
                onSelectAnchor={noop}
                isSelected={false}
                sourceAnchor={null}
            />
        ));
        const groupAnchorLayer = anchorDots(group.container)[0].parentElement!;
        expect(zIndexOf(groupAnchorLayer)).toBeGreaterThan(zIndexOf(cardAnchorLayer));
    });

    it("are not rendered outside connection mode", () => {
        const { container } = renderCard(false);
        expect(anchorDots(container)).toHaveLength(0);
    });
});
