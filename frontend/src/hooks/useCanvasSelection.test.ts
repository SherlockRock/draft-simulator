// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { useCanvasSelection } from "./useCanvasSelection";
import { selectionOf } from "../utils/canvasSelection";
import { subtreeMoveWrites } from "../utils/groupSubtreeMove";
import type { CanvasDraft, CanvasGroup } from "../utils/schemas";

const card = (id: string, parent: string | null = null): CanvasDraft => ({
    draft_id: `placement-${id}`,
    group_id: parent,
    positionX: 10,
    positionY: 20,
    source_type: "canvas",
    Draft: { id, name: id, picks: [], type: "canvas" }
});
const group = (id: string, parent: string | null = null): CanvasGroup => ({
    id,
    canvas_id: "canvas",
    name: id,
    type: "custom",
    parent_group_id: parent,
    positionX: 100,
    positionY: 200,
    width: 800,
    height: 600,
    metadata: {}
});
const mouse = (x = 0, y = 0, shiftKey = false) =>
    new MouseEvent("mousedown", {
        clientX: x,
        clientY: y,
        button: 0,
        buttons: 1,
        shiftKey,
        cancelable: true
    });
const draftItem = (id: string) => ({ kind: "draft" as const, id });
const groupItem = (id: string) => ({ kind: "group" as const, id });
const disposers: (() => void)[] = [];
afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
});

const setup = (
    initialDrafts = [card("a"), card("b")],
    initialGroups: CanvasGroup[] = []
) =>
    createRoot((dispose) => {
        disposers.push(dispose);
        const [drafts, setDrafts] = createStore(initialDrafts);
        const [groups, setGroups] = createStore(initialGroups);
        const [canEdit, setCanEdit] = createSignal(true);
        const [connection, setConnection] = createSignal(false);
        const [local, setLocal] = createSignal(false);
        const tree = () => ({ drafts, groups, annotations: [] });
        const writeDraft = vi.fn(
            (id: string, position: { positionX: number; positionY: number }) =>
                setDrafts((d) => d.Draft.id === id, {
                    positionX: position.positionX,
                    positionY: position.positionY
                })
        );
        const moveGroup = vi.fn((id: string, dx: number, dy: number) => {
            for (const row of subtreeMoveWrites(tree(), id, dx, dy))
                setGroups((g) => g.id === row.id, row);
        });
        const commit = vi.fn();
        const emitSelectionMove = vi.fn();
        const resyncGroupSize = vi.fn();
        const onFirstMarquee = vi.fn();
        const onSelect = vi.fn();
        const cardLayout = vi.fn(() => "wide" as const);
        const hook = useCanvasSelection({
            tree,
            cardLayout,
            viewport: () => ({ x: 5, y: 10, zoom: 2 }),
            screenToWorld: (x, y) => ({ x: x / 2 + 5, y: y / 2 + 10 }),
            canEdit,
            isConnectionMode: connection,
            isLocalMode: local,
            writeDraft,
            moveGroup,
            commit,
            emitSelectionMove,
            resyncGroupSize,
            onFirstMarquee,
            onSelect
        });
        return {
            hook,
            drafts,
            groups,
            setDrafts,
            setGroups,
            setCanEdit,
            setConnection,
            setLocal,
            writeDraft,
            moveGroup,
            commit,
            emitSelectionMove,
            resyncGroupSize,
            onFirstMarquee,
            onSelect,
            cardLayout
        };
    });

