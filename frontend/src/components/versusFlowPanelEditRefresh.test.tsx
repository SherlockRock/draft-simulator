// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import VersusFlowPanelContent from "./VersusFlowPanelContent";

// Round 7, LOW 5: after the series edit dialog saves, the panel invalidated
// ["versus", id], but the draft view reads the series from ["versusDraft", id]
// (VersusDraftView's versusDraftQuery), so its copy stayed stale.

const dialog = vi.hoisted(() => ({ onSuccess: undefined as undefined | (() => void) }));
vi.mock("./EditVersusDraftDialog", () => ({
    EditVersusDraftDialog: (props: { onSuccess: () => void }) => {
        dialog.onSuccess = props.onSuccess;
        return null;
    }
}));
vi.mock("@solidjs/router", () => ({
    useParams: () => ({ id: "vd1", draftId: "d1" }),
    useNavigate: () => vi.fn()
}));
vi.mock("../contexts/VersusContext", () => ({
    useVersusContext: () => ({
        versusContext: () => ({
            versusDraft: { id: "vd1", name: "Series", owner_id: "u1", Drafts: [] },
            participants: [],
            myParticipant: null,
            connected: true,
            error: null
        }),
        socket: () => undefined,
        activeDraftState: () => null,
        draftCallbacks: () => null,
        reportWinner: vi.fn(),
        setGameSettings: vi.fn()
    })
}));
vi.mock("../userProvider", () => ({ useUser: () => () => [() => ({ id: "u1" })] }));
vi.mock("solid-toast", () => ({
    default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() })
}));
vi.mock("../utils/analytics", () => ({ track: vi.fn() }));
vi.mock("./VersusChatPanel", () => ({ VersusChatPanel: () => null }));
vi.mock("./PickChangeModal", () => ({ PickChangeModal: () => null }));
vi.mock("./WinnerReporter", () => ({ WinnerReporter: () => null }));
vi.mock("./GameSettingsGrid", () => ({ GameSettingsGrid: () => null }));
vi.mock("./RoleSwitcher", () => ({ RoleSwitcher: () => null }));

afterEach(() => {
    cleanup();
    dialog.onSuccess = undefined;
});

test("a saved series edit refreshes the series the draft view reads", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["versusDraft", "vd1"], { id: "vd1", name: "Old" });
    render(() => (
        <QueryClientProvider client={queryClient}>
            <VersusFlowPanelContent />
        </QueryClientProvider>
    ));
    expect(dialog.onSuccess).toBeTypeOf("function");
    dialog.onSuccess!();
    expect(queryClient.getQueryState(["versusDraft", "vd1"])?.isInvalidated).toBe(true);
});
