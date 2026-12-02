import { MAX_SELECTION_RELAY_ITEMS } from "@draft-sim/shared-types";
import type { MultiDragRelayPayload } from "./canvasMultiDrag";

/** The wire limit counts every kind together, including annotation/pool-only drags. */
export const selectionRelayPackets = (payload: MultiDragRelayPayload) => {
    const entries = [
        ...payload.drafts,
        ...payload.groups,
        ...(payload.annotations ?? []),
        ...(payload.pools ?? [])
    ];
    const packets: MultiDragRelayPayload[] = [];
    for (let i = 0; i < entries.length; i += MAX_SELECTION_RELAY_ITEMS) {
        const rows = entries.slice(i, i + MAX_SELECTION_RELAY_ITEMS);
        packets.push({
            drafts: rows.filter((row) => "draftId" in row),
            groups: rows.filter((row) => "groupId" in row),
            annotations: rows.filter((row) => "annotationId" in row),
            pools: rows.filter((row) => "placementId" in row)
        });
    }
    return packets;
};
