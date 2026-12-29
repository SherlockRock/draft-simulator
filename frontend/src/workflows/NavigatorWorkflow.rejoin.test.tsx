// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { EventEmitter } from "node:events";
import { createSignal } from "solid-js";
import type { Location, Params } from "@solidjs/router";
import type {
    NavigatorSessionData,
    NavigatorWorkflowContextValue
} from "../contexts/NavigatorContext";
import { useNavigatorContext } from "../contexts/NavigatorContext";
import NavigatorWorkflow from "./NavigatorWorkflow";
import NavigatorSessionView from "../pages/NavigatorSessionView";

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
vi.mock("@solidjs/meta", () => ({ Title: () => null, Meta: () => null }));
vi.mock("../components/navigator/NavigatorSetup", () => ({ default: () => null }));
vi.mock("../components/navigator/NavigatorDrafting", () => ({ default: () => null }));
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
                const i = sock.joins().length - 1;
                setTimeout(() =>
                    sock.fire(
                        "navigatorError",
                        joinErrorFor(sock, i, "Not authorized", "not_authorized")
                    )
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
        expect(sock.joins().map((j) => (j.data as JoinSent).sessionId)).toEqual(["s1"]);
        sock.fire("navigatorJoinResponse", joined("s1"));

        sock.drop();
        setSessionId("s2");
        sock.sent.length = 0;
        sock.connect();
        await ticks();

        expect(sock.joins().map((j) => (j.data as JoinSent).sessionId)).toEqual(["s2"]);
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

        expect(sock.joins().map((j) => (j.data as JoinSent).sessionId)).toEqual(["s1"]);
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

        expect(second.joins().map((j) => (j.data as JoinSent).sessionId)).toEqual(["s1"]);
        // Alice's session data does not stay on screen for Bob meanwhile.
        expect(ctx.navigatorContext().session).toBeNull();
    });
});

// Round 2 (Codex review of PR #38). Each test names the finding it covers.
type JoinSent = { sessionId: string; joinId?: string };
const joinData = (sock: FakeSocket, i: number) => sock.joins()[i].data as JoinSent;
// The server's answer to join `i`, echoing the request's ids as the backend does.
const joinedFor = (sock: FakeSocket, i: number, id = joinData(sock, i).sessionId) => ({
    ...joined(id),
    sessionId: joinData(sock, i).sessionId,
    joinId: joinData(sock, i).joinId
});
const joinErrorFor = (sock: FakeSocket, i: number, error: string, code: string) => ({
    error,
    code,
    event: "navigatorJoin",
    sessionId: joinData(sock, i).sessionId,
    joinId: joinData(sock, i).joinId
});

const rootNode = {
    championIds: [],
    actionType: "ban" as const,
    phase: "ban1" as const,
    scores: {
        composite: 0,
        compStrength: 0,
        informationValue: 0,
        flexRetention: 0,
        revealCost: 0
    },
    assignmentDistribution: [],
    side: null,
    slots: [],
    userInjected: false,
    children: []
};
const banEvent = (draftId: string) => ({
    id: "e1",
    navigator_draft_id: draftId,
    event_type: "ban" as const,
    slot: 0,
    side: "blue" as const,
    champion_id: "Ahri",
    user_injected: false,
    createdAt: "2026-09-23T00:00:01.000Z"
});
const aliceScenario = {
    name: "AliceLine",
    scores: { composite: 1, compStrength: 1, informationValue: 1 },
    description: "",
    bluePicks: [],
    redPicks: [],
    blueBans: ["Ahri"],
    redBans: [],
    blueLikelyAssignments: [],
    redLikelyAssignments: [],
    treePath: [],
    perspective: "robust" as const,
    indicators: []
};

// Alice's session, one ban in, with a persisted analysis (the join caches it).
const aliceJoinWithAnalysis = (sock: FakeSocket) => ({
    ...joinedFor(sock, 0),
    draft: {
        id: "d-a",
        session_id: "s1",
        game_number: 1,
        status: "active",
        our_side_override: null,
        draft_id: null
    },
    events: [banEvent("d-a")],
    snapshot: {
        source: "persisted",
        id: "snap-a",
        navigator_draft_id: "d-a",
        after_event_id: "e1",
        tree: rootNode,
        scenarios: [aliceScenario],
        meta: null,
        createdAt: null
    }
});

