// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { ConnectionComponent } from "./Connections";
import type { CanvasDraft, Connection } from "../utils/schemas";
import { DEFAULT_CARD_LAYOUT } from "../utils/canvasCardLayout";

const card = (id: string, x: number, y: number): CanvasDraft => ({
    draft_id: id,
    positionX: x,
    positionY: y,
    group_id: null,
    source_type: "canvas",
    Draft: { id, name: id, picks: Array(20).fill(""), type: "canvas" }
});

const connection = {
    id: "conn",
    canvas_id: "c",
    source_draft_ids: [{ type: "draft", draft_id: "src", anchor_type: "right" }],
    target_draft_ids: [{ type: "draft", draft_id: "tgt", anchor_type: "left" }],
    vertices: [],
    style: "solid"
} as unknown as Connection;

afterEach(() => cleanup());

describe("ConnectionComponent", () => {
    it("survives its only source card being deleted optimistically", () => {
        // deleteDraftMutation.onMutate drops the card from canvasDrafts and
        // leaves the connection until the server prunes it.
        const [drafts, setDrafts] = createSignal([
            card("src", 0, 0),
            card("tgt", 1000, 0)
        ]);
        const { container } = render(() => (
            <svg>
                <ConnectionComponent
                    connection={connection}
                    annotations={[]}
                    drafts={drafts()}
                    groups={[]}
                    annotationRect={() => ({ width: 0, height: 0 })}
                    zoom={() => 1}
                    screenToWorld={(x, y) => ({ x, y })}
                    onCreateVertex={vi.fn()}
                    onVertexDragStart={vi.fn()}
                    isConnectionMode={false}
                    onVertexClick={vi.fn()}
                    cardLayout={() => DEFAULT_CARD_LAYOUT}
                />
            </svg>
        ));
        const arrowheads = () =>
            container.querySelectorAll("path.pointer-events-none").length;
        expect(arrowheads()).toBe(1);
        expect(() => setDrafts([card("tgt", 1000, 0)])).not.toThrow();
        expect(arrowheads()).toBe(0);
    });
});
