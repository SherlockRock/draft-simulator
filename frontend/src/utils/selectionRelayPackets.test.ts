import { describe, expect, it } from "vitest";
import { MAX_SELECTION_RELAY_ITEMS, SelectionMovedSchema } from "@draft-sim/shared-types";
import { selectionRelayPackets } from "./selectionRelayPackets";

describe("selectionRelayPackets", () => {
    it("splits across all four kinds at the shared cap without losing rows", () => {
        const positions = Array.from({ length: 260 }, (_, i) => ({
            positionX: i,
            positionY: -i
        }));
        const payload = {
            drafts: positions.map((p, i) => ({ ...p, draftId: `d-${i}` })),
            groups: positions.map((p, i) => ({ ...p, groupId: `g-${i}` })),
            annotations: positions.map((p, i) => ({ ...p, annotationId: `a-${i}` })),
            pools: positions.map((p, i) => ({ ...p, placementId: `p-${i}` }))
        };
        const packets = selectionRelayPackets(payload);
        expect(packets).toHaveLength(3);
        for (const packet of packets) {
            expect(Object.values(packet).flat().length).toBeLessThanOrEqual(
                MAX_SELECTION_RELAY_ITEMS
            );
            expect(SelectionMovedSchema.safeParse(packet).success).toBe(true);
        }
        for (const key of ["drafts", "groups", "annotations", "pools"] as const)
            expect(packets.map((p) => p[key] ?? []).flat()).toEqual(payload[key]);
    });

    it("includes annotation/pool-only packets and omits empty packets", () => {
        expect(selectionRelayPackets({ drafts: [], groups: [] })).toEqual([]);
        expect(
            selectionRelayPackets({
                drafts: [],
                groups: [],
                pools: [{ placementId: "p", positionX: 1, positionY: 2 }]
            })
        ).toEqual([
            {
                drafts: [],
                groups: [],
                annotations: [],
                pools: [{ placementId: "p", positionX: 1, positionY: 2 }]
            }
        ]);
    });
});
