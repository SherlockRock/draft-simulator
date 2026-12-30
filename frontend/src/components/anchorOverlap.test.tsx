// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { AnchorPoints } from "./AnchorPoints";
import { CanvasCard } from "./CanvasCard";
import { GroupAnchorPoints } from "./CustomGroupContainer";
import { cardHeight, cardWidth } from "../utils/helpers";
import type { AnchorType, CanvasDraft } from "../utils/schemas";
import type { CardLayout } from "../utils/canvasCardLayout";

/**
 * At low zoom a group's edge anchor (10/zoom world px) and the anchor of a
 * card or note inside the group near that edge (8/zoom world px) overlap, so
 * whichever paints on top would swallow the other's centre. A mousedown on an
 * anchor dot must act on the dot whose centre is nearest the pointer, so a
 * click on each centre selects its own target (small-fixes item 17, rounds
 * 3-4 of PR #44).
 *
 * jsdom does no layout, so this test supplies it: every rendered anchor dot
 * gets a client rect computed from its inline left/top/size (world px) plus the
 * world origin of the box it belongs to, scaled by the zoom. elementsFromPoint
 * returns the dots whose circle contains the point, topmost first: higher
 * anchor-layer z class first, later in the DOM first on a tie. The mousedown
 * goes to the topmost dot, as a browser would send it.
 */

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

type Placed = { el: HTMLElement; originX: number; originY: number; order: number };
let placed: Placed[] = [];
let zoom = 1;

const zIndexOf = (el: Element): number => {
    const match = /(?:^|\s)z-(?:\[(\d+)\]|(\d+))(?:\s|$)/.exec(el.className);
    return match ? Number(match[1] ?? match[2]) : 0;
};

const rectOf = (p: Placed) => {
    const size = parseFloat(p.el.style.width);
    const cx = (p.originX + parseFloat(p.el.style.left)) * zoom;
    const cy = (p.originY + parseFloat(p.el.style.top)) * zoom;
    const s = size * zoom;
    return { cx, cy, r: s / 2, rect: new DOMRect(cx - s / 2, cy - s / 2, s, s) };
};

/** Give every anchor dot under `root` a layout at world origin (x, y). */
const place = (root: ParentNode, originX: number, originY: number) => {
    for (const el of root.querySelectorAll<HTMLElement>(
        "div.rounded-full.cursor-pointer"
    )) {
        const p: Placed = { el, originX, originY, order: placed.length };
        placed.push(p);
        el.getBoundingClientRect = () => rectOf(p).rect;
    }
};

const topmostFirst = (a: Placed, b: Placed) =>
    zIndexOf(b.el.parentElement!) - zIndexOf(a.el.parentElement!) || b.order - a.order;

beforeEach(() => {
    placed = [];
    (document as Document & { elementsFromPoint: unknown }).elementsFromPoint = (
        x: number,
        y: number
    ) =>
        placed
            .filter((p) => {
                const { cx, cy, r } = rectOf(p);
                return Math.hypot(x - cx, y - cy) <= r;
            })
            .sort(topmostFirst)
            .map((p) => p.el);
});

/** Screen centre of the dot for `type` among the dots placed from `root`. */
const centreOf = (root: ParentNode, type: AnchorType) => {
    const order: AnchorType[] = ["top", "bottom", "left", "right"];
    const dots = placed.filter((p) => root.contains(p.el));
    const { cx, cy } = rectOf(dots[order.indexOf(type)]);
    return { x: cx, y: cy };
};

/** Press the mouse where a browser would deliver it: the topmost dot there. */
const pressAt = ({ x, y }: { x: number; y: number }) => {
    const target = document.elementsFromPoint(x, y)[0] as HTMLElement | undefined;
    expect(target, "a dot under the pointer").toBeTruthy();
    target!.dispatchEvent(
        new MouseEvent("mousedown", {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y
        })
    );
};

const noop = () => {};
const draft = {
    draft_id: "d1",
    positionX: 0,
    positionY: 0,
    group_id: "g1",
    source_type: "canvas",
    Draft: { id: "d1", name: "Game 1", picks: Array(20).fill(""), type: "canvas" }
} as CanvasDraft;

const LAYOUT: CardLayout = "wide";

const renderGroupAnchors = (width: number, height: number, onSelect: typeof noop) =>
    render(() => (
        <GroupAnchorPoints
            groupId="g1"
            width={width}
            height={height}
            zoom={zoom}
            onSelectAnchor={onSelect}
            isSelected={false}
            sourceAnchor={null}
        />
    ));

const renderCard = (group: "series" | "custom", onAnchorClick: typeof noop) =>
    render(() => (
        <CanvasCard
            canvasId="c1"
            isGrouped
            groupType={group}
            canvasDraft={draft}
            addBox={noop}
            deleteBox={noop}
            handleNameChange={noop}
            handlePickChange={noop}
            onLaneChange={noop}
            onBoxMouseDown={noop}
            cardLayout={() => LAYOUT}
            zoom={() => zoom}
            lodActive={() => zoom < 0.5}
            zoomedOutMode={() => "name"}
            isConnectionMode
            onAnchorClick={onAnchorClick}
            connectionSource={() => null}
            sourceAnchor={() => null}
            pickerTarget={() => null}
            onSlotOpen={noop}
            canEdit={() => true}
        />
    ));

