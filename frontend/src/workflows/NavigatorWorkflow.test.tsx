// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { EventEmitter } from "node:events";
import { deflateRawSync } from "node:zlib";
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

const scores = {
    composite: 0.5,
    compStrength: 0.5,
    informationValue: 0.5,
    flexRetention: 0,
    revealCost: 0
};
const tree = {
    championIds: [],
    actionType: "ban" as const,
    phase: "ban1" as const,
    scores,
    assignmentDistribution: [],
    side: null,
    slots: [],
    userInjected: false,
    children: [
        {
            championIds: ["Ahri"],
            actionType: "ban" as const,
            phase: "ban1" as const,
            scores,
            assignmentDistribution: [],
            side: "red" as const,
            slots: [1],
            userInjected: false,
            children: []
        }
    ]
};
const meta = (inProgress: boolean) => ({
    nodesEvaluated: 10,
    computeTimeMs: inProgress ? 900 : 5000,
    pruningRate: 0,
    depthReached: 2,
    transpositionsFound: 0,
    inProgress,
    depthInProgress: inProgress ? 3 : 0,
    budgetHit: !inProgress
});
const partialSnapshot = (afterEventId: string, contentHash: string) => ({
    source: "partial" as const,
    id: null,
    navigator_draft_id: "draft-1",
    after_event_id: afterEventId,
    tree,
    scenarios: [],
    meta: meta(true),
    createdAt: null,
    content_hash: contentHash
});
const finalMarker = (afterEventId: string, contentHash: string) => ({
    snapshot: {
        source: "persisted" as const,
        id: "snap-1",
        navigator_draft_id: "draft-1",
        after_event_id: afterEventId,
        meta: meta(false),
        createdAt: "2026-12-25T00:00:00.000Z",
        updatedAt: "2026-12-25T00:00:00.000Z",
        content_hash: contentHash
    }
});

describe("NavigatorWorkflow — navigator transport", () => {
    test("joins asking for deflate-raw when the browser can inflate it", () => {
        socket = new FakeSocket();
        const joins: object[] = [];
        const origEmit = FakeSocket.prototype.emit;
        const spy = vi.spyOn(FakeSocket.prototype, "emit").mockImplementation(function (
            this: FakeSocket,
            event,
            ...args
        ) {
            if (event === "navigatorJoin") joins.push(args[0]);
            return origEmit.call(this, event, ...args);
        });
        mount();
        spy.mockRestore();
        expect(joins).toContainEqual({ sessionId: "s1", compression: "deflate-raw" });
    });

    test("a compressed draft update round-trips and later plain messages wait behind it", async () => {
        const { ctx, socket } = mount();
        const evs = events(["Aatrox"]);
        socket.emit("navigatorJoinResponse", joined(evs));

        const payload = {
            draft,
            events: evs,
            snapshot: partialSnapshot(evs[0].id, "h1")
        };
        // Copy into this realm's Uint8Array, as socket.io-client hands over its own.
        socket.emit(
            "navigatorDraftUpdateZ",
            new Uint8Array(deflateRawSync(JSON.stringify(payload)))
        );
        // Arrives after the compressed one: must not be applied before it.
        socket.emit("navigatorEngineHeartbeat", heartbeat(evs[0].id));
        expect(ctx.navigatorContext().snapshot).toBeNull();
        expect(ctx.engineHeartbeat()).toBeNull();

        await vi.waitFor(() =>
            expect(ctx.navigatorContext().snapshot?.source).toBe("partial")
        );
        const snap = ctx.navigatorContext().snapshot;
        expect(snap?.content_hash).toBe("h1");
        expect(snap?.tree.children[0].championIds).toEqual(["Ahri"]);
        expect(ctx.engineHeartbeat()).not.toBeNull();
    });

    test("a final marker matching the held partial is applied as the full final, without a tree on the wire", () => {
        const { ctx, socket } = mount();
        const evs = events(["Aatrox"]);
        socket.emit("navigatorJoinResponse", joined(evs));
        socket.emit("navigatorDraftUpdate", {
            draft,
            events: evs,
            snapshot: partialSnapshot(evs[0].id, "h1")
        });
        socket.emit("navigatorEngineHeartbeat", heartbeat(evs[0].id));
        const heldTree = ctx.navigatorContext().snapshot?.tree;
        expect(ctx.isComputing()).toBe(true);
        const requests: object[] = [];
        socket.on("navigatorSnapshotRequest", (req: object) => requests.push(req));

        socket.emit("navigatorSnapshotFinal", finalMarker(evs[0].id, "h1"));

        const snap = ctx.navigatorContext().snapshot;
        expect(snap?.source).toBe("persisted");
        expect(snap?.id).toBe("snap-1");
        expect(snap?.meta?.inProgress).toBe(false);
        expect(snap?.tree).toBe(heldTree);
        expect(ctx.isComputing()).toBe(false);
        expect(ctx.engineHeartbeat()).toBeNull();
        expect(requests).toEqual([]);
    });

    test("a final marker the client cannot promote asks for the full snapshot", () => {
        const { ctx, socket } = mount();
        const evs = events(["Aatrox"]);
        socket.emit("navigatorJoinResponse", joined(evs));
        const requests: object[] = [];
        socket.on("navigatorSnapshotRequest", (req: object) => requests.push(req));

        // Joined after the last partial: nothing held.
        socket.emit("navigatorSnapshotFinal", finalMarker(evs[0].id, "h1"));
        // Holds a different partial.
        socket.emit("navigatorDraftUpdate", {
            draft,
            events: evs,
            snapshot: partialSnapshot(evs[0].id, "h0")
        });
        socket.emit("navigatorSnapshotFinal", finalMarker(evs[0].id, "h1"));

        expect(requests).toEqual([
            { sessionId: "s1", draftId: "draft-1" },
            { sessionId: "s1", draftId: "draft-1" }
        ]);
        expect(ctx.navigatorContext().snapshot?.source).toBe("partial");
        expect(ctx.isComputing()).toBe(true);
    });
});

