import {
    Component,
    createSignal,
    createEffect,
    createMemo,
    onCleanup,
    For,
    Show
} from "solid-js";
import { Title } from "@solidjs/meta";
import { useParams, useNavigate } from "@solidjs/router";
import { useQuery, useQueryClient } from "@tanstack/solid-query";
import { useVersusSocket } from "../providers/VersusSocketProvider";
import {
    useVersusContext,
    type ActiveDraftState,
    type DraftCallbacks
} from "../contexts/VersusContext";
import {
    draft,
    VersusDraft,
    VersusState,
    PickChangeRequested,
    HeartbeatSchema,
    DraftStateSyncSchema,
    ReadyUpdateSchema,
    DraftStartedSchema,
    DraftUpdateSchema,
    PauseRequestedSchema,
    ResumeRequestedSchema,
    PickChangeRequestedSchema,
    RoleAvailableSchema,
    GameSettingsUpdateSchema,
    WinnerUpdateSchema
} from "../utils/schemas";
import { getEffectiveSide } from "@draft-sim/shared-types";
import { fetchVersusDraft, fetchDraft } from "../utils/actions";
import { Socket } from "socket.io-client";
import { validateSocketEvent } from "../utils/socketValidation";
import { getEffectivePickOrder, getPicksArrayIndex } from "../utils/versusPickOrder";
import {
    gameSettingsLocked,
    shouldAutoAlternateSides,
    createSelectionTracker
} from "../utils/versusDraftClient";
import { VersusTimer } from "../components/VersusTimer";
import { ReadyButton } from "../components/ReadyButton";
import { PauseRequestModal } from "../components/PauseRequestModal";
import { gameTextColors, getSplashUrl, resolveChampion } from "../utils/constants";
import toast from "solid-toast";
import {
    ChampionPanel,
    type RestrictionGroup,
    type RestrictionMapEntry
} from "../components/ChampionPanel";
import {
    getRestrictedChampions,
    getRestrictedChampionsByGame
} from "../utils/seriesRestrictions";
import { useUser } from "../userProvider";

