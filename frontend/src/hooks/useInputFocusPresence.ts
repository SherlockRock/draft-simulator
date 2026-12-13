import {
    createEffect,
    createMemo,
    createSignal,
    onCleanup,
    untrack,
    type Accessor
} from "solid-js";
import type { Socket } from "socket.io-client";
import type { InputFocusTarget, Role } from "@draft-sim/shared-types";
import { presenceColor, type PresenceUser } from "../utils/presence";
import {
    inputFocusKey,
    poolRoleFocusKey,
    slotFocusKey,
    type RemoteInputFocus
} from "../utils/remoteInputFocus";

/** Co-coaches focused on one input. `coaches[0]` owns the ring colour. */
export type RemoteFocus = {
    coaches: { userId: string; name: string; color: string }[];
};

// Coalesces open → advance → advance bursts (each pick retargets the picker)
// into one packet, so a fast picker sends its resting slot, not every hop.
const PUBLISH_DELAY_MS = 60;

const pageIsActive = () =>
    typeof document === "undefined" ||
    (document.visibilityState === "visible" && document.hasFocus());

/**
 * Whether this tab is the one in use: visible and focused. A coach who switches
 * tabs or windows stops showing a ring, and it comes back on return if the
 * picker is still open (Rourke, 2026-12-13).
 */
const usePageActive = (): Accessor<boolean> => {
    const [active, setActive] = createSignal(pageIsActive());
    if (typeof window === "undefined") return active;
    const update = () => setActive(pageIsActive());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    onCleanup(() => {
        window.removeEventListener("focus", update);
        window.removeEventListener("blur", update);
        document.removeEventListener("visibilitychange", update);
    });
    return active;
};

export const useInputFocusPresence = (deps: {
    canvasId: Accessor<string>;
    socket: Accessor<Socket | undefined>;
    connected: Accessor<boolean>;
    admissionVersion: Accessor<number>;
    isLocalMode: Accessor<boolean>;
    /** The local champion-input focus (the open picker's slot or pool role), or null. */
    target: Accessor<InputFocusTarget | null>;
    remoteFocuses: Accessor<RemoteInputFocus[]>;
    users: Accessor<PresenceUser[]>;
}) => {
    const pageActive = usePageActive();
    const targetKey = createMemo(() => {
        const target = pageActive() ? deps.target() : null;
        return target ? JSON.stringify(target) : "";
    });

    createEffect(() => {
        const canvasId = deps.canvasId();
        const socket = deps.socket();
        const connected = deps.connected();
        if (deps.isLocalMode() || !canvasId || !socket || !connected) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        // What the server last heard from this socket, so a close after an
        // open sends one clear and an idle canvas sends nothing at all.
        let sent = "";
        const publish = (key: string) => {
            clearTimeout(timer);
            timer = undefined;
            if (key === sent) return;
            sent = key;
            socket.emit("inputFocusPresence", {
                canvasId,
                target: key ? (JSON.parse(key) as InputFocusTarget) : null
            });
        };
        createEffect(() => {
            const key = targetKey();
            clearTimeout(timer);
            timer = setTimeout(() => publish(key), PUBLISH_DELAY_MS);
        });
        createEffect(() => {
            if (!deps.admissionVersion()) return;
            // A (re)admission resets the server's view of this socket.
            sent = "";
            const key = untrack(targetKey);
            if (key) publish(key);
        });
        onCleanup(() => {
            clearTimeout(timer);
            if (sent && socket.connected) {
                socket.emit("inputFocusPresence", {
                    canvasId,
                    target: null,
                    reason: "leave"
                });
            }
        });
    });

    const bySlot = createMemo(() => {
        const names = new Map(deps.users().map((u) => [u.userId, u.displayName]));
        const map = new Map<string, RemoteFocus>();
        const focuses = [...deps.remoteFocuses()].sort((a, b) =>
            a.userId.localeCompare(b.userId)
        );
        for (const { userId, target } of focuses) {
            const key = inputFocusKey(target);
            const entry = map.get(key) ?? { coaches: [] };
            entry.coaches.push({
                userId,
                name: names.get(userId) || "Someone",
                color: presenceColor(userId)
            });
            map.set(key, entry);
        }
        return map;
    });

    return {
        slotFocusOf: (draftId: string, pickIndex: number): RemoteFocus | null =>
            bySlot().get(slotFocusKey(draftId, pickIndex)) ?? null,
        poolRoleFocusOf: (placementId: string, role: Role): RemoteFocus | null =>
            bySlot().get(poolRoleFocusKey(placementId, role)) ?? null
    };
};
