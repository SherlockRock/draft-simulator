import { describe, expect, it } from "vitest";
import { createRoot } from "solid-js";
import { createStore } from "solid-js/store";
import { applyGroupResized } from "./canvasDeltas";
import { createCanvasVersionGate } from "./canvasVersionGate";
import type { CanvasDraft, CanvasGroup } from "./schemas";

const group = (id: string, x: number) =>
    ({
        id,
        type: "custom",
        positionX: x,
        positionY: 0,
        width: 100,
        height: 100
    }) as unknown as CanvasGroup;
const card = (id: string, x: number, groupId: string | null) =>
    ({
        draft_id: id,
        positionX: x,
        positionY: 0,
        group_id: groupId
    }) as unknown as CanvasDraft;

function observer() {
    return createRoot(() => {
        const [canvasGroups, setCanvasGroups] = createStore([group("g1", 100)]);
        const [canvasDrafts, setCanvasDrafts] = createStore([card("d1", 20, "g1")]);
        const target = {
            canvasGroups,
            setCanvasGroups,
            setCanvasDrafts,
            clearRelayedDrag: () => {}
        };
        return { canvasGroups, canvasDrafts, target };
    });
}

// A left-edge resize from x=100 to x=60 (40 px wider on the left). The editor
// rebases its child Card from 20 to 60 so it stays put in world space, and
// persists that Card itself (PUT …/draft/:id), which broadcasts its absolute
// position under its own version.
describe("groupResized", () => {
    it("a live (unversioned) frame rebases the child Cards by the edge delta", () => {
        const { canvasGroups, canvasDrafts, target } = observer();
        applyGroupResized(target, {
            groupId: "g1",
            positionX: 60,
            width: 140,
            height: 100
        });
        expect(canvasGroups[0].positionX).toBe(60);
        expect(canvasDrafts[0].positionX).toBe(60);
    });

    it("the committed (versioned) resize writes the frame only: Cards come from their own commits", () => {
        const { canvasGroups, canvasDrafts, target } = observer();
        applyGroupResized(target, {
            version: 11,
            canvasId: "c1",
            groupId: "g1",
            positionX: 60,
            width: 140,
            height: 100
        });
        expect(canvasGroups[0]).toMatchObject({ positionX: 60, width: 140 });
        expect(canvasDrafts[0].positionX).toBe(20);
    });

    it("card correction committed BEFORE the resize: the observer ends where the editor did", () => {
        const { canvasDrafts, target } = observer();
        const gate = createCanvasVersionGate({ refetch: async () => null });
        gate.reset(10);
        // v11: the editor's Card write (absolute), v12: the resize commit.
        gate.offer(11, "delta", () =>
            target.setCanvasDrafts((d) => d.draft_id === "d1", { positionX: 60 })
        );
        gate.offer(12, "delta", () =>
            applyGroupResized(target, {
                version: 12,
                canvasId: "c1",
                groupId: "g1",
                positionX: 60,
                width: 140,
                height: 100
            })
        );
        // It used to subtract the edge delta again: 60 - (60 - 100) = 100.
        expect(canvasDrafts[0].positionX).toBe(60);
    });
});
