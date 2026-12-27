// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { Component, JSX, createEffect, onCleanup } from "solid-js";
import { EventEmitter } from "node:events";
import type { Socket } from "socket.io-client";
import type { SocketContextValue } from "./socketUtils";
import { VersusSocketProvider, useVersusSocket } from "./VersusSocketProvider";
import { NavigatorSocketProvider, useNavigatorSocket } from "./NavigatorSocketProvider";

class SocketEmitter extends EventEmitter {
    off(event: string | symbol, listener?: (...args: unknown[]) => void) {
        return listener ? super.off(event, listener) : this.removeAllListeners(event);
    }
}
// socket.io-client's order on an automatic reconnect: the transport drops
// (disconnect), the Manager retries (io reconnect_attempt), the transport
// reopens (io reconnect, socket.connected still false), then the namespace
// CONNECT ack arrives (connected = true, then connect).
class FakeSocket extends SocketEmitter {
    connected = false;
    active = true;
    id: string | undefined = undefined;
    io = new SocketEmitter();
    connect() {
        this.connected = true;
        this.id = "sid";
        this.emit("connect");
    }
    disconnect() {
        this.connected = false;
        this.id = undefined;
        this.emit("disconnect", "transport close");
    }
    dropAndReconnect() {
        this.disconnect();
        this.io.emit("reconnect_attempt", 1);
        this.io.emit("reconnect", 1);
        this.connect();
    }
}

let socket: FakeSocket;
vi.mock("./socketUtils", () => ({
    createAuthenticatedSocket: () => socket,
    createAnonymousSocket: () => socket
}));
vi.mock("../userProvider", () => ({ useUser: () => () => [() => ({ id: "user" })] }));
vi.mock("../ConnectionBanner", () => ({ default: () => null }));

const EVENT = "workflowEvent";

// The listener effect of VersusWorkflow / NavigatorWorkflow, reduced: it
// re-runs when the socket or the status changes, registers only on a socket
// that is really connected, and its cleanup removes the listeners.
function setup(
    Provider: Component<{ children: JSX.Element }>,
    useSocket: () => SocketContextValue
) {
    let ctx: SocketContextValue | undefined;
    let resyncs = 0;
    function Workflow() {
        const context = useSocket();
        ctx = context;
        let withListeners: Socket | undefined;
        createEffect(() => {
            const sock = context.socket();
            const status = context.connectionStatus();
            if (!sock || !sock.connected || !sock.id) return;
            if (withListeners === sock) return;
            if (status !== "connected") return;
            sock.on(EVENT, () => undefined);
            withListeners = sock;
            onCleanup(() => {
                if (withListeners === sock) withListeners = undefined;
                sock.off(EVENT);
            });
        });
        createEffect(() => {
            if (!context.justReconnected()) return;
            resyncs++;
            context.clearReconnected();
        });
        return null;
    }
    render(() => (
        <Provider>
            <Workflow />
        </Provider>
    ));
    if (!ctx) throw new Error("Provider did not mount");
    return { ctx, resyncs: () => resyncs };
}

beforeEach(() => {
    socket = new FakeSocket();
});
afterEach(() => cleanup());

describe.each([
    ["Versus", VersusSocketProvider, useVersusSocket],
    ["Navigator", NavigatorSocketProvider, useNavigatorSocket]
] as const)("%s socket provider on reconnect", (_name, Provider, useSocket) => {
    it("re-attaches the workflow's listeners after an automatic reconnect", () => {
        setup(Provider, useSocket);
        socket.connect();
        expect(socket.listenerCount(EVENT)).toBe(1);
        socket.disconnect();
        expect(socket.listenerCount(EVENT)).toBe(0);
        socket.io.emit("reconnect_attempt", 1);
        socket.io.emit("reconnect", 1);
        socket.connect();
        expect(socket.listenerCount(EVENT)).toBe(1);
    });

    it("reports connected only once the namespace has connected", () => {
        const { ctx } = setup(Provider, useSocket);
        socket.connect();
        socket.disconnect();
        socket.io.emit("reconnect_attempt", 1);
        expect(ctx.connectionStatus()).toBe("connecting");
        socket.io.emit("reconnect", 1);
        expect(ctx.connectionStatus()).toBe("connecting");
        socket.connect();
        expect(ctx.connectionStatus()).toBe("connected");
        expect(ctx.connectionInfo().reconnectAttempts).toBe(0);
    });

    it("asks for exactly one resync per reconnect, none on the first connect", () => {
        const app = setup(Provider, useSocket);
        socket.connect();
        expect(app.resyncs()).toBe(0);
        socket.dropAndReconnect();
        expect(app.resyncs()).toBe(1);
        socket.dropAndReconnect();
        expect(app.resyncs()).toBe(2);
    });

    it("leaves connecting when the namespace refuses the connection", () => {
        const { ctx } = setup(Provider, useSocket);
        socket.io.emit("reconnect_attempt", 1);
        // Transport failures keep the Manager retrying: stay connecting.
        socket.emit("connect_error", new Error("xhr poll error"));
        expect(ctx.connectionStatus()).toBe("connecting");
        // A namespace rejection is not retried by the Manager.
        socket.active = false;
        socket.emit("connect_error", new Error("Authentication failed"));
        expect(ctx.connectionStatus()).toBe("error");
    });
});
