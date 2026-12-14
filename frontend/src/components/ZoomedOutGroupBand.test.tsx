// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { SeriesGroupContainer } from "./SeriesGroupContainer";
import { CustomGroupContainer } from "./CustomGroupContainer";
import type { CanvasGroup } from "../utils/schemas";
import { GROUP_BORDER_WIDTH, SERIES_HEADER_HEIGHT } from "../utils/helpers";
import { groupInsetPx } from "../utils/canvasTree";

afterEach(() => cleanup());

const group = (overrides: Partial<CanvasGroup>): CanvasGroup => ({
    id: "g1",
    canvas_id: "canvas-1",
    name: "Spring Split W4",
    type: "custom",
    positionX: 0,
    positionY: 0,
    parent_group_id: null,
    metadata: {},
    ...overrides
});

const noop = () => {};

const renderSeries = (initiallyZoomedOut: boolean, onGroupMouseDown = vi.fn()) => {
    const [zoomedOut, setZoomedOut] = createSignal(initiallyZoomedOut);
    const result = render(() => (
        <SeriesGroupContainer
            group={group({
                type: "series",
                metadata: {
                    blueTeamName: "Aurora",
                    redTeamName: "Nova",
                    seriesType: "fearless",
                    gameType: "official"
                }
            })}
            drafts={[]}
            zoom={() => 0.2}
            zoomedOutName={zoomedOut}
            isPanning={false}
            onGroupMouseDown={onGroupMouseDown}
            onBodyMouseDown={noop}
            canEdit={() => true}
            isConnectionMode={false}
            cardLayout={() => "wide"}
            onUpdateDraftMetadata={noop}
            isLeagueRefreshing={() => false}
            renderDraftCard={() => null}
        />
    ));
    return { ...result, setZoomedOut };
};

const renderCustom = (
    initiallyZoomedOut: boolean,
    metadata: CanvasGroup["metadata"] = {},
    onGroupMouseDown = vi.fn()
) => {
    const [zoomedOut, setZoomedOut] = createSignal(initiallyZoomedOut);
    const result = render(() => (
        <CustomGroupContainer
            group={group({ width: 800, height: 600, metadata })}
            drafts={[]}
            childGroupCount={0}
            childAnnotationCount={0}
            zoom={() => 0.2}
            zoomedOutName={zoomedOut}
            isPanning={false}
            onGroupMouseDown={onGroupMouseDown}
            onBodyMouseDown={noop}
            onRenameGroup={noop}
            onResizeGroup={noop}
            onResizeEnd={noop}
            canEdit={() => true}
            isConnectionMode={false}
            isDragTarget={false}
            isDragSource={false}
            isExitingSource={false}
            gridItems={[]}
            gridCols={3}
            contentMinWidth={0}
            contentMinHeight={0}
            maxLeftEdgeDelta={0}
            cardLayout={() => "wide"}
        >
            {null}
        </CustomGroupContainer>
    ));
    return { ...result, setZoomedOut };
};

const band = (root: HTMLElement) =>
    root.querySelector<HTMLElement>('[data-zoomed-out-name="band"]');

describe("zoomed-out name band", () => {
    it("series: replaces the header inside the box, down to where the games start", () => {
        const onGroupMouseDown = vi.fn();
        const { container, setZoomedOut } = renderSeries(false, onGroupMouseDown);
        expect(band(container)).toBeNull();

        setZoomedOut(true);
        const el = band(container)!;
        expect(el).not.toBeNull();
        expect(el.style.height).toBe(
            `${groupInsetPx(group({ type: "series" })) - GROUP_BORDER_WIDTH}px`
        );
        // Inside the box: anchored at its top, never above it.
        expect(el.className).toContain("top-0");
        expect(el.style.bottom).toBe("");
        expect(el.textContent).toContain("Spring Split W4");
        expect(el.textContent).toContain("Aurora");
        expect(el.textContent).toContain("0 - 0");
        expect(el.textContent).toContain("Nova");
        // The rest of the header, as chips on the right like the header's.
        const chips = el.querySelector('[data-band-chips="right"]')!;
        expect(chips.textContent).toContain("Fearless");
        expect(chips.textContent).toContain("Official");
        expect(chips.textContent).toContain("In Progress");
        // The covered header is hidden (and so leaves the tab order).
        const header = container.querySelector<HTMLElement>(
            `div[style*="height: ${SERIES_HEADER_HEIGHT}px"]`
        )!;
        expect(header.classList.contains("invisible")).toBe(true);

        fireEvent.mouseDown(el);
        expect(onGroupMouseDown).toHaveBeenCalledWith("g1", expect.anything());
    });

    it("custom grid: covers header + top padding; row/column labels hide", () => {
        const { container, setZoomedOut } = renderCustom(false, {
            layout: "grid",
            colLabels: ["Blue side"]
        });
        expect(container.textContent).toContain("Blue side");

        setZoomedOut(true);
        expect(band(container)!.style.height).toBe(
            `${groupInsetPx(group({ metadata: { layout: "grid" } })) - GROUP_BORDER_WIDTH}px`
        );
        expect(band(container)!.textContent).toContain("Spring Split W4");
        expect(container.textContent).not.toContain("Blue side");
    });

    it("free custom group: covers only its header", () => {
        const { container } = renderCustom(true);
        expect(band(container)!.style.height).toBe(
            `${groupInsetPx(group({})) - GROUP_BORDER_WIDTH}px`
        );
    });

    it("no group element is placed above its box any more", () => {
        const { container } = renderSeries(true);
        const { container: custom } = renderCustom(true);
        for (const root of [container, custom]) {
            for (const el of root.querySelectorAll<HTMLElement>("[style]")) {
                expect(el.style.bottom).not.toContain("100%");
            }
        }
    });
});

describe("group headers are information only", () => {
    it("have no buttons at normal zoom", () => {
        const { container } = renderSeries(false);
        const { container: custom } = renderCustom(false);
        expect(container.querySelectorAll("button").length).toBe(0);
        expect(container.querySelectorAll("a").length).toBe(0);
        expect(custom.querySelectorAll("button").length).toBe(0);
    });
});