describe("NavigatorWorkflow join bookkeeping, round 2", () => {
    test("finding 1: the previous user's session is cleared as soon as the socket goes, before the new one connects", async () => {
        const ctx = mount();
        const first = sockets[0];
        first.connect();
        first.fire("navigatorJoinResponse", joinedFor(first, 0));
        expect(ctx.navigatorContext().session?.id).toBe("s1");

        setUser(undefined);
        expect(ctx.navigatorContext().session).toBeNull();
        setUser({ id: "bob" });
        expect(sockets[1].connected).toBe(false);
        expect(ctx.navigatorContext().session).toBeNull();
    });

    test("finding 2: the selected scenario and the viewed game do not survive a user switch", async () => {
        const ctx = mount();
        const first = sockets[0];
        first.connect();
        first.fire("navigatorJoinResponse", aliceJoinWithAnalysis(first));
        await ticks();
        expect(ctx.navigatorContext().snapshot?.scenarios[0]?.name).toBe("AliceLine");
        expect(ctx.selectedScenarioIndex()).toBe(0);
        ctx.viewGame(1);

        setUser(undefined);
        setUser({ id: "bob" });
        const second = sockets[1];
        second.connect();
        await ticks();
        expect(ctx.selectedScenarioIndex()).toBeNull();
        expect(ctx.viewingGameNumber()).toBeNull();
    });

    test("finding 2: Alice's cached analysis does not appear in Bob's session after the same first ban", async () => {
        const ctx = mount();
        const first = sockets[0];
        first.connect();
        first.fire("navigatorJoinResponse", aliceJoinWithAnalysis(first));
        await ticks();
        expect(ctx.navigatorContext().snapshot?.scenarios[0]?.name).toBe("AliceLine");

        setUser(undefined);
        setUser({ id: "bob" });
        const second = sockets[1];
        second.connect();
        await ticks();
        // Bob's own session, empty, makes the same first ban.
        second.fire("navigatorJoinResponse", joinedFor(second, 0));
        ctx.emitBan("d-b", "Ahri", 0);
        expect(ctx.navigatorContext().snapshot).toBeNull();
    });

    test("finding 2: a session switch clears the cached analysis of the session left", async () => {
        const ctx = mount();
        const sock = sockets[0];
        sock.connect();
        sock.fire("navigatorJoinResponse", aliceJoinWithAnalysis(sock));
        await ticks();
        expect(ctx.navigatorContext().snapshot?.scenarios[0]?.name).toBe("AliceLine");

        setSessionId("s2");
        await ticks();
        expect(ctx.selectedScenarioIndex()).toBeNull();
        // s2, empty, makes the same first ban as s1.
        sock.fire("navigatorJoinResponse", joinedFor(sock, 1));
        expect(ctx.navigatorContext().session?.id).toBe("s2");
        ctx.emitBan("d-s2", "Ahri", 0);
        expect(ctx.navigatorContext().snapshot).toBeNull();
    });

    test("finding 3: a late join response for an earlier session is dropped and causes no duplicate join", async () => {
        const ctx = mount();
        const sock = sockets[0];
        sock.connect();
        setSessionId("s2");
        await ticks();
        expect(sock.joins().map((j) => (j.data as JoinSent).sessionId)).toEqual([
            "s1",
            "s2"
        ]);

        // s1's answer arrives after the route moved to s2.
        sock.fire("navigatorJoinResponse", joinedFor(sock, 0));
        await ticks();
        expect(ctx.navigatorContext().session).toBeNull();
        expect(sock.joins()).toHaveLength(2);

        // A late refusal of s1 is not taken as s2's answer either.
        sock.fire(
            "navigatorError",
            joinErrorFor(sock, 0, "Not authorized", "not_authorized")
        );
        await ticks();
        expect(ctx.navigatorContext().error).toBeNull();

        sock.fire("navigatorJoinResponse", joinedFor(sock, 1));
        await ticks();
        expect(ctx.navigatorContext().session?.id).toBe("s2");
        expect(sock.joins()).toHaveLength(2);
    });

    test("finding 4: a transient join failure is retryable on request; a terminal refusal is not", async () => {
        const ctx = mount();
        const sock = sockets[0];
        sock.connect();
        sock.fire(
            "navigatorError",
            joinErrorFor(sock, 0, "Failed to join navigator session", "transient")
        );
        await ticks();
        expect(ctx.navigatorContext().connected).toBe(false);
        expect(ctx.joinError()).toEqual({
            reason: "Failed to join navigator session",
            retryable: true
        });
        expect(sock.joins()).toHaveLength(1);

        ctx.retryJoin();
        await ticks();
        expect(sock.joins()).toHaveLength(2);
        sock.fire(
            "navigatorError",
            joinErrorFor(sock, 1, "Not authorized", "not_authorized")
        );
        await ticks();
        expect(ctx.joinError()).toEqual({ reason: "Not authorized", retryable: false });
        ctx.retryJoin();
        await ticks();
        expect(sock.joins()).toHaveLength(2);
    });

    test("finding 4: a failed rejoin after a reconnect marks the session disconnected", async () => {
        const ctx = mount();
        const sock = sockets[0];
        sock.connect();
        sock.fire("navigatorJoinResponse", joinedFor(sock, 0));
        expect(ctx.navigatorContext().connected).toBe(true);

        sock.drop();
        sock.connect();
        await ticks();
        expect(sock.joins()).toHaveLength(2);
        sock.fire(
            "navigatorError",
            joinErrorFor(sock, 1, "Failed to join navigator session", "transient")
        );
        await ticks();
        expect(ctx.navigatorContext().connected).toBe(false);
        expect(ctx.joinError()?.retryable).toBe(true);
    });

    test("finding 5: a route id that differs only in case from the server's joins once", async () => {
        const upper = "8F14E45F-CEEA-467A-9575-0A3F1F4D1C2B";
        const lower = upper.toLowerCase();
        setSessionId(upper);
        const ctx = mount();
        const sock = sockets[0];
        // The server answers every join asynchronously with its canonical id.
        sock.onSend = (event) => {
            if (event !== "navigatorJoin") return;
            const i = sock.joins().length - 1;
            setTimeout(() =>
                sock.fire("navigatorJoinResponse", joinedFor(sock, i, lower))
            );
        };
        sock.connect();
        await ticks(30);

        expect(sock.joins()).toHaveLength(1);
        expect(joinData(sock, 0).sessionId).toBe(lower);
        expect(ctx.navigatorContext().session?.id).toBe(lower);

        // Updates for the session are not dropped as another session's.
        sock.fire("navigatorDraftUpdate", {
            session: { ...sessionData(lower), name: "Renamed" }
        });
        expect(ctx.navigatorContext().session?.name).toBe("Renamed");
    });
});

