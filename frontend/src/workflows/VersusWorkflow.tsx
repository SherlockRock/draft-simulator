import {
    Component,
    createSignal,
    createEffect,
    onCleanup,
    Show,
    untrack,
    JSX
} from "solid-js";
import { useParams, useNavigate, useLocation, RouteSectionProps } from "@solidjs/router";
import FlowPanel from "../components/FlowPanel";
import VersusFlowPanelContent from "../components/VersusFlowPanelContent";
import {
    VersusJoinResponseSchema,
    VersusRoleSelectResponseSchema,
    VersusParticipantsUpdateSchema,
    VersusSeriesUpdateSchema,
    VersusErrorSchema,
    VersusMessageSchema,
    WinnerUpdateSchema,
    DraftStatusUpdateSchema,
    VersusSyncResponseSchema
} from "../utils/schemas";
import { validateSocketEvent } from "../utils/socketValidation";
import { VersusSessionState, ChatMessage } from "../utils/types";
import { saveVersusRole, getVersusRole } from "../utils/versusStorage";
import { Socket } from "socket.io-client";
import toast from "solid-toast";
import {
    VersusWorkflowContext,
    VersusWorkflowContextValue,
    type ActiveDraftState,
    type DraftCallbacks
} from "../contexts/VersusContext";
import { VersusSocketProvider, useVersusSocket } from "../providers/VersusSocketProvider";
import InlineRolePicker from "../components/InlineRolePicker";
import { track } from "../utils/analytics";

// Helper: compute team identity from role (stable across games)
const computeTeamIdentity = (
    role: string,
    blueTeamName: string,
    redTeamName: string
): string => {
    if (role === "team1_captain") return blueTeamName;
    return redTeamName;
};

// Helper: compute suggested role for a new game based on team identity
export const getSuggestedRole = (
    teamIdentity: string | null,
    blueTeamName: string,
    redTeamName: string
): "team1_captain" | "team2_captain" | null => {
    if (!teamIdentity) return null;
    if (teamIdentity === blueTeamName) return "team1_captain";
    if (teamIdentity === redTeamName) return "team2_captain";
    return null;
};

const VersusWorkflow: Component<RouteSectionProps> = (props) => {
    return (
        <VersusSocketProvider>
            <VersusWorkflowInner>{props.children}</VersusWorkflowInner>
        </VersusSocketProvider>
    );
};

