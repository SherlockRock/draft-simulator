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

type Ack = (response: { success: boolean; message?: string }) => void;
class FakeSocket extends EventEmitter {
    connected = true;
    id = "sid";
    sent: [string, unknown, Ack?][] = [];
    off(event: string | symbol, listener?: (...args: unknown[]) => void) {
        return listener ? super.off(event, listener) : this.removeAllListeners(event);
    }
    emit(event: string, payload?: unknown, ack?: Ack): boolean {
        this.sent.push([event, payload, ack]);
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
// The route's draft id, as a signal: navigating between games of a series
// keeps the view mounted and changes only the param.
const route = vi.hoisted(() => ({
    draftId: (() => "d2") as () => string,
    setDraftId: (_id: string) => undefined as unknown
}));
vi.mock("@solidjs/router", async () => {
    const { createSignal } = await import("solid-js");
    const [draftId, setDraftId] = createSignal("d2");
    route.draftId = draftId;
    route.setDraftId = setDraftId;
    return {
        useParams: () => ({
            id: "vd1",
            get draftId() {
                return route.draftId();
            }
        }),
        useNavigate: () => vi.fn(),
        useLocation: () => ({ pathname: "/versus/vd1/draft/d2" })
    };
});
// The champion grid, reduced to the select callback the view hands it.
const championPanel = vi.hoisted(() => ({
    onChampionSelect: undefined as undefined | ((champion: string) => void)
}));
vi.mock("../components/ChampionPanel", () => ({
    ChampionPanel: (props: { onChampionSelect: (champion: string) => void }) => {
        championPanel.onChampionSelect = props.onChampionSelect;
        return null;
    }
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
    route.setDraftId("d2");
    championPanel.onChampionSelect = undefined;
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
        route.setDraftId(upper);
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

// Round 7, MEDIUM 3: a selection's ack resolved the draft id when it arrived.
// A refusal for Game 1 that arrives after the view moved to Game 2 rolled
// back Game 2's cache with Game 1's tracker.
describe("a late answer to a selection", () => {
    const sync = (draftId: string, picks: string[]) => ({
        draftId,
        picks,
        currentPickIndex: 0,
        timerStartedAt: 1,
        isPaused: false,
        readyStatus: { blue: true, red: true },
        completed: false,
        firstPick: "blue",
        blueSideTeam: 1
    });
    const now = "2026-12-29T00:00:00.000Z";

    // Joined as the blue captain, on game d1 with its pick timer running.
    // Query observers are notified on a later tick.
    const tick = () => new Promise((r) => setTimeout(r, 0));
    async function onGameOne() {
        route.setDraftId("d1");
        socket = new FakeSocket();
        const queryClient = mount("d1");
        queryClient.setQueryData(["draft", "d2"], game("d2", 1));
        const versusDraft = {
            id: "vd1",
            name: "Series",
            blueTeamName: "Blue",
            redTeamName: "Red",
            length: 3,
            competitive: false,
            shareLink: "link",
            owner_id: null,
            createdAt: now,
            updatedAt: now
        };
        queryClient.setQueryData(["versusDraft", "vd1"], versusDraft);
        socket.receive("versusJoinResponse", {
            success: true,
            versusDraft,
            participants: [],
            myParticipant: {
                id: "p1",
                versus_draft_id: "vd1",
                role: "team1_captain",
                isConnected: true,
                lastSeenAt: now
            },
            availableRoles: {
                team1_captain: false,
                team2_captain: true,
                spectator: true
            },
            autoJoinedRole: null
        });
        await tick();
        socket.receive("draftStateSync", sync("d1", Array(20).fill("")));
        await tick();
        return queryClient;
    }
    function select(champion: string) {
        championPanel.onChampionSelect!(champion);
        const sent = socket.sent.filter(([event]) => event === "versusPick").at(-1)!;
        return { payload: sent[1] as { draftId: string }, ack: sent[2]! };
    }
    const picksOf = (queryClient: QueryClient, id: string) =>
        queryClient.getQueryData<{ picks: string[] }>(["draft", id])?.picks ?? [];

    test("a refusal on the same game still rolls the selection back", async () => {
        const queryClient = await onGameOne();
        const { payload, ack } = select("Ahri");
        expect(payload.draftId).toBe("d1");
        const slot = picksOf(queryClient, "d1").indexOf("Ahri");
        expect(slot).toBeGreaterThanOrEqual(0);
        ack({ success: false, message: "No." });
        expect(picksOf(queryClient, "d1")[slot]).toBe("");
    });

    test("a Game 1 refusal that arrives on Game 2 leaves Game 2's cache", async () => {
        const queryClient = await onGameOne();
        const { ack } = select("Ahri");
        const slot = picksOf(queryClient, "d1").indexOf("Ahri");

        route.setDraftId("d2");
        await tick();
        const gameTwo = Array(20).fill("");
        gameTwo[slot] = "Ahri"; // Game 2 shows the same champion in that slot
        socket.receive("draftStateSync", sync("d2", gameTwo));
        expect(picksOf(queryClient, "d2")[slot]).toBe("Ahri");

        ack({ success: false, message: "No." });
        expect(picksOf(queryClient, "d2")[slot]).toBe("Ahri");
    });

    test("a refusal for a replaced tracker (away and back) leaves the new selection", async () => {
        const queryClient = await onGameOne();
        const { ack: oldAck } = select("Ahri");
        const slot = picksOf(queryClient, "d1").indexOf("Ahri");

        route.setDraftId("d2");
        await tick();
        socket.receive("draftStateSync", sync("d2", Array(20).fill("")));
        route.setDraftId("d1");
        await tick();
        socket.receive("draftStateSync", sync("d1", Array(20).fill("")));
        await tick();
        select("Ahri"); // a new selection, outstanding in the new tracker
        expect(picksOf(queryClient, "d1")[slot]).toBe("Ahri");

        oldAck({ success: false, message: "No." });
        expect(picksOf(queryClient, "d1")[slot]).toBe("Ahri");
    });
});
