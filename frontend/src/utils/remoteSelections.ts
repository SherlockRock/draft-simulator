import { createStore, produce } from "solid-js/store";
import { z } from "zod";
import { presenceLeaveSchema } from "./presence";

// Local wire schema until shared-types gains the canonical SelectionPresenceEventSchema;
// the controller will reconcile the two when the backend and frontend tasks meet.
const selectionItemsSchema = z
    .array(
        z.object({
            kind: z.enum(["draft", "group", "annotation", "pool"]),
            id: z.string().min(1)
        })
    )
    .max(500);
const remoteSelectionSchema = z.object({
    userId: z.string().min(1),
    items: selectionItemsSchema
});
const selectionPresenceEventSchema = remoteSelectionSchema.extend({
    canvasId: z.string().min(1)
});
const selectionSnapshotSchema = z.array(remoteSelectionSchema);

export type RemoteSelection = z.infer<typeof remoteSelectionSchema>;

// Like annotationLocks: quiet validation, per-canvas events and self filtering.
// The provider scopes snapshots and calls reset on canvas changes. Explicit
// assignment/deletion also replaces shorter arrays in Solid's server test build.
export function createRemoteSelectionTracker(selfId: () => string | undefined) {
    const [selections, setSelections] = createStore<Record<string, RemoteSelection>>({});

    const drop = (userId: string) =>
        setSelections(
            produce((draft) => {
                delete draft[userId];
            })
        );

    return {
        selections(): RemoteSelection[] {
            return Object.values(selections);
        },

        selectionOf(userId: string): RemoteSelection | undefined {
            return selections[userId];
        },

        handleSelectionPresence(rawData: unknown, canvasId: string) {
            const result = selectionPresenceEventSchema.safeParse(rawData);
            if (!result.success || result.data.canvasId !== canvasId) return;
            const { userId, items } = result.data;
            if (userId === selfId()) return;
            if (!items.length) {
                drop(userId);
                return;
            }
            setSelections(
                produce((draft) => {
                    draft[userId] = { userId, items };
                })
            );
        },

        handleSnapshot(rawData: unknown) {
            const result = selectionSnapshotSchema.safeParse(rawData);
            if (!result.success) return;
            setSelections(
                produce((draft) => {
                    for (const key of Object.keys(draft)) delete draft[key];
                    for (const selection of result.data) {
                        if (selection.userId !== selfId() && selection.items.length) {
                            draft[selection.userId] = selection;
                        }
                    }
                })
            );
        },

        handlePresenceLeave(rawData: unknown, canvasId: string) {
            const result = presenceLeaveSchema.safeParse(rawData);
            if (!result.success || result.data.canvasId !== canvasId) return;
            drop(result.data.userId);
        },

        reset() {
            setSelections(
                produce((draft) => {
                    for (const key of Object.keys(draft)) delete draft[key];
                })
            );
        }
    };
}
