// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { EventEmitter } from "node:events";
import { createSignal, Show, type JSX } from "solid-js";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { MetaProvider } from "@solidjs/meta";
import type { RouteSectionProps } from "@solidjs/router";
import { useVersusContext } from "../contexts/VersusContext";
import VersusWorkflow from "./VersusWorkflow";
import VersusDraftView from "../pages/VersusDraftView";

// VersusWorkflow and VersusDraftView share one versus socket and both listen
// for `versusWinnerUpdate`. Leaving a draft view must remove only the view's
// own listeners, never the workflow's (small-fixes item 3, c10-001).

class SocketEmitter extends EventEmitter {
    // socket.io-client semantics: off(event) with no handler drops them all.
    off(event: string | symbol, listener?: (...args: unknown[]) => void) {
        return listener ? super.off(event, listener) : this.removeAllListeners(event);
    }
}
class FakeSocket extends SocketEmitter {
    connected = true;
    id = "sid";
    // Outgoing emits go to the server, not to local listeners.
    emit(): boolean {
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
vi.mock("@solidjs/router", () => ({
    useParams: () => ({ id: "vd1", draftId: "d1" }),
    useNavigate: () => vi.fn(),
    useLocation: () => ({ pathname: "/versus/vd1/draft/d1" })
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

afterEach(cleanup);

const gameDraft = {
    id: "d1",
    name: "Game 1",
    public: false,
    picks: [],
    owner_id: null,
    type: "versus",
    versus_draft_id: "vd1",
    seriesIndex: 0,
    completed: false,
    winner: null,
    firstPick: "blue",
    blueSideTeam: 1
};
const versusDraft = {
    id: "vd1",
    name: "Series",
    blueTeamName: "Blue",
    redTeamName: "Red",
    length: 1,
    competitive: false,
    shareLink: "link",
    owner_id: null,
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    Drafts: [gameDraft]
};

function mount() {
    const [showView, setShowView] = createSignal(true);
    let winner: () => string | null | undefined = () => undefined;
    function Probe() {
        const { versusContext } = useVersusContext();
        winner = () =>
            versusContext().versusDraft?.Drafts?.find((d) => d.id === "d1")?.winner;
        return null;
    }
    const queryClient = new QueryClient();
    render(() => (
        <MetaProvider>
            <QueryClientProvider client={queryClient}>
                <VersusWorkflow {...({} as RouteSectionProps)}>
                    <Probe />
                    <Show when={showView()}>
                        <VersusDraftView />
                    </Show>
                </VersusWorkflow>
            </QueryClientProvider>
        </MetaProvider>
    ));
    return { hideView: () => setShowView(false), winner: () => winner() };
}

describe("versus socket listener cleanup", () => {
    test("leaving the draft view keeps the workflow's versusWinnerUpdate handler", () => {
        socket = new FakeSocket();
        const app = mount();
        socket.receive("versusSeriesUpdate", { versusDraft });
        expect(socket.listenerCount("versusWinnerUpdate")).toBe(2);

        socket.receive("versusWinnerUpdate", { draftId: "d1", winner: "blue" });
        expect(app.winner()).toBe("blue");

        app.hideView();
        expect(socket.listenerCount("versusWinnerUpdate")).toBe(1);

        socket.receive("versusWinnerUpdate", { draftId: "d1", winner: "red" });
        expect(app.winner()).toBe("red");
    });

    test("unmounting everything removes every listener both components added", () => {
        socket = new FakeSocket();
        const app = mount();
        app.hideView();
        cleanup();
        expect(socket.eventNames()).toEqual([]);
    });
});
