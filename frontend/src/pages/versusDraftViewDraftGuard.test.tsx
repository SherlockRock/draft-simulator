// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { EventEmitter } from "node:events";
import type { JSX } from "solid-js";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { MetaProvider } from "@solidjs/meta";
import type { RouteSectionProps } from "@solidjs/router";
import VersusWorkflow from "../workflows/VersusWorkflow";
import VersusDraftView from "./VersusDraftView";

// Round 6, MEDIUM 3: a route with a mixed-case draft id (a hand-typed or
// pasted link) gets the server's lowercase ids in every event.
// Round 5, MEDIUM 6: one socket serves every game of a series. A late event
// for the game the view just left (a delayed join sync, an update still in
// flight) must not land in the current game's cache or live state.

class FakeSocket extends EventEmitter {
    connected = true;
    id = "sid";
    sent: [string, unknown][] = [];
    off(event: string | symbol, listener?: (...args: unknown[]) => void) {
        return listener ? super.off(event, listener) : this.removeAllListeners(event);
    }
    emit(event: string, payload?: unknown): boolean {
        this.sent.push([event, payload]);
        return true;
    }
    receive(event: string, payload: unknown) {
        return super.emit(event, payload);
    }
}
let socket: FakeSocket;

vi.mock("../providers/VersusSocketProvider", () => ({
    VersusSocketProvider: (props: { children?: JSX.Element }) => <>{props.children}</>,
    useVersusSocket: () => ({
        socket: () => socket,
        connectionStatus: () => "connected",
        connectionInfo: () => ({ reconnectAttempts: 0 }),
        justReconnected: () => false,
        clearReconnected: vi.fn()
    })
}));
let routeDraftId = "d2";
vi.mock("@solidjs/router", () => ({
    useParams: () => ({ id: "vd1", draftId: routeDraftId }),
    useNavigate: () => vi.fn(),
    useLocation: () => ({ pathname: "/versus/vd1/draft/d2" })
}));
vi.mock("solid-toast", () => ({
    default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() })
}));
vi.mock("../userProvider", () => ({ useUser: () => () => [() => undefined] }));
vi.mock("../utils/actions", () => ({
    fetchVersusDraft: () => new Promise(() => undefined),
    fetchDraft: () => new Promise(() => undefined)
}));
vi.mock("../utils/analytics", () => ({ track: vi.fn() }));
vi.mock("../components/FlowPanel", () => ({ default: () => null }));
vi.mock("../components/VersusFlowPanelContent", () => ({ default: () => null }));
vi.mock("../components/InlineRolePicker", () => ({ default: () => null }));

afterEach(() => {
    cleanup();
    routeDraftId = "d2";
});

const game = (id: string, seriesIndex: number) => ({
    id,
    name: `Game ${seriesIndex + 1}`,
    public: false,
    picks: Array(20).fill(""),
    owner_id: null,
    type: "versus",
    versus_draft_id: "vd1",
    seriesIndex,
    completed: false,
    completedAt: null,
    winner: null,
    firstPick: "blue",
    blueSideTeam: 1
});

function mount(cachedId = "d2") {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["draft", cachedId], game(cachedId, 1));
    render(() => (
        <MetaProvider>
            <QueryClientProvider client={queryClient}>
                <VersusWorkflow {...({} as RouteSectionProps)}>
                    <VersusDraftView />
                </VersusWorkflow>
            </QueryClientProvider>
        </MetaProvider>
    ));
    return queryClient;
}

const oldGamePicks = ["Ahri", ...Array(19).fill("")];

describe("events for another game", () => {
    test("a late draftStateSync for the previous game leaves the current game's cache", () => {
        socket = new FakeSocket();
        const queryClient = mount();
        socket.receive("draftStateSync", {
            draftId: "d1",
            picks: oldGamePicks,
            currentPickIndex: 20,
            timerStartedAt: null,
            isPaused: false,
            readyStatus: { blue: true, red: true },
            completed: true,
            completedAt: "2026-12-28T00:00:00.000Z",
            winner: "blue",
            firstPick: "red",
            blueSideTeam: 2
        });
        const current = queryClient.getQueryData<{ picks: string[]; completed: boolean }>(
            ["draft", "d2"]
        );
        expect(current?.picks[0]).toBe("");
        expect(current?.completed).toBe(false);
    });

    test("a draftUpdate for the previous game leaves the current game's cache", () => {
        socket = new FakeSocket();
        const queryClient = mount();
        socket.receive("draftUpdate", {
            draftId: "d1",
            picks: oldGamePicks,
            currentPickIndex: 1,
            timerStartedAt: 1,
            isPaused: false,
            completed: false,
            completedAt: null
        });
        const current = queryClient.getQueryData<{ picks: string[] }>(["draft", "d2"]);
        expect(current?.picks[0]).toBe("");
    });

    test("the current game's own events still apply", () => {
        socket = new FakeSocket();
        const queryClient = mount();
        socket.receive("draftUpdate", {
            draftId: "d2",
            picks: oldGamePicks,
            currentPickIndex: 0,
            timerStartedAt: 1,
            isPaused: false,
            completed: false,
            completedAt: null
        });
        const current = queryClient.getQueryData<{ picks: string[] }>(["draft", "d2"]);
        expect(current?.picks[0]).toBe("Ahri");
    });
});

describe("a mixed-case draft id in the route", () => {
    const upper = "0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D";
    const lower = upper.toLowerCase();

    test("the view joins, caches and listens under the lowercase id", () => {
        routeDraftId = upper;
        socket = new FakeSocket();
        const queryClient = mount(lower);
        const joined = socket.sent.find(([event]) => event === "joinVersusDraft");
        expect((joined?.[1] as { draftId?: string })?.draftId).toBe(lower);

        socket.receive("draftUpdate", {
            draftId: lower,
            picks: oldGamePicks,
            currentPickIndex: 0,
            timerStartedAt: 1,
            isPaused: false,
            completed: false,
            completedAt: null
        });
        const current = queryClient.getQueryData<{ picks: string[] }>(["draft", lower]);
        expect(current?.picks[0]).toBe("Ahri");
    });
});
