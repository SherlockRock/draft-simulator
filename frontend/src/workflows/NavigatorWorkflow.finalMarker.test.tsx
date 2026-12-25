// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Location, Params } from "@solidjs/router";
import type { JSX } from "solid-js";
import type {
    NavigatorDraftData,
    NavigatorEventData,
    NavigatorScenario,
    NavigatorSessionData,
    NavigatorTreeNode,
    NavigatorWorkflowContextValue
} from "../contexts/NavigatorContext";
import { useNavigatorContext } from "../contexts/NavigatorContext";
import NavigatorWorkflow from "./NavigatorWorkflow";

// Review item: a final identical to the last partial arrives as a marker and
// the client PROMOTES the held partial instead of merging the final's tree.
// This proves, on recorded engine computes, that the promoted state equals the
// state a full final (fresh merge) produces. Committed fixtures are small
// current-engine slots; NAV_TRANSPORT_FIXTURES=<dir> adds more (all recorded
// slots, including the faster engine's multi-MB ones, were run this way).

interface RecordedResponse {
    tree: NavigatorTreeNode;
    scenarios: NavigatorScenario[];
    meta: { depthReached: number; inProgress?: boolean } & Record<
        string,
        number | boolean
    >;
}
interface Fixture {
    name: string;
    events: NavigatorEventData[];
    partials: RecordedResponse[];
    final: RecordedResponse;
}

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
    our_side: "blue",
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

function loadFixtures(): Fixture[] {
    const dirs = [join(__dirname, "__fixtures__", "navigatorTransport")];
    const extra = process.env.NAV_TRANSPORT_FIXTURES;
    if (extra) dirs.push(extra);
    const out: Fixture[] = [];
    for (const dir of dirs) {
        for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
            out.push(JSON.parse(readFileSync(join(dir, file), "utf8")));
        }
    }
    return out;
}

const sameContent = (a: RecordedResponse, b: RecordedResponse) =>
    JSON.stringify([a.tree, a.scenarios]) === JSON.stringify([b.tree, b.scenarios]);

/** Replays one compute; ends with a full final, or with the marker. */
function replay(fx: Fixture, ending: "full" | "marker") {
    const { ctx, socket } = mount();
    const afterEventId = fx.events.length > 0 ? fx.events[fx.events.length - 1].id : null;
    const snap = (
        r: RecordedResponse,
        source: "partial" | "persisted",
        hash: string
    ) => ({
        source,
        id: source === "partial" ? null : "snap-final",
        navigator_draft_id: "draft-1",
        after_event_id: afterEventId,
        tree: r.tree,
        scenarios: r.scenarios,
        meta: r.meta,
        createdAt: source === "partial" ? null : "2026-12-25T00:00:00.000Z",
        content_hash: hash
    });
    socket.emit("navigatorJoinResponse", {
        success: true,
        session,
        draft,
        events: fx.events,
        snapshot: null,
        completedGames: []
    });
    fx.partials.forEach((p, i) => {
        socket.emit("navigatorDraftUpdate", {
            draft,
            events: fx.events,
            snapshot: snap(p, "partial", `h${i}`)
        });
    });
    const lastHash = `h${fx.partials.length - 1}`;
    if (ending === "full") {
        socket.emit("navigatorDraftUpdate", {
            draft,
            events: fx.events,
            snapshot: snap(fx.final, "persisted", lastHash)
        });
    } else {
        const full = snap(fx.final, "persisted", lastHash);
        socket.emit("navigatorSnapshotFinal", {
            snapshot: {
                source: full.source,
                id: full.id,
                navigator_draft_id: full.navigator_draft_id,
                after_event_id: full.after_event_id,
                meta: full.meta,
                createdAt: full.createdAt,
                content_hash: full.content_hash
            }
        });
    }
    const state = ctx.navigatorContext();
    const result = {
        synthetic: ctx.syntheticTree(),
        scenarios: state.snapshot?.scenarios,
        effective: ctx.effectiveScenarios(),
        selected: ctx.selectedScenarioIndex(),
        source: state.snapshot?.source,
        id: state.snapshot?.id,
        meta: state.snapshot?.meta,
        computing: ctx.isComputing()
    };
    cleanup();
    return result;
}

describe("final marker: applying the marker equals applying the full final", () => {
    const fixtures = loadFixtures().filter(
        (fx) =>
            fx.partials.length > 0 &&
            sameContent(fx.partials[fx.partials.length - 1], fx.final)
    );

    test("there are recorded computes to check", () => {
        expect(fixtures.length).toBeGreaterThanOrEqual(3);
    });

    for (const fx of fixtures) {
        test(`${fx.name}: ${fx.partials.length} partial(s) then final`, () => {
            const full = replay(fx, "full");
            const promoted = replay(fx, "marker");
            expect(promoted.source).toBe("persisted");
            expect(promoted.id).toBe("snap-final");
            expect(promoted.computing).toBe(false);
            expect(promoted.meta).toEqual(full.meta);
            expect(promoted.synthetic).toEqual(full.synthetic);
            expect(promoted.scenarios).toEqual(full.scenarios);
            expect(promoted.effective).toEqual(full.effective);
            expect(promoted.selected).toBe(full.selected);
        });
    }
});
