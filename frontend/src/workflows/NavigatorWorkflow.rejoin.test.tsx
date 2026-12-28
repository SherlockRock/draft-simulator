// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { EventEmitter } from "node:events";
import { createSignal } from "solid-js";
import type { Location, Params } from "@solidjs/router";
import type {
    NavigatorSessionData,
    NavigatorWorkflowContextValue
} from "../contexts/NavigatorContext";
import { useNavigatorContext } from "../contexts/NavigatorContext";
import NavigatorWorkflow from "./NavigatorWorkflow";

// Join bookkeeping over the REAL NavigatorSocketProvider and workflow: only
// the socket factory, the user, the router and toasts are faked. Small-fixes
// items 8 and 14 (2026-12).

class SocketEmitter extends EventEmitter {
    off(event: string | symbol, listener?: (...args: unknown[]) => void) {
        return listener ? super.off(event, listener) : this.removeAllListeners(event);
    }
}
// `emit` is the client sending to the server (recorded); `fire` is the server
// (or socket.io itself) delivering an event to the client's listeners.
class FakeSocket extends SocketEmitter {
    connected = false;
    active = true;
    id: string | undefined = undefined;
    io = new SocketEmitter();
    sent: { event: string; data: unknown }[] = [];
    onSend: ((event: string, data: unknown) => void) | undefined;
    emit(event: string | symbol, ...args: unknown[]): boolean {
        this.sent.push({ event: String(event), data: args[0] });
        this.onSend?.(String(event), args[0]);
        return true;
    }
    fire(event: string, ...args: unknown[]) {
        return super.emit(event, ...args);
    }
    connect() {
        this.connected = true;
        this.id = "sid";
        this.fire("connect");
    }
    disconnect() {
        if (!this.connected) return;
        this.connected = false;
        this.id = undefined;
        this.fire("disconnect", "transport close");
    }
    drop() {
        this.disconnect();
        this.io.emit("reconnect_attempt", 1);
    }
    joins() {
        return this.sent.filter((s) => s.event === "navigatorJoin");
    }
}

const sockets: FakeSocket[] = [];
const [user, setUser] = createSignal<{ id: string } | undefined>({ id: "alice" });
const [sessionId, setSessionId] = createSignal("s1");

vi.mock("../providers/socketUtils", () => ({
    createAuthenticatedSocket: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
    }
}));
vi.mock("../userProvider", () => ({ useUser: () => () => [user] }));
vi.mock("../ConnectionBanner", () => ({ default: () => null }));
vi.mock("@solidjs/router", () => ({
    useParams: () => ({
        get sessionId() {
            return sessionId();
        }
    }),
    useLocation: () => ({
        get pathname() {
            return `/navigator/${sessionId()}`;
        }
    })
}));
vi.mock("solid-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));

const emptyPool = {
    display: { top: [], jungle: [], mid: [], adc: [], support: [] },
    search: []
};
const sessionData = (id: string): NavigatorSessionData => ({
    id,
    name: "Tour",
    user_id: "alice",
    our_side: "red",
    blue_pool: emptyPool,
    red_pool: emptyPool,
    opponent_pool: null,
    draft_mode: "standard",
    series_length: 1,
    side_swap_mode: "auto",
    status: "active",
    config_version: 1,
    createdAt: "2026-09-23T00:00:00.000Z",
    updatedAt: "2026-09-23T00:00:00.000Z"
});
const joined = (id: string) => ({
    success: true,
    session: sessionData(id),
    draft: null,
    events: [],
    snapshot: null
});

const location = { pathname: "/navigator/s1" } as Location;
const params: Params = { sessionId: "s1" };

const ticks = async (n = 10) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

function mount() {
    let captured: NavigatorWorkflowContextValue | undefined;
    const Child = () => {
        captured = useNavigatorContext();
        return null;
    };
    render(() => (
        <NavigatorWorkflow params={params} location={location} data={undefined}>
            <Child />
        </NavigatorWorkflow>
    ));
    if (!captured) throw new Error("workflow context was not provided");
    return captured;
}

beforeEach(() => {
    sockets.length = 0;
    setUser({ id: "alice" });
    setSessionId("s1");
});
afterEach(cleanup);

describe("NavigatorWorkflow join bookkeeping", () => {
    test("a 'Not authorized' error is not auto-retried; a reconnect retries once", async () => {
        const ctx = mount();
        const sock = sockets[0];
        // The server refuses every join asynchronously, as the real one does.
        sock.onSend = (event) => {
            if (event === "navigatorJoin") {
                setTimeout(() =>
                    sock.fire("navigatorError", { error: "Not authorized" })
                );
            }
        };
        sock.connect();
        await ticks(20);

        expect(sock.joins()).toHaveLength(1);
        expect(ctx.navigatorContext().error).toBe("Not authorized");

        sock.drop();
        sock.connect();
        await ticks(20);
        expect(sock.joins()).toHaveLength(2);
    });

    test("a session change while disconnected sends exactly one join, for the new session, on reconnect", async () => {
        mount();
        const sock = sockets[0];
        sock.connect();
        expect(sock.joins().map((j) => j.data)).toEqual([{ sessionId: "s1" }]);
        sock.fire("navigatorJoinResponse", joined("s1"));

        sock.drop();
        setSessionId("s2");
        sock.sent.length = 0;
        sock.connect();
        await ticks();

        expect(sock.joins().map((j) => j.data)).toEqual([{ sessionId: "s2" }]);
    });

    test("an in-flight join lost to a disconnect is sent again on reconnect", async () => {
        mount();
        const sock = sockets[0];
        sock.connect();
        expect(sock.joins()).toHaveLength(1);

        sock.drop(); // no response ever came
        sock.sent.length = 0;
        sock.connect();
        await ticks();

        expect(sock.joins().map((j) => j.data)).toEqual([{ sessionId: "s1" }]);
    });

    test("after a user switch the workflow joins the current session on the new socket", async () => {
        const ctx = mount();
        const first = sockets[0];
        first.connect();
        first.fire("navigatorJoinResponse", joined("s1"));
        expect(ctx.navigatorContext().session?.id).toBe("s1");

        setUser(undefined);
        setUser({ id: "bob" });
        expect(sockets).toHaveLength(2);
        const second = sockets[1];
        second.connect();
        await ticks();

        expect(second.joins().map((j) => j.data)).toEqual([{ sessionId: "s1" }]);
        // Alice's session data does not stay on screen for Bob meanwhile.
        expect(ctx.navigatorContext().session).toBeNull();
    });
});
