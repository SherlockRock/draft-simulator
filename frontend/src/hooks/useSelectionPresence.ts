import { createEffect, createMemo, onCleanup, untrack, type Accessor } from "solid-js";
import type { Socket } from "socket.io-client";
import { MAX_SELECTION_PRESENCE_ITEMS } from "@draft-sim/shared-types";
import { presenceColor, type PresenceUser } from "../utils/presence";
import type { SelectionItem, WorldRect } from "../utils/canvasSelection";
import type { RemoteSelection } from "../utils/remoteSelections";

export const useSelectionPresence = (deps: {
    canvasId: Accessor<string>;
    socket: Accessor<Socket | undefined>;
    connected: Accessor<boolean>;
    admissionVersion: Accessor<number>;
    isLocalMode: Accessor<boolean>;
    items: Accessor<SelectionItem[]>;
    remoteSelections: Accessor<RemoteSelection[]>;
    users: Accessor<PresenceUser[]>;
    worldRectOf: (item: SelectionItem) => WorldRect | null;
}) => {
    // Marquee frames can rebuild the same set. Only a membership change sends.
    const membership = createMemo(() =>
        JSON.stringify(
            [...deps.items()]
                .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
                .slice(0, MAX_SELECTION_PRESENCE_ITEMS)
        )
    );
    createEffect(() => {
        const canvasId = deps.canvasId();
        const socket = deps.socket();
        const connected = deps.connected();
        if (deps.isLocalMode() || !canvasId || !socket || !connected) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let items: SelectionItem[] = [];
        createEffect(() => {
            items = JSON.parse(membership()) as SelectionItem[];
            // Trailing throttle: a continuous marquee still sends every 100ms,
            // and each window publishes only its latest membership.
            timer ??= setTimeout(() => {
                timer = undefined;
                socket.emit("selectionPresence", { canvasId, items });
            }, 100);
        });
        createEffect(() => {
            if (!deps.admissionVersion()) return;
            // Transport connect can precede room admission by more than the
            // throttle window. Republish when the server confirms the join.
            const currentItems = untrack(
                () => JSON.parse(membership()) as SelectionItem[]
            );
            if (currentItems.length === 0) return;
            clearTimeout(timer);
            timer = undefined;
            socket.emit("selectionPresence", { canvasId, items: currentItems });
        });
        onCleanup(() => {
            clearTimeout(timer);
            if (socket.connected)
                socket.emit("selectionPresence", {
                    canvasId,
                    items: [],
                    reason: "leave"
                });
        });
    });
    const remoteSelectionRects = createMemo(() => {
        const users = new Map(deps.users().map((u) => [u.userId, u.displayName]));
        return deps.remoteSelections().map(({ userId, items }) => ({
            userId,
            name: users.get(userId) || "Someone",
            color: presenceColor(userId),
            rects: items.flatMap((item) => {
                const rect = deps.worldRectOf(item);
                return rect ? [rect] : [];
            })
        }));
    });
    return remoteSelectionRects;
};
