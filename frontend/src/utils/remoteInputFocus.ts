import { createStore, produce } from "solid-js/store";
import { z } from "zod";
import {
    InputFocusPresenceEventSchema,
    type InputFocusTarget
} from "@draft-sim/shared-types";
import { presenceLeaveSchema } from "./presence";

const inputFocusSnapshotSchema = z.array(
    InputFocusPresenceEventSchema.omit({ canvasId: true })
);

export type RemoteInputFocus = { userId: string; target: InputFocusTarget };

/** Map key for a focused draft slot. */
export const slotFocusKey = (draftId: string, pickIndex: number) =>
    `${draftId}:${pickIndex}`;

/** Map key for a focused pool role row (its per-role "+" picker). */
export const poolRoleFocusKey = (placementId: string, role: string) =>
    `pool:${placementId}:${role}`;

export const inputFocusKey = (target: InputFocusTarget) =>
    target.kind === "poolRole"
        ? poolRoleFocusKey(target.placementId, target.role)
        : slotFocusKey(target.draftId, target.pickIndex);

// Same contract as createRemoteSelectionTracker: quiet validation, per-canvas
// events, self filtered at receive time (covers this user's other tabs).
export function createRemoteInputFocusTracker(selfId: () => string | undefined) {
    const [focuses, setFocuses] = createStore<Record<string, RemoteInputFocus>>({});

    const drop = (userId: string) =>
        setFocuses(
            produce((draft) => {
                delete draft[userId];
            })
        );

    return {
        focuses(): RemoteInputFocus[] {
            return Object.values(focuses);
        },

        focusOf(userId: string): RemoteInputFocus | undefined {
            return focuses[userId];
        },

        handleInputFocusPresence(rawData: unknown, canvasId: string) {
            const result = InputFocusPresenceEventSchema.safeParse(rawData);
            if (!result.success || result.data.canvasId !== canvasId) return;
            const { userId, target } = result.data;
            if (userId === selfId()) return;
            if (!target) {
                drop(userId);
                return;
            }
            setFocuses(
                produce((draft) => {
                    draft[userId] = { userId, target };
                })
            );
        },

        handleSnapshot(rawData: unknown) {
            const result = inputFocusSnapshotSchema.safeParse(rawData);
            if (!result.success) return;
            setFocuses(
                produce((draft) => {
                    for (const key of Object.keys(draft)) delete draft[key];
                    for (const { userId, target } of result.data) {
                        if (userId !== selfId() && target)
                            draft[userId] = { userId, target };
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
            setFocuses(
                produce((draft) => {
                    for (const key of Object.keys(draft)) delete draft[key];
                })
            );
        }
    };
}
