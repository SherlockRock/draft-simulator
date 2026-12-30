// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { EventEmitter } from "node:events";
import type { Location, Params } from "@solidjs/router";
import type { JSX } from "solid-js";
import type {
    NavigatorDraftData,
    NavigatorEventData,
    NavigatorSessionData,
    NavigatorWorkflowContextValue
} from "../contexts/NavigatorContext";
import { useNavigatorContext } from "../contexts/NavigatorContext";
import { TURN_SEQUENCE } from "../utils/turnSequence";
import NavigatorWorkflow from "./NavigatorWorkflow";

// The workflow's handlers are the only consumer of the pure progress rules
// (navigatorProgress.ts); this file proves the CALL SITE — a real
// `navigatorDraftUpdate` / `navigatorEngineHeartbeat` sequence over a fake
// socket, asserted through the context the drafting view reads.

class SocketEmitter extends EventEmitter {
    off(event: string | symbol, listener?: (...args: unknown[]) => void) {
        return listener ? super.off(event, listener) : this.removeAllListeners(event);
    }
}
class FakeSocket extends SocketEmitter {
    connected = true;
}
let socket: FakeSocket;

vi.mock("../providers/NavigatorSocketProvider", () => ({
    NavigatorSocketProvider: (props: { children?: JSX.Element }) => <>{props.children}</>,
    useNavigatorSocket: () => ({
        socket: () => socket,
        connectionStatus: () => "connected",
        justReconnected: () => false,
        clearReconnected: vi.fn()
    })
}));
vi.mock("@solidjs/router", () => ({
    useParams: () => ({ sessionId: "s1" }),
    useLocation: () => ({ pathname: "/navigator/s1" })
}));
vi.mock("solid-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));

afterEach(cleanup);

const emptyPool = {
    display: { top: [], jungle: [], mid: [], adc: [], support: [] },
    search: []
};
const session: NavigatorSessionData = {
    id: "s1",
    name: "Tour",
    user_id: "u",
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
};
const draft: NavigatorDraftData = {
    id: "draft-1",
    session_id: "s1",
    game_number: 1,
    status: "active",
    our_side_override: null,
    draft_id: null
};
function events(order: string[], draftId = "draft-1"): NavigatorEventData[] {
    return order.map((champion_id, slot) => ({
        id: `${draftId}-e${slot}`,
        navigator_draft_id: draftId,
        event_type: TURN_SEQUENCE[slot].type,
        slot,
        side: TURN_SEQUENCE[slot].side,
        champion_id,
        user_injected: false,
        createdAt: new Date(1700000000000 + slot).toISOString()
    }));
}
const joined = (evs: NavigatorEventData[]) => ({
    success: true,
    session,
    draft,
    events: evs,
    snapshot: null
});
const heartbeat = (afterEventId: string | null, draftId = "draft-1") => ({
    draftId,
    afterEventId,
    depthPainted: 0,
    depthInProgress: 1,
    nodes: 120,
    elapsedMs: 400
});

const location: Location = {
    pathname: "/navigator/s1",
    search: "",
    hash: "",
    query: {},
    state: null,
    key: ""
};
const params: Params = { sessionId: "s1" };

function mount() {
    socket = new FakeSocket();
    let captured: NavigatorWorkflowContextValue | undefined;
    const Child = () => {
        captured = useNavigatorContext();
        return <div>child</div>;
    };
    render(() => (
        <NavigatorWorkflow params={params} location={location} data={undefined}>
            <Child />
        </NavigatorWorkflow>
    ));
    if (!captured) throw new Error("workflow context was not provided");
    return { ctx: captured, socket };
}

describe("NavigatorWorkflow — failed compute (target note D10 item 2)", () => {
    test("an explicit `snapshot: null` on the same state ends computing, drops the heartbeat and reads failed", () => {
        const { ctx, socket } = mount();
        const evs = events(["Aatrox"]);
        socket.emit("navigatorJoinResponse", joined(evs));
        expect(ctx.isComputing()).toBe(true); // no snapshot yet for one event
        socket.emit("navigatorEngineHeartbeat", heartbeat(evs[0].id));
        expect(ctx.engineHeartbeat()).not.toBeNull();

        socket.emit("navigatorDraftUpdate", { draft, events: evs, snapshot: null });

        expect(ctx.computeFailed()).toBe(true);
        expect(ctx.isComputing()).toBe(false);
        expect(ctx.engineHeartbeat()).toBeNull();
    });

    test("a heartbeat for the same state (a new compute) clears the failure", () => {
        const { ctx, socket } = mount();
        const evs = events(["Aatrox"]);
        socket.emit("navigatorJoinResponse", joined(evs));
        socket.emit("navigatorDraftUpdate", { draft, events: evs, snapshot: null });
        expect(ctx.computeFailed()).toBe(true);

        socket.emit("navigatorEngineHeartbeat", heartbeat(evs[0].id));

        expect(ctx.computeFailed()).toBe(false);
        expect(ctx.isComputing()).toBe(true);
    });

    test("an interim update with a new event (snapshot omitted) clears the failure and computes again", () => {
        const { ctx, socket } = mount();
        const one = events(["Aatrox"]);
        socket.emit("navigatorJoinResponse", joined(one));
        socket.emit("navigatorDraftUpdate", { draft, events: one, snapshot: null });
        expect(ctx.computeFailed()).toBe(true);

        socket.emit("navigatorDraftUpdate", {
            draft,
            events: events(["Aatrox", "Ahri"])
        });

        expect(ctx.computeFailed()).toBe(false);
        expect(ctx.isComputing()).toBe(true);
    });

    test("the next-game update (`snapshot: null` with a draft change) is not a failure", () => {
        const { ctx, socket } = mount();
        const one = events(["Aatrox"]);
        socket.emit("navigatorJoinResponse", joined(one));

        socket.emit("navigatorDraftUpdate", {
            session,
            draft: { ...draft, id: "draft-2", game_number: 2 },
            events: [],
            snapshot: null
        });

        expect(ctx.computeFailed()).toBe(false);
        expect(ctx.isComputing()).toBe(false); // zero events
    });
});

describe("NavigatorWorkflow — completed draft (small-fixes item 19a)", () => {
    // The backend no longer computes once all 20 turns are filled, so the final
    // update carries no snapshot. The client must not keep "computing" forever.
    test("the final update of a completed draft ends computing without a failure", () => {
        const { ctx, socket } = mount();
        const names = TURN_SEQUENCE.map((_, i) => `C${i}`);
        socket.emit("navigatorJoinResponse", joined(events(names.slice(0, 19))));
        expect(ctx.isComputing()).toBe(true);

        socket.emit("navigatorDraftUpdate", {
            draft: { ...draft, status: "completed" },
            events: events(names)
        });

        expect(ctx.isComputing()).toBe(false);
        expect(ctx.computeFailed()).toBe(false);
    });
});

describe("NavigatorWorkflow — authoritative rejection resync (PR #41 review round 1)", () => {
    const draft2: NavigatorDraftData = { ...draft, id: "draft-2", game_number: 2 };
    const ids = (evs: NavigatorEventData[]) => evs.map((e) => e.id);

    test("a resync after missed undos replaces a longer local history", () => {
        const { ctx, socket } = mount();
        socket.emit("navigatorJoinResponse", joined(events(["Aatrox", "Ahri", "Zed"])));
        expect(ctx.navigatorContext().events).toHaveLength(3);

        // Another tab undid twice; this tab missed both broadcasts, submitted
        // slot 3 and was rejected with the server's one-event history.
        const server = events(["Aatrox"]);
        socket.emit("navigatorDraftUpdate", { draft, events: server, resync: true });

        expect(ids(ctx.navigatorContext().events)).toEqual(ids(server));
    });

    test("a resync may replace the history with a different same-length one", () => {
        const { ctx, socket } = mount();
        socket.emit("navigatorJoinResponse", joined(events(["Aatrox", "Ahri"])));

        const server = events(["Aatrox", "Ahri"]).map((e, i) =>
            i === 1 ? { ...e, id: "server-e1", champion_id: "Lux" } : e
        );
        socket.emit("navigatorDraftUpdate", { draft, events: server, resync: true });

        expect(ids(ctx.navigatorContext().events)).toEqual(["draft-1-e0", "server-e1"]);
    });

    test("a shorter history without the resync flag is still ignored (stale broadcast)", () => {
        const { ctx, socket } = mount();
        socket.emit("navigatorJoinResponse", joined(events(["Aatrox", "Ahri", "Zed"])));

        socket.emit("navigatorDraftUpdate", { draft, events: events(["Aatrox"]) });

        expect(ctx.navigatorContext().events).toHaveLength(3);
    });

    test("a delayed resync for an earlier game never switches the client back", () => {
        const { ctx, socket } = mount();
        socket.emit("navigatorJoinResponse", joined(events(["Aatrox", "Ahri"])));
        socket.emit("navigatorDraftUpdate", {
            session,
            draft: draft2,
            events: [],
            snapshot: null
        });
        const game2 = events(["Lux"], "draft-2");
        socket.emit("navigatorDraftUpdate", { draft: draft2, events: game2 });
        expect(ctx.navigatorContext().draft?.id).toBe("draft-2");

        // A rejection for game 1, sent before the next game started, arrives late.
        const game1 = events(
            Array.from({ length: 20 }, (_, i) => `Champ${i}`),
            "draft-1"
        );
        socket.emit("navigatorDraftUpdate", {
            draft: { ...draft, status: "completed" },
            events: game1,
            resync: true
        });

        expect(ctx.navigatorContext().draft?.id).toBe("draft-2");
        expect(ids(ctx.navigatorContext().events)).toEqual(ids(game2));
    });

    test("a late broadcast for an earlier game never switches the client back", () => {
        const { ctx, socket } = mount();
        socket.emit("navigatorJoinResponse", joined(events(["Aatrox", "Ahri"])));
        socket.emit("navigatorDraftUpdate", {
            session,
            draft: draft2,
            events: [],
            snapshot: null
        });

        socket.emit("navigatorDraftUpdate", {
            draft: { ...draft, status: "completed" },
            events: events(Array.from({ length: 20 }, (_, i) => `Champ${i}`)),
            snapshot: null
        });

        expect(ctx.navigatorContext().draft?.id).toBe("draft-2");
        expect(ctx.navigatorContext().events).toEqual([]);
    });
});