describe("useCanvasSelection", () => {
    it("selects, toggles, narrows on release and prunes deleted ids permanently", () => {
        const s = setup();
        expect(s.hook.handleSelectPress(draftItem("a"), mouse())).toBe(false);
        s.hook.handleSelectPress(draftItem("b"), mouse(0, 0, true));
        expect(s.hook.selection().drafts.size).toBe(2);
        expect(s.hook.handleSelectPress(draftItem("a"), mouse())).toBe(true);
        expect(s.hook.isGestureActive()).toBe(true);
        s.hook.onMouseUp(mouse());
        expect([...s.hook.selection().drafts]).toEqual(["a"]);
        expect(s.commit).not.toHaveBeenCalled();
        s.setDrafts((rows) => rows.filter((d) => d.Draft.id !== "a"));
        expect(s.hook.selectionItems()).toEqual([]);
        s.setDrafts((rows) => [...rows, card("a")]);
        expect(s.hook.selectionItems()).toEqual([]);
    });

    it("marquees direct children in world coordinates and exposes container-relative bounds", () => {
        const s = setup(
            [card("child", "parent"), card("root")],
            [group("parent"), group("nested", "parent")]
        );
        const body = document.createElement("div");
        body.dataset.groupId = "parent";
        body.addEventListener("mousedown", s.hook.startMarquee);
        body.dispatchEvent(mouse(208, 418)); // world (109, 219)
        s.hook.onMouseMove(mouse(210, 418));
        expect(s.onFirstMarquee).not.toHaveBeenCalled();
        s.hook.onMouseMove(mouse(218, 428));
        s.hook.onMouseMove(mouse(220, 430));
        expect(s.onFirstMarquee).toHaveBeenCalledTimes(1);
        expect([...s.hook.selection().drafts]).toEqual(["child"]);
        expect([...s.hook.selection().groups]).toEqual(["nested"]);
        expect(s.hook.marqueeScreenBounds()).toEqual({
            left: 208,
            top: 418,
            width: 12,
            height: 12
        });
        expect(s.hook.selectionWorldBounds()).toBeNull();
        expect(s.hook.selectionScreenBounds()).toBeNull();
        s.hook.onMouseUp(mouse());
        expect(s.hook.marqueeScreenBounds()).toBeNull();
        expect(s.hook.selectionScreenBounds()?.left).toBe(190);
        expect(s.hook.selectionWorldBounds()?.x).toBe(100);
    });

    it("adds with shift marquee; empty click clears unless shift is held", () => {
        const s = setup();
        s.hook.setSelection(selectionOf([draftItem("a")]));
        s.hook.startMarquee(mouse(0, 0, true));
        s.hook.onMouseMove(mouse(20, 30));
        s.hook.onMouseUp(mouse(20, 30, true));
        expect(s.hook.selection().drafts.size).toBe(2);
        s.hook.startMarquee(mouse(2000, 2000, true));
        s.hook.onMouseUp(mouse(2000, 2000, true));
        expect(s.hook.selection().drafts.size).toBe(2);
        s.hook.startMarquee(mouse(2000, 2000));
        s.hook.onMouseUp(mouse(2000, 2000));
        expect(s.hook.selectionItems()).toEqual([]);
    });

    it("moves roots once with incremental subtrees, relays frames, commits one batch and refits parents", () => {
        const s = setup(
            [card("a", "parent"), card("b", "moving")],
            [group("parent"), group("moving"), group("nested", "moving")]
        );
        s.hook.setSelection(
            selectionOf([
                draftItem("a"),
                draftItem("b"),
                groupItem("moving"),
                groupItem("nested")
            ])
        );
        s.hook.handleSelectPress(draftItem("a"), mouse());
        expect(s.hook.isDragging(draftItem("a"))).toBe(true);
        expect(s.hook.isDragging(draftItem("b"))).toBe(false);
        s.hook.onMouseMove(mouse(10, 20));
        s.hook.onMouseMove(mouse(20, 40));
        expect(s.groups.find((g) => g.id === "nested")?.positionX).toBe(110);
        expect(s.drafts[0].positionX).toBe(20);
        expect(s.drafts[1].positionX).toBe(10);
        expect(s.moveGroup.mock.calls).toEqual([
            ["moving", 5, 10],
            ["moving", 5, 10]
        ]);
        expect(s.emitSelectionMove).toHaveBeenLastCalledWith({
            drafts: [{ draftId: "a", positionX: 20, positionY: 40 }],
            groups: [{ groupId: "moving", positionX: 110, positionY: 220 }]
        });
        s.hook.onMouseUp(mouse(20, 40));
        expect(s.commit).toHaveBeenCalledExactlyOnceWith({
            positions: [{ draft_id: "placement-a", positionX: 20, positionY: 40 }],
            groups: [{ id: "moving", positionX: 110, positionY: 220 }]
        });
        expect(s.resyncGroupSize).toHaveBeenCalledExactlyOnceWith("parent");
        expect(s.hook.isDragging(draftItem("a"))).toBe(false);
    });

    it("never writes, relays or commits for viewers, but allows click/shift/marquee", () => {
        const s = setup();
        s.setCanEdit(false);
        expect(s.hook.handleSelectPress(draftItem("a"), mouse())).toBe(true);
        s.hook.handleSelectPress(draftItem("b"), mouse(0, 0, true));
        s.hook.handleSelectPress(draftItem("a"), mouse());
        s.hook.onMouseMove(mouse(20, 20));
        s.hook.onMouseUp(mouse(20, 20));
        s.hook.startMarquee(mouse());
        s.hook.onMouseMove(mouse(20, 30));
        s.hook.onMouseUp(mouse());
        expect(s.hook.selection().drafts.size).toBe(2);
        expect(s.writeDraft).not.toHaveBeenCalled();
        expect(s.commit).not.toHaveBeenCalled();
        expect(s.emitSelectionMove).not.toHaveBeenCalled();
    });

    it("pins series games and direct grid members, and does not relay local moves", () => {
        const grid = group("grid");
        grid.metadata.layout = "grid";
        const series = group("series");
        series.type = "series";
        const s = setup(
            [card("game", "series"), card("grid-card", "grid"), card("free")],
            [grid, series, group("grid-child", "grid")]
        );
        s.setLocal(true);
        s.hook.setSelection(
            selectionOf([
                draftItem("game"),
                draftItem("grid-card"),
                draftItem("free"),
                groupItem("grid-child")
            ])
        );
        s.hook.handleSelectPress(draftItem("free"), mouse());
        s.hook.onMouseMove(mouse(20, 20));
        s.hook.onMouseUp(mouse());
        expect(s.writeDraft).toHaveBeenCalledTimes(1);
        expect(s.moveGroup).not.toHaveBeenCalled();
        expect(s.emitSelectionMove).not.toHaveBeenCalled();
        expect(
            s.commit.mock.calls[0][0].positions.map(
                (d: { draft_id: string }) => d.draft_id
            )
        ).toEqual(["placement-free"]);
    });

    it("clears and disables selection in connection mode and cancels gestures", () => {
        const s = setup();
        s.hook.setSelection(selectionOf([draftItem("a")]));
        s.hook.startMarquee(mouse());
        s.setConnection(true);
        expect(s.hook.selectionItems()).toEqual([]);
        expect(s.hook.isGestureActive()).toBe(false);
        s.hook.setSelection(selectionOf([draftItem("b")]));
        s.hook.startMarquee(mouse());
        expect(s.hook.isGestureActive()).toBe(false);
        s.setConnection(false);
        expect(s.hook.selectionItems()).toEqual([]);
    });

    describe.each(["buttonless move", "window blur"])("lost release: %s", (release) => {
        const finish = (s: ReturnType<typeof setup>) => {
            if (release === "window blur") window.dispatchEvent(new Event("blur"));
            else
                s.hook.onMouseMove(
                    new MouseEvent("mousemove", {
                        clientX: 2000,
                        clientY: 2000,
                        buttons: 2
                    })
                );
        };

        it("drops the marquee and keeps its last selection without extending it", () => {
            const s = setup();
            s.hook.startMarquee(mouse());
            s.hook.onMouseMove(mouse(20, 30));
            const selected = s.hook.selection();
            expect(selected.drafts.size).toBe(2);
            finish(s);
            expect(s.hook.isGestureActive()).toBe(false);
            expect(s.hook.marqueeScreenBounds()).toBeNull();
            expect(s.hook.selection()).toBe(selected);
            expect(s.hook.onMouseUp(mouse())).toBe(false);
        });

        it("commits and refits the last applied drag exactly once", () => {
            const s = setup([card("a", "parent"), card("b")], [group("parent")]);
            s.hook.setSelection(selectionOf([draftItem("a"), draftItem("b")]));
            s.hook.handleSelectPress(draftItem("a"), mouse());
            s.hook.onMouseMove(mouse(20, 40));
            finish(s);
            expect(s.commit).toHaveBeenCalledExactlyOnceWith({
                positions: [
                    { draft_id: "placement-a", positionX: 20, positionY: 40 },
                    { draft_id: "placement-b", positionX: 20, positionY: 40 }
                ],
                groups: []
            });
            expect(s.resyncGroupSize).toHaveBeenCalledExactlyOnceWith("parent");
            expect(s.hook.isGestureActive()).toBe(false);
            expect(s.hook.onMouseUp(mouse())).toBe(false);
            expect(s.hook.onMouseMove(mouse(200, 400))).toBe(false);
            expect(s.commit).toHaveBeenCalledTimes(1);
        });

        it("narrows a press without movement, and never commits after edit access is lost", () => {
            const s = setup();
            s.hook.setSelection(selectionOf([draftItem("a"), draftItem("b")]));
            s.hook.handleSelectPress(draftItem("a"), mouse());
            finish(s);
            expect([...s.hook.selection().drafts]).toEqual(["a"]);
            s.hook.setSelection(selectionOf([draftItem("a"), draftItem("b")]));
            s.hook.handleSelectPress(draftItem("a"), mouse());
            s.hook.onMouseMove(mouse(20, 40));
            s.setCanEdit(false);
            finish(s);
            expect(s.hook.isGestureActive()).toBe(false);
            expect(s.commit).not.toHaveBeenCalled();
            expect(s.resyncGroupSize).not.toHaveBeenCalled();
        });
    });

    it("moves 500 drafts by Draft.id, skips deleted roots, and defers bounds until release", () => {
        const s = setup(Array.from({ length: 500 }, (_, i) => card(`draft-${i}`)));
        s.hook.setSelection(selectionOf(s.drafts.map((d) => draftItem(d.Draft.id))));
        expect(s.hook.selectionWorldBounds()?.x).toBe(10);
        s.hook.handleSelectPress(draftItem("draft-0"), mouse());
        s.cardLayout.mockClear();
        expect(s.hook.selectionWorldBounds()).toBeNull();
        expect(s.hook.selectionScreenBounds()).toBeNull();
        s.hook.onMouseMove(mouse(20, 40));
        expect(s.writeDraft).toHaveBeenCalledTimes(500);
        expect(s.emitSelectionMove.mock.lastCall?.[0].drafts).toEqual(
            s.drafts.map((d) => ({ draftId: d.Draft.id, positionX: 20, positionY: 40 }))
        );
        s.setDrafts((rows) => rows.filter((d) => d.Draft.id !== "draft-250"));
        s.hook.onMouseMove(mouse(40, 80));
        expect(s.hook.selection().drafts.size).toBe(499);
        expect(s.writeDraft).toHaveBeenCalledTimes(999);
        expect(s.emitSelectionMove.mock.lastCall?.[0]).toEqual({
            drafts: s.drafts.map((d) => ({
                draftId: d.Draft.id,
                positionX: 30,
                positionY: 60
            })),
            groups: []
        });
        expect(s.hook.selectionScreenBounds()).toBeNull();
        expect(s.cardLayout).not.toHaveBeenCalled();
        s.hook.onMouseUp(mouse());
        expect(s.commit).toHaveBeenCalledExactlyOnceWith({
            positions: s.drafts.map((d) => ({
                draft_id: d.draft_id,
                positionX: 30,
                positionY: 60
            })),
            groups: []
        });
        expect(s.hook.selectionWorldBounds()).toMatchObject({ x: 30, y: 60 });
        expect(s.hook.selectionScreenBounds()).toMatchObject({ left: 50, top: 100 });
    });

    it.each([false, true])(
        "restores a cancelled marquee's base before Escape clears (shift=%s)",
        (shift) => {
            const s = setup();
            const base = selectionOf([draftItem("a")]);
            s.hook.setSelection(base);
            s.hook.startMarquee(mouse(0, 0, shift));
            s.hook.onMouseMove(mouse(20, 30));
            s.hook.cancelGesture();
            expect([...s.hook.selection().drafts]).toEqual(shift ? ["a"] : []);
            expect(s.hook.marqueeScreenBounds()).toBeNull();
            s.hook.clearSelection();
            expect(s.hook.onMouseUp(mouse())).toBe(false);
            expect(s.hook.selectionItems()).toEqual([]);
            expect(s.commit).not.toHaveBeenCalled();
        }
    );

    it("rolls back moved roots and subtrees, relays origins once and never commits after Escape", () => {
        const s = setup(
            [card("a", "parent"), card("b", "moving")],
            [group("parent"), group("moving"), group("nested", "moving")]
        );
        s.hook.setSelection(
            selectionOf([
                draftItem("a"),
                draftItem("b"),
                groupItem("moving"),
                groupItem("nested")
            ])
        );
        s.hook.handleSelectPress(draftItem("a"), mouse());
        s.hook.onMouseMove(mouse(10, 20));
        s.hook.onMouseMove(mouse(20, 40));
        s.emitSelectionMove.mockClear();
        s.hook.cancelGesture();
        expect(s.drafts[0]).toMatchObject({
            positionX: 10,
            positionY: 20,
            group_id: "parent"
        });
        expect(
            s.groups
                .filter((g) => g.id !== "parent")
                .map((g) => [g.positionX, g.positionY])
        ).toEqual([
            [100, 200],
            [100, 200]
        ]);
        expect(s.moveGroup).toHaveBeenLastCalledWith("moving", -10, -20);
        expect(s.emitSelectionMove).toHaveBeenCalledExactlyOnceWith(
            {
                drafts: [{ draftId: "a", positionX: 10, positionY: 20 }],
                groups: [{ groupId: "moving", positionX: 100, positionY: 200 }]
            },
            true
        );
        s.hook.clearSelection();
        expect(s.hook.isGestureActive()).toBe(false);
        expect(s.hook.onMouseUp(mouse())).toBe(false);
        expect(s.hook.onMouseMove(mouse(30, 60))).toBe(false);
        expect(s.commit).not.toHaveBeenCalled();
        expect(s.resyncGroupSize).not.toHaveBeenCalled();
    });

    it.each(["local", "view-only", "unmoved"])(
        "does not relay cancellation in %s mode",
        (mode) => {
            const s = setup();
            if (mode === "local") s.setLocal(true);
            if (mode === "view-only") s.setCanEdit(false);
            s.hook.setSelection(selectionOf([draftItem("a"), draftItem("b")]));
            s.hook.handleSelectPress(draftItem("a"), mouse());
            if (mode !== "unmoved") s.hook.onMouseMove(mouse(20, 40));
            s.hook.cancelGesture();
            expect(s.drafts.map((d) => [d.positionX, d.positionY])).toEqual([
                [10, 20],
                [10, 20]
            ]);
            expect(s.emitSelectionMove).not.toHaveBeenCalled();
            expect(s.commit).not.toHaveBeenCalled();
            expect(s.hook.onMouseUp(mouse())).toBe(false);
        }
    );

    it("removes its blur listener on cleanup", () => {
        const s = setup();
        s.hook.setSelection(selectionOf([draftItem("a"), draftItem("b")]));
        s.hook.handleSelectPress(draftItem("a"), mouse());
        s.hook.onMouseMove(mouse(20, 40));
        disposers.pop()?.();
        window.dispatchEvent(new Event("blur"));
        expect(s.commit).not.toHaveBeenCalled();
    });
});
