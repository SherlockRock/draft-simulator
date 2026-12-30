// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import toast from "solid-toast";
import { ApiError } from "../utils/apiClient";
import { editVersusDraft } from "../utils/actions";
import { EditVersusDraftDialog } from "./EditVersusDraftDialog";
import type { VersusDraft } from "../utils/schemas";

// Round 6, MEDIUM 4: the server refuses a length change once Game 1 has
// started (400 with a reason). The dialog must say why, not report success.

vi.mock("solid-toast", () => ({
    default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() })
}));
vi.mock("../utils/actions", () => ({ editVersusDraft: vi.fn() }));
vi.mock("./IconPicker", () => ({ IconPicker: () => null }));
vi.mock("./ChampionToggleGrid", () => ({ ChampionToggleGrid: () => null }));
vi.mock("./DisabledChampionsReadOnly", () => ({ DisabledChampionsReadOnly: () => null }));

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const series = {
    id: "vd1",
    name: "Series",
    blueTeamName: "Team 1",
    redTeamName: "Team 2",
    description: "",
    competitive: false,
    icon: "",
    type: "standard",
    length: 1,
    disabledChampions: [],
    Drafts: [{ id: "d1", seriesIndex: 0, picks: Array(20).fill("") }]
} as unknown as VersusDraft;

function mount() {
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    const view = render(() => (
        <QueryClientProvider client={new QueryClient()}>
            <EditVersusDraftDialog
                isOpen={() => true}
                onClose={onClose}
                versusDraft={series}
                onSuccess={onSuccess}
            />
        </QueryClientProvider>
    ));
    return { view, onSuccess, onClose };
}

describe("EditVersusDraftDialog", () => {
    test("a refused save shows the server's reason and keeps the dialog open", async () => {
        const reason = "Cannot change series length after Game 1 has started";
        vi.mocked(editVersusDraft).mockRejectedValue(new ApiError(400, reason));
        const { view, onSuccess, onClose } = mount();
        fireEvent.click(view.getByText("Save Changes"));
        await waitFor(() => expect(toast.error).toHaveBeenCalled());
        expect(toast.error).toHaveBeenCalledWith(reason);
        expect(toast.success).not.toHaveBeenCalled();
        expect(onSuccess).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    test("a failure without a reason keeps the generic message", async () => {
        vi.mocked(editVersusDraft).mockRejectedValue(new ApiError(500));
        const { view } = mount();
        fireEvent.click(view.getByText("Save Changes"));
        await waitFor(() =>
            expect(toast.error).toHaveBeenCalledWith("Failed to update versus draft")
        );
    });
});