describe("NavigatorWorkflow — join after the room subscription (join race)", () => {
    test("a final broadcast before the join response survives a join that read an older snapshot", () => {
        const { ctx, socket } = mount();
        const evs = events(["Aatrox"]);
        const final = {
            ...partialSnapshot(evs[0].id, "h1"),
            source: "persisted" as const,
            id: "snap-new",
            meta: meta(false),
            createdAt: "2026-12-25T00:00:01.000Z"
        };
        // Arrives first: the socket was already in the room.
        socket.emit("navigatorDraftUpdate", { draft, events: evs, snapshot: final });
        expect(ctx.navigatorContext().snapshot?.id).toBe("snap-new");

        // The join read the DB before that insert: no snapshot for this state.
        socket.emit("navigatorJoinResponse", joined(evs));

        expect(ctx.navigatorContext().snapshot?.id).toBe("snap-new");
        expect(ctx.navigatorContext().session?.id).toBe("s1");
        expect(ctx.isComputing()).toBe(false);
    });

    test("the same final both ways is applied once; a join for newer events still wins", () => {
        const { ctx, socket } = mount();
        const evs = events(["Aatrox"]);
        const final = {
            ...partialSnapshot(evs[0].id, "h1"),
            source: "persisted" as const,
            id: "snap-new",
            meta: meta(false),
            createdAt: "2026-12-25T00:00:01.000Z"
        };
        socket.emit("navigatorDraftUpdate", { draft, events: evs, snapshot: final });
        const synthetic = ctx.syntheticTree();
        socket.emit("navigatorJoinResponse", { ...joined(evs), snapshot: final });
        expect(ctx.syntheticTree()).toBe(synthetic);

        const two = events(["Aatrox", "Ahri"]);
        socket.emit("navigatorJoinResponse", joined(two));
        expect(ctx.navigatorContext().snapshot).toBeNull();
        expect(ctx.navigatorContext().events).toHaveLength(2);
    });
});