/**
 * Renders a group's anchors and an inner box's anchors (inner box origin
 * (innerX, innerY) in the group's world frame; group anchors render last, as
 * in the app where the group's anchor layer follows its content), checks
 * that the two dots really overlap at this zoom, then clicks each centre.
 */
const expectEachCentreSelectsItsOwn = (opts: {
    renderInner: (onSelect: (...args: unknown[]) => void) => { container: HTMLElement };
    innerX: number;
    innerY: number;
    groupWidth: number;
    groupHeight: number;
    type: AnchorType;
}) => {
    const inner = vi.fn();
    const group = vi.fn();
    const innerView = opts.renderInner(inner);
    place(innerView.container, opts.innerX, opts.innerY);
    const groupView = renderGroupAnchors(opts.groupWidth, opts.groupHeight, group);
    place(groupView.container, 0, 0);

    const innerCentre = centreOf(innerView.container, opts.type);
    const groupCentre = centreOf(groupView.container, opts.type);
    // The geometry this guards: the inner anchor's centre is also covered by
    // the group's (larger, higher-painted) dot.
    expect(document.elementsFromPoint(innerCentre.x, innerCentre.y)).toHaveLength(2);

    pressAt(innerCentre);
    expect(group).not.toHaveBeenCalled();
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner.mock.calls[0]).toContain(opts.type);

    pressAt(groupCentre);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(group).toHaveBeenCalledTimes(1);
    expect(group).toHaveBeenCalledWith("g1", opts.type);
};

const CW = cardWidth(LAYOUT);
const CH = cardHeight(LAYOUT);

// Zooms at which the inner anchor's centre lies inside the group's dot: the
// dots are 8 and 10 screen px, their centres 16 (custom) or 20 (series)
// world px apart, so the overlap ends once the gap exceeds 5 screen px.
describe.each([0.1, 0.2])("overlapping series anchors at zoom %s", (z) => {
    beforeEach(() => {
        zoom = z;
    });

    // b. Series group: cards sit SERIES_PADDING_Y (20) above the group's
    // bottom edge; a middle card's centre is a few px off the group's centre.
    it("series group bottom anchor vs a series card's bottom anchor", () => {
        expectEachCentreSelectsItsOwn({
            renderInner: (fn) => renderCard("series", fn),
            innerX: 300,
            innerY: 40,
            groupWidth: 2 * 300 + CW + 6,
            groupHeight: 40 + CH + 20,
            type: "bottom"
        });
    });

    it("series group top anchor vs a series card's top anchor", () => {
        expectEachCentreSelectsItsOwn({
            renderInner: (fn) => renderCard("series", fn),
            innerX: 300,
            innerY: 20,
            groupWidth: 2 * 300 + CW + 6,
            groupHeight: 20 + CH + 20,
            type: "top"
        });
    });
});

describe.each([0.1, 0.2, 0.3])("overlapping custom-group anchors at zoom %s", (z) => {
    beforeEach(() => {
        zoom = z;
    });

    // c. Custom group tightly fitted around one wide card, 16px padding.
    it.each(["bottom", "left", "right"] as const)(
        "custom group %s anchor vs a custom-group card's anchor",
        (type) => {
            expectEachCentreSelectsItsOwn({
                renderInner: (fn) => renderCard("custom", fn),
                innerX: 16,
                innerY: 16,
                groupWidth: CW + 32,
                groupHeight: CH + 32,
                type
            });
        }
    );

    // d. A note in a custom group, 16 world px from the group's bottom edge.
    // CanvasAnnotation renders exactly this AnchorPoints for its anchors.
    it.each(["bottom", "right"] as const)(
        "custom group %s anchor vs a grouped note's anchor",
        (type) => {
            expectEachCentreSelectsItsOwn({
                renderInner: (fn) =>
                    render(() => (
                        <AnchorPoints
                            onSelectAnchor={fn}
                            width={() => 200}
                            height={() => 120}
                            zoom={zoom}
                            selected={() => false}
                            sourceAnchor={() => null}
                        />
                    )),
                innerX: 16,
                innerY: 16,
                groupWidth: 200 + 32,
                groupHeight: 120 + 32,
                type
            });
        }
    );
});

describe("anchor proximity resolution at zoom 1", () => {
    it("a lone anchor still selects itself, once", () => {
        zoom = 1;
        const group = vi.fn();
        const card = vi.fn();
        const cardView = renderCard("custom", card);
        place(cardView.container, 16, 16);
        const groupView = renderGroupAnchors(CW + 32, CH + 32, group);
        place(groupView.container, 0, 0);
        // At zoom 1 the dots are 8 and 10 px, 16 px apart: no overlap.
        const c = centreOf(cardView.container, "bottom");
        expect(document.elementsFromPoint(c.x, c.y)).toHaveLength(1);
        pressAt(c);
        expect(card).toHaveBeenCalledTimes(1);
        expect(card).toHaveBeenCalledWith("d1", "bottom");
        pressAt(centreOf(groupView.container, "bottom"));
        expect(group).toHaveBeenCalledTimes(1);
        expect(card).toHaveBeenCalledTimes(1);
    });
});