describe("NavigatorWorkflow join bookkeeping, round 3 (incomplete join errors)", () => {
    // Codex re-check of #38: a tagged join error missing its joinId or code
    // must not be taken as the pending join's refusal.
    test.each([
        ["joinId", (e: Record<string, unknown>) => ({ ...e, joinId: undefined })],
        ["code", (e: Record<string, unknown>) => ({ ...e, code: undefined })]
    ])("a join error without %s does not fail the pending join", async (_field, strip) => {
        const ctx = mount();
        const sock = sockets[0];
        sock.connect();
        await ticks();
        sock.fire(
            "navigatorError",
            strip(joinErrorFor(sock, 0, "Not authorized", "not_authorized"))
        );
        await ticks();
        expect(ctx.joinError()).toBeNull();

        // The owner's real answer still lands.
        sock.fire("navigatorJoinResponse", joinedFor(sock, 0));
        await ticks();
        expect(ctx.navigatorContext().session?.id).toBe("s1");
    });

    test("during A -> B -> A, a late error from the first A without joinId keeps the second A's join", async () => {
        const ctx = mount();
        const sock = sockets[0];
        sock.connect();
        await ticks();
        setSessionId("s2");
        await ticks();
        setSessionId("s1");
        await ticks();
        const joins = sock.joins();
        const lastIndex = joins.length - 1;
        expect((joins[lastIndex].data as JoinSent).sessionId).toBe("s1");

        // The first A's refusal, from a server that left out the joinId.
        sock.fire("navigatorError", {
            ...joinErrorFor(sock, 0, "Not authorized", "not_authorized"),
            joinId: undefined
        });
        await ticks();
        expect(ctx.joinError()).toBeNull();

        sock.fire("navigatorJoinResponse", joinedFor(sock, lastIndex));
        await ticks();
        expect(ctx.navigatorContext().session?.id).toBe("s1");
    });
});

describe("NavigatorSessionView over the real workflow", () => {
    test("the view adds no join of its own, and a transient failure offers Retry", async () => {
        render(() => (
            <NavigatorWorkflow params={params} location={location} data={undefined}>
                <NavigatorSessionView />
            </NavigatorWorkflow>
        ));
        const sock = sockets[0];
        sock.connect();
        await ticks();
        expect(sock.joins()).toHaveLength(1);

        sock.fire(
            "navigatorError",
            joinErrorFor(sock, 0, "Failed to join navigator session", "transient")
        );
        await ticks();
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        await ticks();
        expect(sock.joins()).toHaveLength(2);

        sock.fire(
            "navigatorError",
            joinErrorFor(sock, 1, "Not authorized", "not_authorized")
        );
        await ticks();
        expect(
            screen.getByText(/Could not open this session: Not authorized/)
        ).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    });
});