const VersusDraftView: Component = () => {
    const params = useParams<{ id: string; draftId: string }>();
    // The route's draft id in the server's spelling. Draft ids are UUIDs and
    // the server lowercases them (utils/draftId), so every event carries the
    // lowercase id: a mixed-case link must compare, cache and send in that
    // spelling too, or the view drops its own game's events.
    const currentDraftId = () => params.draftId?.toLowerCase() ?? "";
    const navigate = useNavigate();
    const { socket: socketAccessor, connectionStatus: connectionStatusAccessor } =
        useVersusSocket();
    const [user] = useUser()();

    // Get role and participant info from context (single source of truth)
    const {
        versusContext,
        registerDraftState,
        unregisterDraftState,
        registerDraftCallbacks,
        unregisterDraftCallbacks,
        setGameSettings
    } = useVersusContext();
    const queryClient = useQueryClient();
    // versusState must be declared before createMemos that reference it
    // (createMemo runs eagerly on creation - TDZ if declared after)
    const [versusState, setVersusState] = createSignal<VersusState>({
        draftId: currentDraftId(),
        currentPickIndex: 0,
        timerStartedAt: null,
        isPaused: false,
        readyStatus: { blue: false, red: false },
        completed: false,
        firstPick: "blue",
        blueSideTeam: 1
    });
    const myRole = createMemo(() => versusContext().myParticipant?.role || null);
    const myEffectiveSide = createMemo(() => {
        const role = myRole();
        if (!role || role === "spectator") return null;
        return getEffectiveSide(role, versusState().blueSideTeam ?? 1);
    });
    const participantId = createMemo(() => versusContext().myParticipant?.id || null);
    const versusDraftQuery = useQuery(() => ({
        queryKey: ["versusDraft", params.id],
        queryFn: () => fetchVersusDraft(params.id),
        enabled: !!params.id
    }));
    const draftQuery = useQuery(() => ({
        queryKey: ["draft", currentDraftId()],
        queryFn: () => fetchDraft(currentDraftId()),
        enabled: !!currentDraftId()
    }));
    // Gate panel registration on first socket sync to prevent stale/pre-sync data flash
    const [hasSynced, setHasSynced] = createSignal(false);

    // Outstanding optimistic selections and the server's picks, per draft:
    // a refused selection rolls back to what the server has.
    let selectionTracker = createSelectionTracker();
    let selectionTrackerDraftId = currentDraftId();
    const selections = () => {
        if (selectionTrackerDraftId !== currentDraftId()) {
            selectionTracker = createSelectionTracker();
            selectionTrackerDraftId = currentDraftId();
        }
        return selectionTracker;
    };

    // Sync context's versusDraft (updated via sockets) to query cache
    createEffect(() => {
        const contextVD = versusContext().versusDraft;
        if (contextVD) {
            queryClient.setQueryData(["versusDraft", params.id], contextVD);
        }
    });

    // Reset versusState when navigating between games in the series
    // (socket draftStateSync will update with real values shortly after)
    createEffect(() => {
        const draftId = currentDraftId();
        setHasSynced(false);
        setVersusState({
            draftId,
            currentPickIndex: 0,
            timerStartedAt: null,
            isPaused: false,
            readyStatus: { blue: false, red: false },
            completed: false,
            firstPick: "blue",
            blueSideTeam: 1
        });
    });

    // Track which draft has already had side alternation applied (prevent re-emission)
    const [lastAlternatedDraft, setLastAlternatedDraft] = createSignal<string | null>(
        null
    );

    // Auto-alternate blueSideTeam from previous game on entry (game 2+)
    createEffect(() => {
        const draftId = currentDraftId();
        if (lastAlternatedDraft() === draftId) return;

        const d = draftQuery.data;
        const vd = versusDraftQuery.data;
        const state = versusState();

        // Don't alternate for completed or already-started games. Wait for
        // the first sync: a rejoined game with locked picks has no timer
        // either, and its recovered sides must stay.
        if (
            d?.completed ||
            !shouldAutoAlternateSides({
                synced: hasSynced(),
                completed: state.completed,
                timerStartedAt: state.timerStartedAt,
                currentPickIndex: state.currentPickIndex
            })
        )
            return;

        const currentIndex = d?.seriesIndex ?? 0;
        if (currentIndex === 0 || !vd?.Drafts) return;

        // Only captains should trigger alternation
        const role = myRole();
        if (!role || role === "spectator") return;

        const prevDraft = vd.Drafts.find((game) => game.seriesIndex === currentIndex - 1);
        if (!prevDraft) return;

        const prevBlueSide = prevDraft.blueSideTeam ?? 1;
        const newBlueSideTeam: 1 | 2 = prevBlueSide === 1 ? 2 : 1;
        const prevFirstPick = (prevDraft.firstPick as "blue" | "red") ?? "blue";

        setLastAlternatedDraft(draftId);
        handleConfirmSettingsChange(draftId, {
            blueSideTeam: newBlueSideTeam,
            firstPick: prevFirstPick
        });
    });

    // Optimistic handler for game settings changes
    const handleConfirmSettingsChange = (
        id: string,
        settings: { firstPick?: "blue" | "red"; blueSideTeam?: 1 | 2 }
    ) => {
        setVersusState((prev) => ({ ...prev, ...settings }));
        queryClient.setQueryData(
            ["draft", currentDraftId()],
            (prev: draft | undefined) => (prev ? { ...prev, ...settings } : prev)
        );
        setGameSettings(id, settings);
    };

    const [showPauseRequest, setShowPauseRequest] = createSignal(false);
    const [pauseRequestType, setPauseRequestType] = createSignal<"pause" | "resume">(
        "pause"
    );
    const [pauseRequestTeam, setPauseRequestTeam] = createSignal<"blue" | "red">("blue");
    const [isCountingDown, setIsCountingDown] = createSignal(false);
    const [countdownValue, setCountdownValue] = createSignal(3);
    const [pendingPickChangeRequest, setPendingPickChangeRequest] =
        createSignal<PickChangeRequested | null>(null);

    // Track slots that are currently animating (just got locked in)
    const [animatingSlots, setAnimatingSlots] = createSignal<Set<string>>(new Set());
    let prevPickIndex = 0;

    // Watch for lock-ins (when currentPickIndex advances)
    createEffect(() => {
        const state = versusState();
        const currentIndex = state.currentPickIndex;

        // If index advanced, the previous slot was just locked in
        if (currentIndex > prevPickIndex && state.timerStartedAt !== null) {
            const effectiveOrder = getEffectivePickOrder(state.firstPick || "blue");
            const lockedPick = effectiveOrder[prevPickIndex];

            if (lockedPick) {
                const slotKey = `${lockedPick.team}-${lockedPick.type}-${lockedPick.slot}`;
                setAnimatingSlots((prev) => new Set(prev).add(slotKey));

                // Remove after animation completes (300ms)
                setTimeout(() => {
                    setAnimatingSlots((prev) => {
                        const next = new Set(prev);
                        next.delete(slotKey);
                        return next;
                    });
                }, 300);
            }
        }
        prevPickIndex = currentIndex;
    });

    const isSlotAnimating = (
        team: "blue" | "red",
        type: "pick" | "ban",
        slot: number
    ) => {
        return animatingSlots().has(`${team}-${type}-${slot}`);
    };

    // Socket listener registration - only re-runs when socket instance changes
    // Follows VersusWorkflow's deduplication pattern to avoid tearing down listeners
    // when unrelated dependencies (role, participantId) change.
    let draftSocketWithListeners: Socket | undefined = undefined;

    createEffect(() => {
        const socket = socketAccessor();
        const connectionStatus = connectionStatusAccessor();

        if (!socket || !socket.connected || connectionStatus !== "connected") {
            return;
        }

        // Skip if this socket already has listeners registered
        if (draftSocketWithListeners === socket) {
            return;
        }

        // A new socket: acks for selections sent on the old one may never
        // arrive. Drop them; this socket's draftStateSync seeds the picks.
        selections().invalidate();

        // Keep each handler so cleanup removes only this view's listeners:
        // VersusWorkflow listens on the same socket for some of these events
        // (versusWinnerUpdate), and off(event) without a handler drops theirs too.
        const registered: [string, (rawData: unknown) => void][] = [];
        const listen = (event: string, handler: (rawData: unknown) => void) => {
            socket.on(event, handler);
            registered.push([event, handler]);
        };

        // One socket serves every game of the series, so an event for the
        // game this view just left (a delayed join sync, an update in flight)
        // can still arrive. Draft events touch the cache and live state only
        // for the current game.
        const forThisDraft = (rawData: unknown) =>
            typeof rawData === "object" &&
            rawData !== null &&
            (rawData as { draftId?: unknown }).draftId === currentDraftId();
        const listenForDraft = (event: string, handler: (rawData: unknown) => void) =>
            listen(event, (rawData: unknown) => {
                if (forThisDraft(rawData)) handler(rawData);
            });

        // Acks for selections in flight are lost with the connection.
        listen("disconnect", () => selections().invalidate());

        listen("heartbeat", (rawData: unknown) => {
            const data = validateSocketEvent("heartbeat", rawData, HeartbeatSchema);
            if (!data) return;
            if (
                data.timerStartedAt !== versusState().timerStartedAt ||
                data.currentPickIndex !== versusState().currentPickIndex
            ) {
                setVersusState((prev) => ({
                    ...prev,
                    timerStartedAt: data.timerStartedAt,
                    currentPickIndex: data.currentPickIndex
                }));
            }
            socket.emit("heartbeatAck", { role: myRole() });
        });

        // Listen for state sync
        listenForDraft("draftStateSync", (rawData: unknown) => {
            const data = validateSocketEvent(
                "draftStateSync",
                rawData,
                DraftStateSyncSchema
            );
            if (!data) return;
            selections().serverPicks(data.picks);
            queryClient.setQueryData(
                ["draft", currentDraftId()],
                (prev: draft | undefined) =>
                    prev
                        ? {
                              ...prev,
                              picks: data.picks,
                              completed: data.completed,
                              completedAt: data.completedAt
                          }
                        : prev
            );
            // Also sync picks into versusDraft.Drafts[] so restriction computation stays current
            queryClient.setQueryData(
                ["versusDraft", params.id],
                (prev: VersusDraft | undefined) => {
                    if (!prev?.Drafts) return prev;
                    return {
                        ...prev,
                        Drafts: prev.Drafts.map((d) =>
                            d.id === data.draftId
                                ? {
                                      ...d,
                                      picks: data.picks,
                                      completed: data.completed,
                                      completedAt: data.completedAt
                                  }
                                : d
                        )
                    };
                }
            );
            setVersusState({
                draftId: data.draftId,
                currentPickIndex: data.currentPickIndex,
                timerStartedAt: data.timerStartedAt,
                isPaused: data.isPaused,
                readyStatus: data.readyStatus,
                completed: data.completed,
                completedAt: data.completedAt,
                winner: data.winner,
                firstPick: data.firstPick,
                blueSideTeam: data.blueSideTeam
            });
            setHasSynced(true);
        });

        // Listen for ready updates
        listenForDraft("readyUpdate", (rawData: unknown) => {
            const data = validateSocketEvent("readyUpdate", rawData, ReadyUpdateSchema);
            if (!data) return;
            setVersusState((prev) => ({
                ...prev,
                readyStatus: { blue: data.blueReady, red: data.redReady }
            }));
        });

        // Listen for draft started
        listenForDraft("draftStarted", (rawData: unknown) => {
            const data = validateSocketEvent("draftStarted", rawData, DraftStartedSchema);
            if (!data) return;
            setVersusState((prev) => ({
                ...prev,
                timerStartedAt: data.timerStartedAt,
                currentPickIndex: data.currentPickIndex,
                firstPick: data.firstPick
            }));
            toast.success("Draft started!");
        });

        // Listen for draft updates
        listenForDraft("draftUpdate", (rawData: unknown) => {
            const data = validateSocketEvent("draftUpdate", rawData, DraftUpdateSchema);
            if (!data) return;
            selections().serverPicks(data.picks);
            queryClient.setQueryData(
                ["draft", currentDraftId()],
                (prev: draft | undefined) =>
                    prev
                        ? {
                              ...prev,
                              picks: data.picks,
                              completed: data.completed,
                              completedAt: data.completedAt
                          }
                        : prev
            );
            // Also sync picks into versusDraft.Drafts[] so restriction computation stays current
            queryClient.setQueryData(
                ["versusDraft", params.id],
                (prev: VersusDraft | undefined) => {
                    if (!prev?.Drafts) return prev;
                    return {
                        ...prev,
                        Drafts: prev.Drafts.map((d) =>
                            d.id === data.draftId
                                ? {
                                      ...d,
                                      picks: data.picks,
                                      completed: data.completed,
                                      completedAt: data.completedAt
                                  }
                                : d
                        )
                    };
                }
            );
            setVersusState((prev) => ({
                ...prev,
                currentPickIndex: data.currentPickIndex,
                timerStartedAt: data.timerStartedAt,
                isPaused: data.isPaused,
                completed: data.completed,
                completedAt: data.completedAt
            }));
        });

        // Listen for pause requests
        listenForDraft("pauseRequested", (rawData: unknown) => {
            const data = validateSocketEvent(
                "pauseRequested",
                rawData,
                PauseRequestedSchema
            );
            if (!data) return;
            // Only show modal if it's NOT your team requesting
            if (data.team !== myEffectiveSide()) {
                setPauseRequestType("pause");
                setPauseRequestTeam(data.team);
                setShowPauseRequest(true);
            }
        });

        // Listen for resume requests
        listenForDraft("resumeRequested", (rawData: unknown) => {
            const data = validateSocketEvent(
                "resumeRequested",
                rawData,
                ResumeRequestedSchema
            );
            if (!data) return;
            // Only show modal if it's NOT your team requesting
            if (data.team !== myEffectiveSide()) {
                setPauseRequestType("resume");
                setPauseRequestTeam(data.team);
                setShowPauseRequest(true);
            }
        });

        // Listen for resume countdown (no payload)
        listenForDraft("resumeCountdownStarted", () => {
            setShowPauseRequest(false);
            setIsCountingDown(true);
            setCountdownValue(3);

            // Show toast for requesting captain
            toast.success("Resume approved! Starting countdown...");

            // Countdown animation
            const interval = setInterval(() => {
                setCountdownValue((prev) => {
                    if (prev <= 1) {
                        clearInterval(interval);
                        setIsCountingDown(false);
                        return 3;
                    }
                    return prev - 1;
                });
            }, 1000);
        });

        // Listen for resume rejection (no payload)
        listenForDraft("resumeRejected", () => {
            toast.error("Resume request was rejected");
            setShowPauseRequest(false);
        });

        // Listen for pick change requests
        listenForDraft("pickChangeRequested", (rawData: unknown) => {
            const data = validateSocketEvent(
                "pickChangeRequested",
                rawData,
                PickChangeRequestedSchema
            );
            if (!data) return;

            // Only show approval modal to the opposing captain
            const role = myRole();
            if (!role || role === "spectator") return;
            const mySide = myEffectiveSide();
            if (data.team === mySide) return; // I'm the requester - already got a toast at submit time

            setPendingPickChangeRequest(data);
            toast(
                `${data.team === "blue" ? versusDraftQuery.data?.blueTeamName : versusDraftQuery.data?.redTeamName} requested a pick change`
            );
        });

        // Listen for pick change rejections (no payload)
        listenForDraft("pickChangeRejected", () => {
            toast.error("Pick change request was rejected");
            setPendingPickChangeRequest(null);
        });

        // Listen for role availability
        listen("roleAvailable", (rawData: unknown) => {
            const data = validateSocketEvent(
                "roleAvailable",
                rawData,
                RoleAvailableSchema
            );
            if (!data) return;
            const vd = versusDraftQuery.data;
            const roleName =
                data.role === "team1_captain"
                    ? `${vd?.blueTeamName ?? "Team 1"} Captain`
                    : `${vd?.redTeamName ?? "Team 2"} Captain`;
            toast(`${roleName} is now available`, {
                duration: 5000
            });
        });

        // Listen for game settings updates (firstPick, blueSideTeam)
        listenForDraft("gameSettingsUpdate", (rawData: unknown) => {
            const data = validateSocketEvent(
                "gameSettingsUpdate",
                rawData,
                GameSettingsUpdateSchema
            );
            if (!data) return;
            if (data.draftId === currentDraftId()) {
                setVersusState((prev) => ({
                    ...prev,
                    firstPick: data.firstPick,
                    blueSideTeam: data.blueSideTeam
                }));
                queryClient.setQueryData(
                    ["draft", currentDraftId()],
                    (prev: draft | undefined) =>
                        prev
                            ? {
                                  ...prev,
                                  firstPick: data.firstPick,
                                  blueSideTeam: data.blueSideTeam
                              }
                            : prev
                );
            }
        });

        // Listen for winner updates
        listenForDraft("versusWinnerUpdate", (rawData: unknown) => {
            const data = validateSocketEvent(
                "versusWinnerUpdate",
                rawData,
                WinnerUpdateSchema
            );
            if (!data) return;
            if (data.draftId === currentDraftId()) {
                queryClient.setQueryData(
                    ["draft", currentDraftId()],
                    (prev: draft | undefined) =>
                        prev ? { ...prev, winner: data.winner } : prev
                );
                setVersusState((prev) => ({
                    ...prev,
                    winner: data.winner
                }));
            }
        });

        draftSocketWithListeners = socket;

        onCleanup(() => {
            if (draftSocketWithListeners === socket) {
                draftSocketWithListeners = undefined;
            }
            // Disconnected or replaced (this also covers a status change
            // seen before the socket's own disconnect event).
            selections().invalidate();
            for (const [event, handler] of registered) {
                socket.off(event, handler);
            }
        });
    });

    // Draft room membership - re-runs when socket, connection, role, or participant changes.
    // Handles initial join, role changes, and reconnection (no separate reconnection effect needed).
    createEffect(() => {
        const socket = socketAccessor();
        const connectionStatus = connectionStatusAccessor();
        const role = myRole();
        const pId = participantId();

        if (!socket || !socket.connected || connectionStatus !== "connected") {
            return;
        }

        socket.emit("joinVersusDraft", {
            versusDraftId: params.id,
            draftId: currentDraftId(),
            role,
            participantId: pId
        });

        onCleanup(() => {
            socket.emit("leaveVersusDraft", {
                versusDraftId: params.id,
                participantId: pId
            });
        });
    });

    // Register draft state with workflow context for FlowPanel
    // Before socket sync: use draftQuery.data for completed/winner (instant for completed drafts)
    // After socket sync: use versusState (real-time authoritative source)
    createEffect(() => {
        const draftData = draftQuery.data;
        const state = versusState();
        const synced = hasSynced();

        if (draftData && state) {
            const activeState: ActiveDraftState = {
                draftId: currentDraftId(),
                currentPickIndex: state.currentPickIndex,
                timerStartedAt: state.timerStartedAt,
                isPaused: state.isPaused,
                readyStatus: state.readyStatus,
                completed: synced ? state.completed : (draftData.completed ?? false),
                completedAt: synced ? state.completedAt : draftData.completedAt,
                winner: synced ? state.winner : draftData.winner,
                draft: draftData
            };
            registerDraftState(activeState);
        } else {
            unregisterDraftState();
        }

        onCleanup(() => {
            unregisterDraftState();
        });
    });

    // Helper functions
    const isMyTurn = () => {
        const state = versusState();
        if (state.completed || !state.timerStartedAt) return false;

        const effectiveOrder = getEffectivePickOrder(state.firstPick || "blue");
        const currentPick = effectiveOrder[state.currentPickIndex];
        return currentPick?.team === myEffectiveSide();
    };

    const isSpectator = () => !myRole() || myRole() === "spectator";

    // Actions
    const handleReady = () => {
        const socket = socketAccessor();
        if (!socket) return;
        socket.emit("captainReady", {
            draftId: currentDraftId(),
            role: myRole()
        });
    };

    const handleUnready = () => {
        const socket = socketAccessor();
        if (!socket) return;
        socket.emit("captainUnready", {
            draftId: currentDraftId(),
            role: myRole()
        });
    };

    const handleLockIn = () => {
        const socket = socketAccessor();
        if (!socket) return;
        socket.emit("lockInPick", {
            draftId: currentDraftId(),
            role: myRole(),
            pickIndex: versusState().currentPickIndex
        });
    };

    const handleChampionSelect = (championIndex: string) => {
        if (!isMyTurn() || isSpectator()) return;
        const socket = socketAccessor();
        if (!socket) return;

        const state = versusState();
        // The game this selection is for, and its tracker. The answer can
        // arrive after the view moved to another game (or came back with a
        // new tracker): it then belongs to neither the current cache nor the
        // current tracker, and is dropped.
        const draftId = currentDraftId();
        const cached = queryClient.getQueryData<draft>(["draft", draftId]);
        const tracker = selections();
        const stillCurrent = () =>
            currentDraftId() === draftId &&
            selectionTrackerDraftId === draftId &&
            selectionTracker === tracker;
        const { selection, picks } = tracker.start(
            cached?.picks ?? [],
            state.currentPickIndex,
            state.firstPick || "blue",
            championIndex
        );

        // Optimistic: update cache immediately so highlight appears instantly
        queryClient.setQueryData(["draft", draftId], (prev: draft | undefined) =>
            prev ? { ...prev, picks } : prev
        );

        // Clicking a champion saves it as pending pick (visible to all)
        // User must click "Lock In" button to advance to next pick
        socket.emit(
            "versusPick",
            {
                draftId,
                champion: championIndex,
                role: myRole(),
                // The pick this selection is for: if it locks first, the
                // server refuses the selection instead of moving it on.
                pickIndex: selection.pickIndex
            },
            (response: { success: boolean; message?: string }) => {
                if (!stillCurrent()) return;
                if (response.success) {
                    tracker.accept(selection);
                } else {
                    // Roll back to an outstanding selection or the server's
                    // value, unless an authoritative update replaced it
                    queryClient.setQueryData(
                        ["draft", draftId],
                        (prev: draft | undefined) =>
                            prev
                                ? {
                                      ...prev,
                                      picks: tracker.reject(
                                          prev.picks,
                                          selection,
                                          versusState().currentPickIndex
                                      )
                                  }
                                : prev
                    );
                    toast.error(response.message || "Pick rejected");
                }
            }
        );
    };

    const handlePause = () => {
        const state = versusState();
        const isCompetitive = versusDraftQuery.data?.competitive;
        const socket = socketAccessor();
        if (!socket) return;

        socket.emit("requestPause", {
            draftId: currentDraftId(),
            role: myRole()
        });

        // Show feedback in competitive mode
        if (isCompetitive) {
            if (state.isPaused) {
                toast("Resume request sent, waiting for other team's approval...", {
                    icon: "⏱️"
                });
            } else {
                toast("Pause request sent, waiting for other team's approval...", {
                    icon: "⏸️"
                });
            }
        }
    };

    const handleApproveRequest = () => {
        const socket = socketAccessor();
        if (!socket) return;
        if (pauseRequestType() === "pause") {
            socket.emit("approvePause", {
                draftId: currentDraftId(),
                role: myRole()
            });
        } else {
            socket.emit("approveResume", {
                draftId: currentDraftId(),
                role: myRole()
            });
        }
        setShowPauseRequest(false);
    };

    const handleRejectRequest = () => {
        const socket = socketAccessor();
        if (!socket) return;
        if (pauseRequestType() === "resume") {
            socket.emit("rejectResume", {
                draftId: currentDraftId(),
                role: myRole()
            });
        }
        setShowPauseRequest(false);
    };

    const handleRequestPickChange = (pickIndex: number, newChampion: string) => {
        const socket = socketAccessor();
        if (!socket) return;
        socket.emit("requestPickChange", {
            draftId: currentDraftId(),
            pickIndex,
            newChampion,
            role: myRole()
        });

        if (!versusDraftQuery.data?.competitive) {
            toast.success("Pick changed!");
        } else {
            toast("Pick change request sent, waiting for approval...");
        }
    };

    const handleApprovePickChange = (requestId: string) => {
        const socket = socketAccessor();
        if (!socket) return;
        socket.emit("respondPickChange", {
            draftId: currentDraftId(),
            requestId,
            approved: true,
            role: myRole()
        });
        setPendingPickChangeRequest(null);
        toast.success("Pick change approved!");
    };

    const handleRejectPickChange = (requestId: string) => {
        const socket = socketAccessor();
        if (!socket) return;
        socket.emit("respondPickChange", {
            draftId: currentDraftId(),
            requestId,
            approved: false,
            role: myRole()
        });
        setPendingPickChangeRequest(null);
        toast("Pick change rejected");
    };

    const getTeamPicks = (team: "blue" | "red") => {
        const picks = draftQuery.data?.picks || [];
        const startIndex = team === "blue" ? 10 : 15;
        return [0, 1, 2, 3, 4].map((slot) => picks[startIndex + slot]);
    };

    const getTeamBans = (team: "blue" | "red") => {
        const picks = draftQuery.data?.picks || [];
        const startIndex = team === "blue" ? 0 : 5;
        return [0, 1, 2, 3, 4].map((slot) => picks[startIndex + slot]);
    };

    // Check if a specific ban slot is the current active pick
    const isBanActive = (team: "blue" | "red", slot: number) => {
        const state = versusState();
        if (!draftStarted() || state.completed) return false;

        const effectiveOrder = getEffectivePickOrder(state.firstPick || "blue");
        const currentPick = effectiveOrder[state.currentPickIndex];
        if (!currentPick || currentPick.type !== "ban") return false;

        return currentPick.team === team && currentPick.slot === slot;
    };

    // Check if a specific pick slot is the current active pick
    const isPickActive = (team: "blue" | "red", slot: number) => {
        const state = versusState();
        if (!draftStarted() || state.completed) return false;

        const effectiveOrder = getEffectivePickOrder(state.firstPick || "blue");
        const currentPick = effectiveOrder[state.currentPickIndex];
        if (!currentPick || currentPick.type !== "pick") return false;

        return currentPick.team === team && currentPick.slot === slot;
    };

    const draftStarted = () => versusState().timerStartedAt !== null;

    const blueSideTeamName = () => {
        const vd = versusDraftQuery.data;
        const bst = versusState().blueSideTeam ?? draftQuery.data?.blueSideTeam ?? 1;
        if (!vd) return "Team 1";
        return bst === 1 ? vd.blueTeamName : vd.redTeamName;
    };

    const redSideTeamName = () => {
        const vd = versusDraftQuery.data;
        const bst = versusState().blueSideTeam ?? draftQuery.data?.blueSideTeam ?? 1;
        if (!vd) return "Team 2";
        return bst === 1 ? vd.redTeamName : vd.blueTeamName;
    };

    const sideNameClasses = (side: "blue" | "red") => {
        return side === "blue" ? "text-blue-400" : "text-red-400";
    };

    const sideTeamBorderColor = (side: "blue" | "red") => {
        const blueSideTeam =
            versusState().blueSideTeam ?? draftQuery.data?.blueSideTeam ?? 1;
        if (side === "blue") {
            return blueSideTeam === 1
                ? "border-darius-crimson/30"
                : "border-darius-purple-bright/30";
        }
        return blueSideTeam === 1
            ? "border-darius-purple-bright/30"
            : "border-darius-crimson/30";
    };

    // Compute restricted champions for Fearless/Ironman modes (game-based restrictions only)
    const restrictedChampions = createMemo(() => {
        const vd = versusDraftQuery.data;
        const d = draftQuery.data;
        if (!vd || !d) return [];
        return getRestrictedChampions(
            vd.type || "standard",
            vd.Drafts || [],
            d.seriesIndex ?? 0
        );
    });

    // Compute restricted champions by game for Restricted tab display
    const restrictedByGame = createMemo(() => {
        const vd = versusDraftQuery.data;
        const d = draftQuery.data;
        if (!vd || !d) return [];
        return getRestrictedChampionsByGame(
            vd.type || "standard",
            vd.Drafts || [],
            d.seriesIndex ?? 0
        );
    });

    const restrictionGroups = createMemo(() =>
        restrictedByGame().map(
            (game): RestrictionGroup => ({
                label: `Game ${game.gameNumber}`,
                colorIndex: game.gameNumber,
                blueBans: game.blueBans,
                redBans: game.redBans,
                bluePicks: game.bluePicks,
                redPicks: game.redPicks
            })
        )
    );

    const restrictedChampionMap = createMemo(() => {
        const map = new Map<string, RestrictionMapEntry>();
        for (const game of restrictedByGame()) {
            const entries: [string[], number][] = [
                [game.blueBans, 0],
                [game.redBans, 5],
                [game.bluePicks, 10],
                [game.redPicks, 15]
            ];
            for (const [arr, offset] of entries) {
                arr.forEach((id, i) => {
                    if (id && id !== "")
                        map.set(id, {
                            label: `Game ${game.gameNumber}`,
                            colorIndex: game.gameNumber,
                            pickIndex: offset + i
                        });
                });
            }
        }
        return map;
    });

    // Get the next game in the series (if any)
    const nextGame = createMemo(() => {
        const vd = versusDraftQuery.data;
        const d = draftQuery.data;
        if (!vd || !d || !vd.Drafts) return null;

        const currentIndex = d.seriesIndex ?? 0;
        const nextIndex = currentIndex + 1;

        // No next game if we're at the end of the series
        if (nextIndex >= vd.length) return null;

        // Find the next game by seriesIndex
        return vd.Drafts.find((game) => game.seriesIndex === nextIndex) || null;
    });

    // Check if the current pick slot has a pending champion selected
    const hasPendingPick = (): boolean => {
        const state = versusState();
        const effectiveOrder = getEffectivePickOrder(state.firstPick || "blue");
        if (state.completed || state.currentPickIndex >= effectiveOrder.length)
            return false;
        const picks = draftQuery.data?.picks || [];
        const picksIndex = getPicksArrayIndex(
            state.currentPickIndex,
            versusState().firstPick || "blue"
        );
        return !!(picks[picksIndex] && picks[picksIndex] !== "");
    };

    // Get the current pending champion (for highlighting in the grid)
    const getCurrentPendingChampion = () => {
        const state = versusState();
        const effectiveOrder = getEffectivePickOrder(state.firstPick || "blue");
        if (state.completed || state.currentPickIndex >= effectiveOrder.length)
            return null;
        const picks = draftQuery.data?.picks || [];
        const picksIndex = getPicksArrayIndex(
            state.currentPickIndex,
            versusState().firstPick || "blue"
        );
        return picks[picksIndex] || null;
    };

    const showReadyIndicators = createMemo(() => {
        const completed = hasSynced()
            ? versusState().completed
            : (draftQuery.data?.completed ?? false);
        return !draftStarted() && !completed;
    });

    // Register draft callbacks with workflow context for FlowPanel controls
    createEffect(() => {
        const callbacks: DraftCallbacks = {
            handlePause,
            handleReady,
            handleUnready,
            handleLockIn,
            isMyTurn,
            hasPendingPick,
            draftStarted,
            gameSettingsLocked: () =>
                gameSettingsLocked({
                    synced: hasSynced(),
                    completed: versusState().completed,
                    timerStartedAt: versusState().timerStartedAt,
                    currentPickIndex: versusState().currentPickIndex
                }),
            handleRequestPickChange,
            handleApprovePickChange,
            handleRejectPickChange,
            pendingPickChangeRequest
        };
        registerDraftCallbacks(callbacks);

        onCleanup(() => {
            unregisterDraftCallbacks();
        });
    });

    return (
        <>
            <Title>Draft - First Pick</Title>
            <Show
                when={!versusDraftQuery.isPending && !draftQuery.isPending}
                fallback={<div class="p-8">Loading...</div>}
            >
                <Show when={versusDraftQuery.data && draftQuery.data}>
                    <div class="flex h-full min-w-0 flex-1 flex-col bg-darius-bg">
                        {/* Main Content */}
                        <div class="flex flex-1 overflow-hidden">
                            {/* Drafts Display - now takes full remaining width */}
                            <div class="flex min-w-0 flex-1 flex-col p-6">
                                {/* Team Names */}
                                <div class="mb-4 flex items-center">
                                    {/* Blue Team */}
                                    <div class="flex min-w-0 flex-1 flex-col items-start gap-1">
                                        <div class="h-5">
                                            <Show
                                                when={
                                                    (versusState().firstPick ||
                                                        "blue") === "blue"
                                                }
                                            >
                                                <span class="rounded border border-amber-500/30 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-400">
                                                    1st Pick
                                                </span>
                                            </Show>
                                        </div>
                                        <div class="flex flex-wrap items-center gap-2">
                                            <div
                                                class={`text-xl font-bold ${sideNameClasses("blue")}`}
                                            >
                                                {blueSideTeamName()}
                                            </div>
                                        </div>
                                        <Show when={showReadyIndicators()}>
                                            <div
                                                class={`flex items-center gap-2 rounded px-3 py-1 text-xs font-semibold uppercase tracking-wider transition-all duration-300 ${
                                                    versusState().readyStatus.blue
                                                        ? "border border-emerald-500/50 bg-emerald-500/20 text-emerald-400 shadow-[0_0_12px_rgba(16,185,129,0.3)]"
                                                        : "border border-darius-border/50 bg-darius-card-hover/50 text-darius-text-secondary"
                                                }`}
                                            >
                                                <div
                                                    class={`h-2 w-2 rounded-full transition-all duration-300 ${
                                                        versusState().readyStatus.blue
                                                            ? "animate-pulse bg-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.6)]"
                                                            : "bg-darius-disabled"
                                                    }`}
                                                />
                                                <span>
                                                    {versusState().readyStatus.blue
                                                        ? "Ready"
                                                        : "Not Ready"}
                                                </span>
                                            </div>
                                        </Show>
                                    </div>
                                    <div class="flex flex-col items-center gap-1">
                                        <span
                                            class={`rounded bg-darius-card-hover px-2 py-0.5 text-xs font-semibold ${gameTextColors[(draftQuery.data?.seriesIndex ?? 0) + 1] ?? "text-darius-text-secondary"}`}
                                        >
                                            Game {(draftQuery.data?.seriesIndex ?? 0) + 1}
                                        </span>
                                        <span class="text-darius-text-secondary">vs</span>
                                        <Show
                                            when={!versusState().completed}
                                            fallback={
                                                <Show when={nextGame()}>
                                                    <button
                                                        onClick={() =>
                                                            navigate(
                                                                `/versus/${params.id}/draft/${nextGame()?.id ?? ""}`
                                                            )
                                                        }
                                                        class="group mt-1 flex items-center gap-2 text-darius-crimson text-darius-crimson transition-colors"
                                                    >
                                                        <span class="text-sm font-medium">
                                                            Next Game
                                                        </span>
                                                        <span class="transition-transform group-hover:translate-x-1">
                                                            →
                                                        </span>
                                                    </button>
                                                </Show>
                                            }
                                        >
                                            <VersusTimer
                                                timerStartedAt={
                                                    versusState().timerStartedAt
                                                }
                                                duration={30}
                                                isPaused={versusState().isPaused}
                                            />
                                        </Show>
                                    </div>
                                    {/* Red Team */}
                                    <div class="flex min-w-0 flex-1 flex-col items-end gap-1">
                                        <div class="h-5">
                                            <Show
                                                when={
                                                    (versusState().firstPick ||
                                                        "blue") === "red"
                                                }
                                            >
                                                <span class="rounded border border-amber-500/30 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-400">
                                                    1st Pick
                                                </span>
                                            </Show>
                                        </div>
                                        <div class="flex flex-wrap items-center gap-2">
                                            <div
                                                class={`text-xl font-bold ${sideNameClasses("red")}`}
                                            >
                                                {redSideTeamName()}
                                            </div>
                                        </div>
                                        <Show when={showReadyIndicators()}>
                                            <div
                                                class={`flex items-center gap-2 rounded px-3 py-1 text-xs font-semibold uppercase tracking-wider transition-all duration-300 ${
                                                    versusState().readyStatus.red
                                                        ? "border border-emerald-500/50 bg-emerald-500/20 text-emerald-400 shadow-[0_0_12px_rgba(16,185,129,0.3)]"
                                                        : "border border-darius-border/50 bg-darius-card-hover/50 text-darius-text-secondary"
                                                }`}
                                            >
                                                <div
                                                    class={`h-2 w-2 rounded-full transition-all duration-300 ${
                                                        versusState().readyStatus.red
                                                            ? "animate-pulse bg-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.6)]"
                                                            : "bg-darius-disabled"
                                                    }`}
                                                />
                                                <span>
                                                    {versusState().readyStatus.red
                                                        ? "Ready"
                                                        : "Not Ready"}
                                                </span>
                                            </div>
                                        </Show>
                                    </div>
                                </div>

                                {/* Bans */}
                                <div class="mb-6 mt-2">
                                    <div class="flex justify-between gap-[clamp(1rem,5vw,6rem)]">
                                        <div class="flex min-w-0 flex-1 gap-2">
                                            <For each={getTeamBans("blue")}>
                                                {(ban, index) => (
                                                    <div
                                                        class={`relative aspect-square flex-1 overflow-hidden rounded border-2 bg-darius-card transition-all ${
                                                            isBanActive("blue", index())
                                                                ? "animate-pulse border-darius-crimson ring-4 ring-darius-crimson/50"
                                                                : sideTeamBorderColor(
                                                                      "blue"
                                                                  )
                                                        }`}
                                                    >
                                                        <Show when={resolveChampion(ban)}>
                                                            {(champion) => (
                                                                <img
                                                                    src={champion().img}
                                                                    alt=""
                                                                    class="h-full w-full object-cover"
                                                                />
                                                            )}
                                                        </Show>
                                                        <Show when={ban && ban !== ""}>
                                                            <div class="absolute inset-0 flex items-center justify-center">
                                                                <div class="h-[100%] w-1 -rotate-45 bg-darius-text-primary/60" />
                                                            </div>
                                                        </Show>
                                                    </div>
                                                )}
                                            </For>
                                        </div>
                                        <div class="flex min-w-0 flex-1 gap-2">
                                            <For each={getTeamBans("red")}>
                                                {(ban, index) => (
                                                    <div
                                                        class={`relative aspect-square flex-1 overflow-hidden rounded border-2 bg-darius-card transition-all ${
                                                            isBanActive("red", index())
                                                                ? "animate-pulse border-darius-crimson ring-4 ring-darius-crimson/50"
                                                                : sideTeamBorderColor(
                                                                      "red"
                                                                  )
                                                        }`}
                                                    >
                                                        <Show when={resolveChampion(ban)}>
                                                            {(champion) => (
                                                                <img
                                                                    src={champion().img}
                                                                    alt=""
                                                                    class="h-full w-full object-cover"
                                                                />
                                                            )}
                                                        </Show>
                                                        <Show when={ban && ban !== ""}>
                                                            <div class="absolute inset-0 flex items-center justify-center">
                                                                <div class="h-[100%] w-1 -rotate-45 bg-darius-text-primary/60" />
                                                            </div>
                                                        </Show>
                                                    </div>
                                                )}
                                            </For>
                                        </div>
                                    </div>
                                </div>

                                {/* Picks */}
                                <div class="mb-6 flex min-h-0 flex-1 gap-[clamp(1rem,4vw,6rem)]">
                                    {/* Blue Picks */}
                                    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
                                        <div class="flex min-h-0 flex-1 flex-col gap-2">
                                            <For each={getTeamPicks("blue")}>
                                                {(pick, index) => (
                                                    <div
                                                        class={`relative min-h-0 flex-1 overflow-hidden rounded border-2 bg-darius-bg transition-all ${
                                                            isPickActive("blue", index())
                                                                ? "animate-pulse border-darius-crimson ring-4 ring-darius-crimson/50"
                                                                : sideTeamBorderColor(
                                                                      "blue"
                                                                  )
                                                        } ${isSlotAnimating("blue", "pick", index()) ? "animate-pop" : ""}`}
                                                    >
                                                        <Show
                                                            when={resolveChampion(pick)}
                                                        >
                                                            {(champion) => (
                                                                <>
                                                                    <img
                                                                        src={getSplashUrl(
                                                                            champion()
                                                                                .name
                                                                        )}
                                                                        alt={
                                                                            champion()
                                                                                .name
                                                                        }
                                                                        class="h-full w-full -translate-x-[15%] scale-[1.25] object-cover object-[center_25%]"
                                                                    />
                                                                    <div class="absolute inset-0 bg-gradient-to-r from-transparent via-transparent via-50% to-black" />
                                                                    <span class="absolute bottom-2 right-3 text-lg font-semibold tracking-wide text-darius-text-primary drop-shadow-lg">
                                                                        {champion().name}
                                                                    </span>
                                                                </>
                                                            )}
                                                        </Show>
                                                    </div>
                                                )}
                                            </For>
                                        </div>
                                    </div>

                                    {/* Red Picks */}
                                    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
                                        <div class="flex min-h-0 flex-1 flex-col gap-2">
                                            <For each={getTeamPicks("red")}>
                                                {(pick, index) => (
                                                    <div
                                                        class={`relative min-h-0 flex-1 overflow-hidden rounded border-2 bg-darius-bg transition-all ${
                                                            isPickActive("red", index())
                                                                ? "animate-pulse border-darius-crimson ring-4 ring-darius-crimson/50"
                                                                : sideTeamBorderColor(
                                                                      "red"
                                                                  )
                                                        } ${isSlotAnimating("red", "pick", index()) ? "animate-pop" : ""}`}
                                                    >
                                                        <Show
                                                            when={resolveChampion(pick)}
                                                        >
                                                            {(champion) => (
                                                                <>
                                                                    <img
                                                                        src={getSplashUrl(
                                                                            champion()
                                                                                .name
                                                                        )}
                                                                        alt={
                                                                            champion()
                                                                                .name
                                                                        }
                                                                        class="h-full w-full translate-x-[15%] scale-[1.25] object-cover object-[center_25%]"
                                                                    />
                                                                    <div class="absolute inset-0 bg-gradient-to-l from-transparent via-transparent via-50% to-black" />
                                                                    <span class="absolute bottom-2 left-3 text-lg font-semibold tracking-wide text-darius-text-primary drop-shadow-lg">
                                                                        {champion().name}
                                                                    </span>
                                                                </>
                                                            )}
                                                        </Show>
                                                    </div>
                                                )}
                                            </For>
                                        </div>
                                    </div>
                                </div>

                                {/* Ready/Lock In Button or Resume Button */}
                                <Show when={!versusState().completed}>
                                    <div class="flex justify-center">
                                        <Show
                                            when={
                                                versusState().isPaused &&
                                                draftStarted() &&
                                                !isSpectator()
                                            }
                                            fallback={
                                                <ReadyButton
                                                    isReady={
                                                        myEffectiveSide() === "blue"
                                                            ? versusState().readyStatus
                                                                  .blue
                                                            : versusState().readyStatus
                                                                  .red
                                                    }
                                                    opponentReady={
                                                        myEffectiveSide() === "blue"
                                                            ? versusState().readyStatus
                                                                  .red
                                                            : versusState().readyStatus
                                                                  .blue
                                                    }
                                                    draftStarted={draftStarted()}
                                                    isSpectator={isSpectator()}
                                                    onReady={handleReady}
                                                    onUnready={handleUnready}
                                                    onLockIn={handleLockIn}
                                                    disabled={
                                                        !isMyTurn() ||
                                                        !hasPendingPick() ||
                                                        versusState().isPaused
                                                    }
                                                />
                                            }
                                        >
                                            <button
                                                onClick={handlePause}
                                                class="w-52 rounded-lg border-2 border-darius-crimson/60 bg-darius-crimson/15 py-4 text-center text-[0.95rem] font-bold uppercase tracking-wider text-darius-crimson transition-all duration-300 ease-out hover:scale-105 hover:bg-darius-crimson/25 active:scale-95"
                                            >
                                                Resume Draft
                                            </button>
                                        </Show>
                                    </div>
                                </Show>
                            </div>

                            {/* Champion Panel */}
                            <ChampionPanel
                                restrictionGroups={restrictionGroups}
                                restrictedChampions={restrictedChampions}
                                restrictedChampionMap={restrictedChampionMap}
                                disabledChampions={() =>
                                    versusDraftQuery.data?.disabledChampions ?? []
                                }
                                draft={() => draftQuery.data}
                                showBansInRestrictions={() =>
                                    versusDraftQuery.data?.type === "ironman"
                                }
                                isMyTurn={isMyTurn}
                                isPaused={() => versusState().isPaused}
                                getCurrentPendingChampion={getCurrentPendingChampion}
                                onChampionSelect={handleChampionSelect}
                                keyboardControls={user()?.keyboard_controls ?? false}
                            />
                        </div>

                        {/* Modals */}
                        <PauseRequestModal
                            isOpen={showPauseRequest()}
                            requestType={pauseRequestType()}
                            requestingTeam={pauseRequestTeam()}
                            blueSideTeam={
                                versusState().blueSideTeam ??
                                draftQuery.data?.blueSideTeam ??
                                1
                            }
                            blueTeamName={versusDraftQuery.data?.blueTeamName ?? ""}
                            redTeamName={versusDraftQuery.data?.redTeamName ?? ""}
                            onApprove={handleApproveRequest}
                            onReject={handleRejectRequest}
                            onClose={() => setShowPauseRequest(false)}
                        />

                        {/* Resume Countdown Overlay */}
                        <Show when={isCountingDown()}>
                            <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70">
                                <div class="text-center">
                                    <div class="mb-4 animate-pulse text-9xl font-bold text-darius-crimson">
                                        {countdownValue()}
                                    </div>
                                    <p class="text-2xl font-semibold text-darius-text-secondary">
                                        Resuming...
                                    </p>
                                </div>
                            </div>
                        </Show>
                    </div>
                </Show>
            </Show>
        </>
    );
};

export default VersusDraftView;
