// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import type { Socket } from "socket.io-client";
import { useSelectionPresence } from "./useSelectionPresence";
import type { SelectionItem } from "../utils/canvasSelection";
import type { RemoteSelection } from "../utils/remoteSelections";
import { presenceColor } from "../utils/presence";

const disposers: (() => void)[] = [];
afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    vi.useRealTimers();
});
const setup = (local = false) =>
    createRoot((dispose) => {
        disposers.push(dispose);
        const [canvasId, setCanvasId] = createSignal("canvas");
        const [connected, setConnected] = createSignal(true);
        const [admissionVersion, setAdmissionVersion] = createSignal(0);
        const [items, setItems] = createSignal<SelectionItem[]>([]);
        const [remote, setRemote] = createSignal<RemoteSelection[]>([]);
        const socket = { connected: true, emit: vi.fn() };
        const overlay = useSelectionPresence({
            canvasId,
            socket: () => socket as unknown as Socket,
            connected,
            admissionVersion,
            isLocalMode: () => local,
            items,
            remoteSelections: remote,
            users: () => [{ userId: "other", displayName: "Alice", picture: null }],
            worldRectOf: (item) =>
                item.id === "missing" ? null : { x: 10, y: 20, width: 30, height: 40 }
        });
        return {
            dispose,
            setCanvasId,
            setConnected,
            setAdmissionVersion,
            setItems,
            setRemote,
            socket,
            overlay
        };
    });

describe("selection presence wiring", () => {
    it("coalesces changes, sends the latest resting selection and ignores equivalent membership", () => {
        vi.useFakeTimers();
        const s = setup();
        const a: SelectionItem = { kind: "annotation", id: "a" };
        const p: SelectionItem = { kind: "pool", id: "p" };
        s.socket.emit.mockClear();
        s.setItems([a]);
        s.setItems([p]);
        expect(s.socket.emit).not.toHaveBeenCalled();
        vi.advanceTimersByTime(100);
        expect(s.socket.emit).toHaveBeenCalledExactlyOnceWith("selectionPresence", {
            canvasId: "canvas",
            items: [p]
        });
        s.setItems([{ ...p }]);
        vi.advanceTimersByTime(100);
        expect(s.socket.emit).toHaveBeenCalledTimes(1);
        s.setItems([p, a]);
        vi.advanceTimersByTime(100);
        s.socket.emit.mockClear();
        s.setItems([a, p]);
        vi.advanceTimersByTime(100);
        expect(s.socket.emit).not.toHaveBeenCalled();
        s.setItems([]);
        expect(s.socket.emit).not.toHaveBeenCalled();
        vi.advanceTimersByTime(100);
        expect(s.socket.emit).toHaveBeenLastCalledWith("selectionPresence", {
            canvasId: "canvas",
            items: []
        });
    });

    it("clears the previous canvas, cancels pending sends on leave and republishes on reconnect", () => {
        vi.useFakeTimers();
        const s = setup();
        s.setItems([{ kind: "draft", id: "a" }]);
        s.setCanvasId("next");
        expect(s.socket.emit).toHaveBeenCalledWith("selectionPresence", {
            canvasId: "canvas",
            items: [],
            reason: "leave"
        });
        s.setConnected(false);
        s.setConnected(true);
        vi.advanceTimersByTime(100);
        expect(s.socket.emit).toHaveBeenLastCalledWith("selectionPresence", {
            canvasId: "next",
            items: [{ kind: "draft", id: "a" }]
        });
        s.setItems([{ kind: "group", id: "pending" }]);
        s.dispose();
        expect(s.socket.emit).toHaveBeenLastCalledWith("selectionPresence", {
            canvasId: "next",
            items: [],
            reason: "leave"
        });
        s.socket.emit.mockClear();
        vi.advanceTimersByTime(1000);
        expect(s.socket.emit).not.toHaveBeenCalled();
    });

    it("resends the latest non-empty selection on delayed admission and reconnect admission", () => {
        vi.useFakeTimers();
        const s = setup();
        const first: SelectionItem = { kind: "draft", id: "a" };
        const latest: SelectionItem = { kind: "pool", id: "p" };
        s.setItems([first]);
        vi.advanceTimersByTime(100);
        s.socket.emit.mockClear();
        // The first send occurred before joinCanvas's async access check finished.
        vi.advanceTimersByTime(500);
        s.setAdmissionVersion(1);
        expect(s.socket.emit).toHaveBeenCalledExactlyOnceWith("selectionPresence", {
            canvasId: "canvas",
            items: [first]
        });
        // Membership changes still use the throttle after admission.
        s.setItems([latest]);
        expect(s.socket.emit).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(100);
        s.setConnected(false);
        s.setConnected(true);
        vi.advanceTimersByTime(100);
        s.socket.emit.mockClear();
        s.setAdmissionVersion(2);
        expect(s.socket.emit).toHaveBeenCalledExactlyOnceWith("selectionPresence", {
            canvasId: "canvas",
            items: [latest]
        });
        s.setItems([]);
        vi.advanceTimersByTime(100);
        s.socket.emit.mockClear();
        s.setAdmissionVersion(3);
        expect(s.socket.emit).not.toHaveBeenCalled();
        s.dispose();
        s.socket.emit.mockClear();
        s.setAdmissionVersion(4);
        expect(s.socket.emit).not.toHaveBeenCalled();
    });

    it("publishes the latest pending selection immediately on admission without a duplicate timer send", () => {
        vi.useFakeTimers();
        const s = setup();
        s.setItems([{ kind: "group", id: "latest" }]);
        s.setAdmissionVersion(1);
        expect(s.socket.emit).toHaveBeenCalledExactlyOnceWith("selectionPresence", {
            canvasId: "canvas",
            items: [{ kind: "group", id: "latest" }]
        });
        vi.advanceTimersByTime(100);
        expect(s.socket.emit).toHaveBeenCalledTimes(1);
    });

    it("never emits locally and resolves remote rectangles, names and colours", () => {
        const s = setup(true);
        s.setItems([{ kind: "pool", id: "p" }]);
        expect(s.socket.emit).not.toHaveBeenCalled();
        s.setRemote([
            {
                userId: "other",
                items: [
                    { kind: "pool", id: "p" },
                    { kind: "draft", id: "missing" }
                ]
            },
            { userId: "unknown", items: [{ kind: "annotation", id: "n" }] }
        ]);
        expect(s.overlay()).toEqual([
            {
                userId: "other",
                name: "Alice",
                color: presenceColor("other"),
                rects: [{ x: 10, y: 20, width: 30, height: 40 }]
            },
            {
                userId: "unknown",
                name: "Someone",
                color: presenceColor("unknown"),
                rects: [{ x: 10, y: 20, width: 30, height: 40 }]
            }
        ]);
    });
});