const VersusWorkflowInner: Component<{ children?: JSX.Element }> = (props) => {
    const params = useParams();
    const navigate = useNavigate();
    const location = useLocation();

    // Get socket from VersusSocketProvider instead of useUser
    const { socket: socketAccessor, connectionStatus: connectionStatusAccessor } =
        useVersusSocket();

    // Versus context state - single source of truth for all components
    const [versusContext, setVersusContext] = createSignal<VersusSessionState>({
        versusDraft: null,
        participants: [],
        myParticipant: null,
        connected: false,
        error: null
    });

    const [pendingJoin, setPendingJoin] = createSignal<string | null>(null);
    const [listenersReady, setListenersReady] = createSignal(false);
    // Store the current socket to ensure all operations use the SAME instance
    const [currentSocket, setCurrentSocket] = createSignal<Socket | undefined>(undefined);
    // Track which socket has listeners registered to prevent duplicate/missing registrations
    let socketWithListeners: Socket | undefined = undefined;
    // Track the current versus draft ID to detect navigation between different series
    const [currentVersusDraftId, setCurrentVersusDraftId] = createSignal<string | null>(
        null
    );
    // Track disconnection state for sync on reconnect
    const [wasDisconnected, setWasDisconnected] = createSignal(false);

    // Draft-specific state registration (for VersusDraftView to expose its state)
    const [activeDraftState, setActiveDraftState] = createSignal<ActiveDraftState | null>(
        null
    );
    const [draftCallbacks, setDraftCallbacks] = createSignal<DraftCallbacks | null>(null);

    // Chat state (lifted to context to persist across FlowPanel open/close)
    const [chatMessages, setChatMessages] = createSignal<ChatMessage[]>([]);
    const [chatUserCount, setChatUserCount] = createSignal(0);

    // Inline role picker visibility (for mid-series role switching)
    const [showingRolePicker, setShowingRolePicker] = createSignal(false);

    const addChatMessage = (message: ChatMessage) => {
        setChatMessages((prev) => [...prev, message]);
    };

    // Team identity tracking for per-game role re-prompt
    const [myTeamIdentity, setMyTeamIdentity] = createSignal<string | null>(null);

    // Restore team identity from sessionStorage, scoped to the current series
    createEffect(() => {
        const versusDraftId = params.id || versusContext().versusDraft?.id;
        if (versusDraftId) {
            const storedIdentity = sessionStorage.getItem(
                `teamIdentity:${versusDraftId}`
            );
            setMyTeamIdentity(storedIdentity);
        } else {
            setMyTeamIdentity(null);
        }
    });

    // Join response handler
    const handleJoinResponse = (rawData: unknown) => {
        const response = validateSocketEvent(
            "versusJoinResponse",
            rawData,
            VersusJoinResponseSchema
        );
        if (!response) return;
        if (!response.success) {
            const message = response.error || "Failed to join versus session";
            setVersusContext({
                versusDraft: null,
                participants: [],
                myParticipant: null,
                connected: false,
                error: message
            });
            toast.error(message);
            return;
        }

        setVersusContext({
            versusDraft: response.versusDraft,
            participants: response.participants,
            myParticipant: response.myParticipant,
            connected: true,
            error: null
        });

        setCurrentVersusDraftId(response.versusDraft.id);
        track("versus_session_joined", {
            role: response.myParticipant?.role ?? "pending"
        });

        // If auto-joined with a valid role, navigate to series overview
        if (response.autoJoinedRole && response.myParticipant) {
            const roleLabel =
                response.autoJoinedRole === "spectator"
                    ? "Spectator"
                    : `${response.autoJoinedRole === "team1_captain" ? response.versusDraft.blueTeamName : response.versusDraft.redTeamName} Captain`;
            toast.success(`Reconnected as ${roleLabel}`, {
                id: "reconnect-toast",
                duration: 4000
            });

            // Save role data to session storage (with the new rotated token from backend)
            saveVersusRole(response.versusDraft.id, {
                role: response.autoJoinedRole,
                participantId: response.myParticipant.id,
                reclaimToken: response.myParticipant.reclaimToken,
                timestamp: Date.now()
            });

            // Compute and store team identity on auto-join/reconnect
            if (response.autoJoinedRole !== "spectator") {
                const identity = computeTeamIdentity(
                    response.autoJoinedRole,
                    response.versusDraft.blueTeamName,
                    response.versusDraft.redTeamName
                );
                setMyTeamIdentity(identity);
                sessionStorage.setItem(
                    `teamIdentity:${response.versusDraft.id}`,
                    identity
                );
            }

            if (params.linkToken) {
                navigate(`/versus/${response.versusDraft.id}`, { replace: true });
            }
        }

        setPendingJoin(null);
    };

    // Setup socket listeners - re-runs whenever socket OR connection status changes
    createEffect(() => {
        const sock = socketAccessor();
        const connectionStatus = connectionStatusAccessor();

        const currentRun = { sockId: sock?.id, status: connectionStatus };

        if (!sock) {
            setListenersReady(false);
            setCurrentSocket(undefined);
            return currentRun;
        }

        // Verify socket is actually connected (not just connectionStatus)
        if (!sock.connected || !sock.id) {
            setListenersReady(false);
            // Effect will re-run when connectionStatus changes to "connected"
            return currentRun;
        }

        // If this socket already has listeners registered, don't re-register
        if (socketWithListeners === sock) {
            return currentRun;
        }

        // Only setup listeners when connection status is confirmed connected
        if (connectionStatus !== "connected") {
            setListenersReady(false);
            return currentRun;
        }

        // Temporarily disable listeners while we switch sockets
        setListenersReady(false);

        // Clear pending join so the join effect can retry with new socket if needed
        // Use untrack to avoid creating a reactive dependency on pendingJoin
        const pending = untrack(pendingJoin);
        if (pending) {
            setPendingJoin(null);
        }

        // Only update currentSocket if it's actually a different socket instance
        // Use untrack to read currentSocket without creating a reactive dependency
        const prevSocketValue = untrack(currentSocket);
        if (prevSocketValue !== sock) {
            setCurrentSocket(sock);
        }

        // Participant updated handler
        const handleParticipantUpdate = (rawData: unknown) => {
            const data = validateSocketEvent(
                "versusParticipantsUpdate",
                rawData,
                VersusParticipantsUpdateSchema
            );
            if (!data) return;
            setVersusContext((prev) => {
                // A late update from a series we just left is not about us.
                const current = prev.versusDraft?.id ?? params.id;
                if (data.versusDraftId && current && data.versusDraftId !== current) {
                    return prev;
                }
                // Our captain seat went to another socket (a reclaim from a
                // duplicated tab): stop offering captain controls here.
                const mine = prev.myParticipant;
                const lostSeat =
                    !!mine?.socketId &&
                    mine.role !== "spectator" &&
                    !data.participants.some(
                        (p) => p.socketId === mine.socketId && p.role === mine.role
                    );
                return {
                    ...prev,
                    participants: data.participants,
                    myParticipant: lostSeat ? null : mine
                };
            });
        };

        // Versus draft updated handler
        const handleVersusDraftUpdate = (rawData: unknown) => {
            const data = validateSocketEvent(
                "versusSeriesUpdate",
                rawData,
                VersusSeriesUpdateSchema
            );
            if (!data) return;
            setVersusContext((prev) => ({
                ...prev,
                versusDraft: data.versusDraft
            }));
        };

        // Error handler
        const handleVersusError = (rawData: unknown) => {
            const data = validateSocketEvent("versusError", rawData, VersusErrorSchema);
            if (!data) return;
            toast.error(data.error);
        };

        // Chat message handler (lifted to context for persistence)
        const handleNewVersusMessage = (rawData: unknown) => {
            const data = validateSocketEvent(
                "newVersusMessage",
                rawData,
                VersusMessageSchema
            );
            if (!data) return;
            addChatMessage(data);
        };

        // Chat user count handler (simple number, no schema needed)
        const handleVersusUserCountUpdate = (count: number) => {
            setChatUserCount(count);
        };

        // Winner update handler
        const handleWinnerUpdate = (rawData: unknown) => {
            const data = validateSocketEvent(
                "versusWinnerUpdate",
                rawData,
                WinnerUpdateSchema
            );
            if (!data) return;
            setVersusContext((prev) => {
                if (!prev.versusDraft?.Drafts) return prev;
                return {
                    ...prev,
                    versusDraft: {
                        ...prev.versusDraft,
                        Drafts: prev.versusDraft.Drafts.map((d) =>
                            d.id === data.draftId ? { ...d, winner: data.winner } : d
                        )
                    }
                };
            });
        };

        // Draft status update handler (for completion status sync)
        const handleDraftStatusUpdate = (rawData: unknown) => {
            const data = validateSocketEvent(
                "versusDraftStatusUpdate",
                rawData,
                DraftStatusUpdateSchema
            );
            if (!data) return;
            // The server sends this to the whole room once, when the last pick
            // locks; count it only on that transition, once per client (role
            // tells captains from spectators).
            const before = versusContext().versusDraft?.Drafts?.find(
                (d) => d.id === data.draftId
            );
            if (data.completed && before && !before.completed) {
                track("versus_draft_completed", {
                    role: versusContext().myParticipant?.role ?? "none"
                });
            }
            setVersusContext((prev) => {
                if (!prev.versusDraft?.Drafts) return prev;
                return {
                    ...prev,
                    versusDraft: {
                        ...prev.versusDraft,
                        Drafts: prev.versusDraft.Drafts.map((d) =>
                            d.id === data.draftId
                                ? { ...d, completed: data.completed, picks: data.picks }
                                : d
                        )
                    }
                };
            });
        };

        // Sync response handler (for reconnection sync)
        const handleSyncResponse = (rawData: unknown) => {
            const data = validateSocketEvent(
                "versusSyncResponse",
                rawData,
                VersusSyncResponseSchema
            );
            if (!data) return;
            setVersusContext((prev) => ({
                ...prev,
                versusDraft: data.versusDraft,
                participants: data.participants,
                // A failed reclaim returns null: keep a spectator as is, but
                // don't leave captain controls up for a seat we don't hold.
                myParticipant:
                    data.myParticipant ??
                    (prev.myParticipant?.role === "spectator" ? prev.myParticipant : null)
            }));

            // Save updated role data with new reclaim token
            if (data.myParticipant && data.myParticipant.reclaimToken) {
                saveVersusRole(data.versusDraft.id, {
                    role: data.myParticipant.role,
                    participantId: data.myParticipant.id,
                    reclaimToken: data.myParticipant.reclaimToken,
                    timestamp: Date.now()
                });
            }
        };

        // Register listeners
        sock.on("versusJoinResponse", handleJoinResponse);
        sock.on("versusParticipantsUpdate", handleParticipantUpdate);
        sock.on("versusDraftUpdate", handleVersusDraftUpdate);
        sock.on("versusSeriesUpdate", handleVersusDraftUpdate);
        sock.on("versusError", handleVersusError);
        sock.on("newVersusMessage", handleNewVersusMessage);
        sock.on("versusUserCountUpdate", handleVersusUserCountUpdate);
        sock.on("versusWinnerUpdate", handleWinnerUpdate);
        sock.on("versusDraftStatusUpdate", handleDraftStatusUpdate);
        sock.on("versusSyncResponse", handleSyncResponse);

        // Mark this socket as having listeners
        socketWithListeners = sock;

        setListenersReady(true);

        onCleanup(() => {
            setListenersReady(false);

            // Clear the tracked socket if it's the one being cleaned up
            if (socketWithListeners === sock) {
                socketWithListeners = undefined;
            }

            // Remove only this workflow's handlers: VersusDraftView listens on
            // the same socket for some of these events (versusWinnerUpdate).
            // Note: versusRoleSelectResponse is managed by a separate effect
            sock.off("versusJoinResponse", handleJoinResponse);
            sock.off("versusParticipantsUpdate", handleParticipantUpdate);
            sock.off("versusDraftUpdate", handleVersusDraftUpdate);
            sock.off("versusSeriesUpdate", handleVersusDraftUpdate);
            sock.off("versusError", handleVersusError);
            sock.off("newVersusMessage", handleNewVersusMessage);
            sock.off("versusUserCountUpdate", handleVersusUserCountUpdate);
            sock.off("versusWinnerUpdate", handleWinnerUpdate);
            sock.off("versusDraftStatusUpdate", handleDraftStatusUpdate);
            sock.off("versusSyncResponse", handleSyncResponse);
        });

        return currentRun;
    });

    createEffect(() => {
        const sock = currentSocket();
        if (!sock) return;

        // Role select response handler
        const handleRoleSelectResponse = (rawData: unknown) => {
            const response = validateSocketEvent(
                "versusRoleSelectResponse",
                rawData,
                VersusRoleSelectResponseSchema
            );
            if (!response) return;
            if (!response.success) {
                toast.error("Failed to select role");
                return;
            }

            // Update session state with new participant info
            setVersusContext((prev) => ({
                ...prev,
                myParticipant: response.participant,
                participants: prev.participants.map((p) =>
                    p.id === response.participant.id ? response.participant : p
                )
            }));

            // Save role data
            const versusDraft = versusContext().versusDraft;
            if (versusDraft) {
                saveVersusRole(versusDraft.id, {
                    role: response.participant.role,
                    participantId: response.participant.id,
                    reclaimToken: response.reclaimToken,
                    timestamp: Date.now()
                });

                // Compute and store team identity for per-game role re-prompt
                let joinedLabel = "Spectator";
                if (response.participant.role !== "spectator") {
                    const identity = computeTeamIdentity(
                        response.participant.role,
                        versusDraft.blueTeamName,
                        versusDraft.redTeamName
                    );
                    setMyTeamIdentity(identity);
                    sessionStorage.setItem(`teamIdentity:${versusDraft.id}`, identity);
                    joinedLabel = `${identity} Captain`;
                }

                toast.success(`Joined as ${joinedLabel}`);

                setShowingRolePicker(false);
                // Only navigate if we're on the join route (initial join flow)
                if (params.linkToken) {
                    // Find the current active game to skip the series overview
                    const drafts = versusDraft.Drafts || [];
                    const activeGameIndex = drafts.findIndex((d, i) => {
                        if (d.completed) return false;
                        return (
                            i === 0 || drafts.slice(0, i).every((prev) => prev.completed)
                        );
                    });
                    const activeGame =
                        activeGameIndex >= 0 ? drafts[activeGameIndex] : null;

                    if (activeGame) {
                        navigate(`/versus/${versusDraft.id}/draft/${activeGame.id}`, {
                            replace: true
                        });
                    } else {
                        // All games completed — fall back to series overview
                        navigate(`/versus/${versusDraft.id}`, { replace: true });
                    }
                }
            }
        };
        sock.on("versusRoleSelectResponse", handleRoleSelectResponse);
        onCleanup(() => {
            sock.off("versusRoleSelectResponse", handleRoleSelectResponse);
        });
    });

    // Track disconnection and request sync on reconnect
    createEffect(() => {
        const status = connectionStatusAccessor();

        if (status === "disconnected" || status === "connecting") {
            setWasDisconnected(true);
        } else if (status === "connected" && wasDisconnected()) {
            setWasDisconnected(false);

            // Reconnected - request fresh data and re-register participant
            const sock = currentSocket();
            const versusDraft = versusContext().versusDraft;
            if (sock && versusDraft) {
                const storedRole = getVersusRole(versusDraft.id);
                sock.emit("versusRequestSync", {
                    versusDraftId: versusDraft.id,
                    storedRole: storedRole
                });
            }
        }
    });

    // Detect navigation between different versus series and reset context
    createEffect(() => {
        const versusDraftId = params.id;
        const previousId = untrack(currentVersusDraftId);

        // Determine the target ID - either directly from params.id or from the connected draft
        const targetId = versusDraftId || null;

        // If we have a previous ID and we're navigating to a different series (or back to dashboard)
        if (previousId && targetId !== previousId) {
            // Leave the old session
            const sock = untrack(currentSocket);
            if (sock) {
                sock.emit("versusLeave", { versusDraftId: previousId });
            }

            // Reset the context
            setVersusContext({
                versusDraft: null,
                participants: [],
                myParticipant: null,
                connected: false,
                error: null
            });

            // Clear chat messages when switching series
            setChatMessages([]);
            setChatUserCount(0);

            // Clear pending join so the new join can happen
            setPendingJoin(null);
        }
        // Update the tracked ID
        setCurrentVersusDraftId(targetId);
    });

    // Handle joining versus session - ONLY after listeners are ready
    // Supports two modes:
    // 1. Via linkToken (share link) - initial join
    // 2. Via versusDraftId (direct navigation) - recovery using stored role data
    createEffect(() => {
        const linkToken = params.linkToken;
        const versusDraftId = params.id;
        const sock = currentSocket();
        const ready = listenersReady();

        const contextConnected = versusContext().connected;

        // Prerequisites for any join
        if (!sock || !ready || pendingJoin() || !sock.connected || contextConnected) {
            return;
        }

        // Mode 1: Join via linkToken (share link)
        if (linkToken) {
            setPendingJoin(linkToken);

            sock.emit("versusJoin", {
                linkToken: linkToken,
                storedRole: null // Can't check storage yet since we don't know the ID
            });

            return;
        } else if (versusDraftId) {
            // Mode 2: Recovery via versusDraftId (direct navigation, e.g., after page refresh)
            // Uses stored role data from browser session storage
            const storedRole = getVersusRole(versusDraftId);

            if (storedRole) {
                setPendingJoin(versusDraftId);

                sock.emit("versusJoin", {
                    versusDraftId: versusDraftId,
                    storedRole: storedRole
                });
            } else {
                // No stored role - join as spectator by default
                setPendingJoin(versusDraftId);

                sock.emit("versusJoin", {
                    versusDraftId: versusDraftId,
                    storedRole: null,
                    defaultToSpectator: true
                });
            }
        }
    });

    // Clear session when leaving versus routes
    createEffect(() => {
        const isVersusRoute = location.pathname.startsWith("/versus");

        if (!isVersusRoute && versusContext().connected) {
            leaveSession();
        }
    });

    const selectRole = (role: "team1_captain" | "team2_captain" | "spectator") => {
        const sock = currentSocket();
        const versusDraft = versusContext().versusDraft;

        if (!sock || !versusDraft) {
            return;
        }

        sock.emit("versusSelectRole", {
            versusDraftId: versusDraft.id,
            role: role
        });
    };

    const leaveSession = () => {
        const sock = currentSocket();
        const versusDraft = versusContext().versusDraft;

        if (versusDraft) {
            track("versus_session_left");
        }
        if (sock && versusDraft) {
            sock.emit("versusLeave", { versusDraftId: versusDraft.id });
        }

        setVersusContext({
            versusDraft: null,
            participants: [],
            myParticipant: null,
            connected: false,
            error: null
        });

        // Clear chat messages when leaving session
        setChatMessages([]);
        setChatUserCount(0);
    };

    const releaseRole = () => {
        const sock = currentSocket();
        const versusDraft = versusContext().versusDraft;

        if (!sock || !versusDraft) return;

        sock.emit("versusReleaseRole", { versusDraftId: versusDraft.id });

        // Clear local participant state but keep session connected
        setVersusContext((prev) => ({
            ...prev,
            myParticipant: null
        }));

        // Show inline role picker instead of navigating
        setShowingRolePicker(true);
    };

    const hideRolePicker = () => {
        setShowingRolePicker(false);
        // If user dismissed without picking, auto-select spectator
        // to avoid roleless limbo (role was already released on server)
        if (!versusContext().myParticipant) {
            const sock = currentSocket();
            const versusDraft = versusContext().versusDraft;
            if (sock && versusDraft) {
                sock.emit("versusSelectRole", {
                    versusDraftId: versusDraft.id,
                    role: "spectator"
                });
            }
        }
    };

    const registerDraftState = (state: ActiveDraftState) => {
        setActiveDraftState(state);
    };

    const unregisterDraftState = () => {
        setActiveDraftState(null);
    };

    const registerDraftCallbacks = (callbacks: DraftCallbacks) => {
        setDraftCallbacks(callbacks);
    };

    const unregisterDraftCallbacks = () => {
        setDraftCallbacks(null);
    };

    const reportWinner = (draftId: string, winner: "blue" | "red") => {
        const sock = currentSocket();
        const vd = versusContext().versusDraft;
        if (!sock || !vd) return;

        // Save previous winner for rollback
        const previousWinner = vd.Drafts?.find((d) => d.id === draftId)?.winner ?? null;

        // Optimistic update - update local state immediately
        setVersusContext((prev) => {
            if (!prev.versusDraft?.Drafts) return prev;
            return {
                ...prev,
                versusDraft: {
                    ...prev.versusDraft,
                    Drafts: prev.versusDraft.Drafts.map((d) =>
                        d.id === draftId ? { ...d, winner } : d
                    )
                }
            };
        });

        // Emit socket event with acknowledgment callback for rollback on failure
        sock.emit(
            "versusReportWinner",
            {
                versusDraftId: vd.id,
                draftId,
                winner
            },
            (response: { error?: string; success?: boolean }) => {
                if (response?.error) {
                    // Roll back optimistic update
                    setVersusContext((prev) => {
                        if (!prev.versusDraft?.Drafts) return prev;
                        return {
                            ...prev,
                            versusDraft: {
                                ...prev.versusDraft,
                                Drafts: prev.versusDraft.Drafts.map((d) =>
                                    d.id === draftId
                                        ? { ...d, winner: previousWinner }
                                        : d
                                )
                            }
                        };
                    });
                } else if (response?.success) {
                    track("versus_winner_reported");
                }
            }
        );
    };

    const setGameSettings = (
        draftId: string,
        settings: { firstPick?: "blue" | "red"; blueSideTeam?: 1 | 2 }
    ) => {
        const sock = currentSocket();
        const versusDraftId = versusContext().versusDraft?.id;
        if (!sock || !versusDraftId) return;

        // Optimistic update so UI reacts immediately
        setVersusContext((prev) => {
            if (!prev.versusDraft?.Drafts) return prev;
            return {
                ...prev,
                versusDraft: {
                    ...prev.versusDraft,
                    Drafts: prev.versusDraft.Drafts.map((d) =>
                        d.id === draftId ? { ...d, ...settings } : d
                    )
                }
            };
        });

        sock.emit("versusSetGameSettings", {
            versusDraftId,
            draftId,
            ...settings
        });
    };

    const contextValue: VersusWorkflowContextValue = {
        versusContext,
        selectRole,
        leaveSession,
        releaseRole,
        socket: currentSocket,
        activeDraftState,
        registerDraftState,
        unregisterDraftState,
        draftCallbacks,
        registerDraftCallbacks,
        unregisterDraftCallbacks,
        chatMessages,
        addChatMessage,
        chatUserCount,
        reportWinner,
        setGameSettings,
        myTeamIdentity,
        showingRolePicker,
        showRolePicker: () => setShowingRolePicker(true),
        hideRolePicker
    };

    return (
        <VersusWorkflowContext.Provider value={contextValue}>
            <div class="relative flex flex-1 overflow-hidden">
                {/* FlowPanel - visible in detail view, hidden on dashboard and during role selection */}
                <Show when={!params.linkToken && params.id}>
                    <FlowPanel flow="versus">
                        <VersusFlowPanelContent />
                    </FlowPanel>
                </Show>
                {/* Child routes render here */}
                {props.children}
                {/* Inline role picker overlay — rendered above children */}
                <Show when={showingRolePicker()}>
                    <InlineRolePicker />
                </Show>
            </div>
        </VersusWorkflowContext.Provider>
    );
};

export default VersusWorkflow;
