// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import type { Socket } from "socket.io-client";
import type { InputFocusTarget } from "@draft-sim/shared-types";
import { useInputFocusPresence } from "./useInputFocusPresence";
import type { RemoteInputFocus } from "../utils/remoteInputFocus";
import { presenceColor } from "../utils/presence";

const disposers: (() => void)[] = [];
// jsdom's document never has focus; the hook only publishes from the tab in use.
let pageFocused = true;
beforeEach(() => {
    pageFocused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => pageFocused);
});
afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const setVisibility = (state: "visible" | "hidden") => {
    Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state
    });
    document.dispatchEvent(new Event("visibilitychange"));
};
afterEach(() => setVisibility("visible"));

const poolRole = (role: "top" | "mid"): InputFocusTarget => ({
    kind: "poolRole",
    placementId: "p-1",
    role
});

const slot = (pickIndex: number): InputFocusTarget => ({
    kind: "draftSlot",
    draftId: "d-1",
    pickIndex
});

const setup = (local = false) =>
    createRoot((dispose) => {
        disposers.push(dispose);
        const [canvasId, setCanvasId] = createSignal("canvas");
        const [connected, setConnected] = createSignal(true);
        const [admissionVersion, setAdmissionVersion] = createSignal(0);
        const [target, setTarget] = createSignal<InputFocusTarget | null>(null);
        const [remote, setRemote] = createSignal<RemoteInputFocus[]>([]);
        const socket = { connected: true, emit: vi.fn() };
        const hook = useInputFocusPresence({
            canvasId,
            socket: () => socket as unknown as Socket,
            connected,
            admissionVersion,
            isLocalMode: () => local,
            target,
            remoteFocuses: remote,
            users: () => [
                { userId: "alice", displayName: "Alice", picture: null },
                { userId: "bob", displayName: "Bob", picture: null }
            ]
        });
        return {
            dispose,
            setCanvasId,
            setConnected,
            setAdmissionVersion,
            setTarget,
            setRemote,
            socket,
            hook
        };
    });

describe("input focus presence", () => {
    it("sends nothing while idle and coalesces a burst into the resting slot", () => {
        vi.useFakeTimers();
        const s = setup();
        vi.advanceTimersByTime(200);
        expect(s.socket.emit).not.toHaveBeenCalled();
        s.setTarget(slot(1));
        s.setTarget(slot(2));
        s.setTarget(slot(3));
        vi.advanceTimersByTime(60);
        expect(s.socket.emit).toHaveBeenCalledExactlyOnceWith("inputFocusPresence", {
            canvasId: "canvas",
            target: slot(3)
        });
        s.setTarget({ ...slot(3) });
        vi.advanceTimersByTime(60);
        expect(s.socket.emit).toHaveBeenCalledTimes(1);
        s.setTarget(null);
        vi.advanceTimersByTime(60);
        expect(s.socket.emit).toHaveBeenLastCalledWith("inputFocusPresence", {
            canvasId: "canvas",
            target: null
        });
    });

    it("open-then-close inside one window sends nothing", () => {
        vi.useFakeTimers();
        const s = setup();
        s.setTarget(slot(1));
        s.setTarget(null);
        vi.advanceTimersByTime(200);
        expect(s.socket.emit).not.toHaveBeenCalled();
    });

    it("republishes a held focus on admission", () => {
        vi.useFakeTimers();
        const s = setup();
        s.setTarget(slot(4));
        vi.advanceTimersByTime(60);
        s.socket.emit.mockClear();
        s.setAdmissionVersion(1);
        expect(s.socket.emit).toHaveBeenCalledExactlyOnceWith("inputFocusPresence", {
            canvasId: "canvas",
            target: slot(4)
        });
    });

    it("sends a leave on canvas change only if it had published a focus", () => {
        vi.useFakeTimers();
        const s = setup();
        s.setCanvasId("other");
        expect(s.socket.emit).not.toHaveBeenCalled();
        s.setTarget(slot(5));
        vi.advanceTimersByTime(60);
        s.socket.emit.mockClear();
        s.setCanvasId("third");
        expect(s.socket.emit).toHaveBeenCalledWith("inputFocusPresence", {
            canvasId: "other",
            target: null,
            reason: "leave"
        });
    });

    it("never emits in local mode", () => {
        vi.useFakeTimers();
        const s = setup(true);
        s.setTarget(slot(1));
        vi.advanceTimersByTime(200);
        expect(s.socket.emit).not.toHaveBeenCalled();
    });

    it("resolves co-coaches per slot with names and presence colours", () => {
        const s = setup();
        expect(s.hook.slotFocusOf("d-1", 2)).toBeNull();
        s.setRemote([
            { userId: "bob", target: slot(2) },
            { userId: "alice", target: slot(2) },
            { userId: "ghost", target: slot(7) }
        ]);
        expect(s.hook.slotFocusOf("d-1", 2)).toEqual({
            coaches: [
                { userId: "alice", name: "Alice", color: presenceColor("alice") },
                { userId: "bob", name: "Bob", color: presenceColor("bob") }
            ]
        });
        expect(s.hook.slotFocusOf("d-1", 7)?.coaches[0].name).toBe("Someone");
        expect(s.hook.slotFocusOf("d-2", 2)).toBeNull();
    });
    it("clears the focus while the window is blurred and restores it on return", () => {
        vi.useFakeTimers();
        const s = setup();
        s.setTarget(slot(3));
        vi.advanceTimersByTime(60);
        s.socket.emit.mockClear();

        pageFocused = false;
        window.dispatchEvent(new Event("blur"));
        vi.advanceTimersByTime(60);
        expect(s.socket.emit).toHaveBeenCalledExactlyOnceWith("inputFocusPresence", {
            canvasId: "canvas",
            target: null
        });

        pageFocused = true;
        window.dispatchEvent(new Event("focus"));
        vi.advanceTimersByTime(60);
        expect(s.socket.emit).toHaveBeenLastCalledWith("inputFocusPresence", {
            canvasId: "canvas",
            target: slot(3)
        });
    });

    it("clears the focus while the tab is hidden", () => {
        vi.useFakeTimers();
        const s = setup();
        s.setTarget(slot(3));
        vi.advanceTimersByTime(60);
        setVisibility("hidden");
        vi.advanceTimersByTime(60);
        expect(s.socket.emit).toHaveBeenLastCalledWith("inputFocusPresence", {
            canvasId: "canvas",
            target: null
        });
    });

    it("publishes nothing for a picker opened in a background window", () => {
        vi.useFakeTimers();
        pageFocused = false;
        const s = setup();
        s.setTarget(slot(1));
        vi.advanceTimersByTime(200);
        expect(s.socket.emit).not.toHaveBeenCalled();
    });

    it("publishes and resolves pool role pickers", () => {
        vi.useFakeTimers();
        const s = setup();
        s.setTarget(poolRole("mid"));
        vi.advanceTimersByTime(60);
        expect(s.socket.emit).toHaveBeenCalledExactlyOnceWith("inputFocusPresence", {
            canvasId: "canvas",
            target: poolRole("mid")
        });
        s.setRemote([{ userId: "bob", target: poolRole("top") }]);
        expect(s.hook.poolRoleFocusOf("p-1", "top")?.coaches[0].name).toBe("Bob");
        expect(s.hook.poolRoleFocusOf("p-1", "mid")).toBeNull();
        expect(s.hook.slotFocusOf("p-1", 0)).toBeNull();
    });
});
