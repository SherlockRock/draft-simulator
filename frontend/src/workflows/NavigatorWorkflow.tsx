import {
    Component,
    createSignal,
    createEffect,
    createMemo,
    onCleanup,
    untrack,
    batch,
    JSX
} from "solid-js";
import { RouteSectionProps, useLocation, useParams } from "@solidjs/router";
import { z } from "zod";
import toast from "solid-toast";
import {
    NAVIGATOR_JOIN_ERROR_CODES,
    NavigatorErrorPayloadSchema,
    TeamPoolSchema,
    type TeamPool
} from "@draft-sim/shared-types";
import {
    NavigatorEventData,
    NavigatorScenario,
    NavigatorSessionState,
    NavigatorSnapshotData,
    NavigatorTreeNode,
    NavigatorWorkflowContext,
    NavigatorWorkflowContextValue
} from "../contexts/NavigatorContext";
import {
    NavigatorSocketProvider,
    useNavigatorSocket
} from "../providers/NavigatorSocketProvider";
import { draftEventsToState } from "../utils/draftEventsToState";
import {
    pathStepsToNodeKeyPath,
    eventsToConfirmedTurns,
    extendSpineOptimistic,
    includeConfirmedDraftStateForScenarios,
    mergeEngineTree,
    pruneInvalidProjection,
    remapScenariosSpine,
    spineNodeCount,
    synthesizeFullTree
} from "../utils/treeReconcile";
import type { ReconcilePriority } from "../utils/treeReconcile";
import { validateSocketEvent } from "../utils/socketValidation";
import { hashNavigatorEvents, makeCacheKey } from "../utils/navigatorEventHash";
import { TURN_SEQUENCE } from "../utils/turnSequence";
import {
    NavigatorEngineHeartbeatSchema,
    deriveIsComputing,
    eventListChanged,
    heartbeatMatchesState,
    isFailedComputeUpdate,
    partialMatchesState,
    shouldCacheSnapshot,
    type LiveHeartbeat
} from "../utils/navigatorProgress";
import {
    NavigatorTreeNodeSchema,
    NavigatorWeightedAssignmentSchema
} from "../utils/navigatorTreeSchema";
import { Socket } from "socket.io-client";

const NavigatorDraftDataSchema = z.object({
    id: z.string(),
    session_id: z.string(),
    game_number: z.number(),
    status: z.enum(["active", "completed"]),
    our_side_override: z.enum(["blue", "red"]).nullable(),
    draft_id: z.string().nullable()
});

const NavigatorSessionDataSchema = z.object({
    id: z.string(),
    name: z.string().nullable(),
    user_id: z.string(),
    our_side: z.enum(["blue", "red"]),
    blue_pool: TeamPoolSchema,
    red_pool: TeamPoolSchema,
    opponent_pool: z.array(z.string()).nullable(),
    draft_mode: z.enum(["standard", "fearless", "ironman"]),
    series_length: z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(7)]),
    side_swap_mode: z.enum(["auto", "manual"]),
    status: z.enum(["setup", "active", "completed"]),
    config_version: z.number(),
    NavigatorDrafts: z.array(NavigatorDraftDataSchema).optional(),
    createdAt: z.string(),
    updatedAt: z.string()
});

const NavigatorEventDataSchema = z.object({
    id: z.string(),
    navigator_draft_id: z.string(),
    event_type: z.enum(["ban", "pick", "what_if_pick", "what_if_ban", "engine_result"]),
    slot: z.number(),
    side: z.enum(["blue", "red"]),
    champion_id: z.string(),
    user_injected: z.boolean(),
    createdAt: z.string()
});

const NavigatorScenarioSchema: z.ZodType<NavigatorScenario> = z.object({
    name: z.string(),
    scores: z.object({
        composite: z.number(),
        compStrength: z.number(),
        informationValue: z.number()
    }),
    description: z.string(),
    bluePicks: z.array(z.string()),
    redPicks: z.array(z.string()),
    blueBans: z.array(z.string()),
    redBans: z.array(z.string()),
    blueLikelyAssignments: z.array(NavigatorWeightedAssignmentSchema),
    redLikelyAssignments: z.array(NavigatorWeightedAssignmentSchema),
    treePath: z.array(
        z.object({
            slot: z.number().int().nonnegative(),
            championIds: z.array(z.string())
        })
    ),
    perspective: z.enum(["robust", "likely", "off_profile"]),
    indicators: z.array(z.string())
});

const NavigatorSnapshotDataSchema = z.object({
    source: z.enum(["persisted", "cache", "partial"]),
    id: z.string().nullable(),
    navigator_draft_id: z.string(),
    after_event_id: z.string().nullable(),
    tree: NavigatorTreeNodeSchema,
    scenarios: z.array(NavigatorScenarioSchema),
    meta: z
        .object({
            nodesEvaluated: z.number(),
            computeTimeMs: z.number(),
            pruningRate: z.number(),
            depthReached: z.number(),
            transpositionsFound: z.number(),
            inProgress: z.boolean().optional(),
            depthInProgress: z.number().optional(),
            budgetHit: z.boolean().optional()
        })
        .nullable(),
    createdAt: z.string().nullable()
});

const NavigatorCompletedGameSchema = z.object({
    draft: NavigatorDraftDataSchema,
    events: z.array(NavigatorEventDataSchema),
    snapshot: NavigatorSnapshotDataSchema.nullable()
});

const NavigatorJoinResponseSchema = z.object({
    success: z.boolean(),
    // Echoed from the join request; absent from servers that predate them.
    sessionId: z.string().optional(),
    joinId: z.string().optional(),
    session: NavigatorSessionDataSchema.nullable().optional(),
    draft: NavigatorDraftDataSchema.nullable().optional(),
    events: z.array(NavigatorEventDataSchema).optional(),
    snapshot: NavigatorSnapshotDataSchema.nullable().optional(),
    completedGames: z.array(NavigatorCompletedGameSchema).optional()
});

const NavigatorDraftUpdateSchema = z.object({
    session: NavigatorSessionDataSchema.optional(),
    draft: NavigatorDraftDataSchema.nullable().optional(),
    events: z.array(NavigatorEventDataSchema).optional(),
    snapshot: NavigatorSnapshotDataSchema.nullable().optional(),
    // Set only on the server's reply to this client's own rejected pick, ban
    // or undo: `events` is the authoritative history of `draft`.
    resync: z.literal(true).optional()
});

// Session ids are UUIDs; a route may spell one in another case than the server.
const normalizeSessionId = (id: string) => id.toLowerCase();

const initialNavigatorState = (): NavigatorSessionState => ({
    session: null,
    draft: null,
    events: [],
    snapshot: null,
    completedGames: [],
    connected: false,
    error: null
});

const NavigatorWorkflow: Component<RouteSectionProps> = (props) => {
    return (
        <NavigatorSocketProvider>
            <NavigatorWorkflowInner>{props.children}</NavigatorWorkflowInner>
        </NavigatorSocketProvider>
    );
};

const NavigatorWorkflowInner: Component<{ children?: JSX.Element }> = (props) => {
    const params = useParams();
    const location = useLocation();
    const {
        socket: socketAccessor,
        connectionStatus: connectionStatusAccessor,
        justReconnected,
        clearReconnected
    } = useNavigatorSocket();

    const [navigatorContext, setNavigatorContext] = createSignal<NavigatorSessionState>(
        initialNavigatorState()
    );
    // The join in flight. Its `joinId` is echoed by the server, so an answer to
    // an earlier join (a route change raced it) is told apart and dropped.
    // Session ids here are normalized (normalizeSessionId).
    const [pendingJoin, setPendingJoin] = createSignal<{
        sessionId: string;
        joinId: string;
        socket: Socket;
    } | null>(null);
    let joinCounter = 0;
    // The session the server holds this socket in, set by a successful join. A
    // dropped connection or a new socket (user switch) loses the room, so both
    // clear it and the auto-join effect joins again, once.
    const [joinedOn, setJoinedOn] = createSignal<{
        sessionId: string;
        socket: Socket;
    } | null>(null);
    // A join the server refused. Never retried on its own: a reconnect, a new
    // socket or a route change clears it, and a `retryable` (transient) failure
    // can also be retried by hand (retryJoin).
    const [failedJoin, setFailedJoin] = createSignal<{
        sessionId: string;
        socket: Socket;
        reason: string;
        retryable: boolean;
    } | null>(null);
    const [currentSocket, setCurrentSocket] = createSignal<Socket | undefined>(undefined);
    const [currentSessionId, setCurrentSessionId] = createSignal<string | null>(null);
    const [selectedScenarioIndex, setSelectedScenarioIndex] = createSignal<number | null>(
        null
    );

    // Auto-select scenarios[0] (Robust) when a snapshot arrives with scenarios
    // but no current selection. Keyed on a composite (source + id-or-after_event_id)
    // so partial/cache snapshots — whose id is null — still trigger the effect.
    // (Pre-PR1: id was a magic string "partial"/"cache"/UUID and the effect
    // triggered on string change. Post-PR1: id is null for partial/cache; we key
    // on source plus a content-fingerprint instead.)
    //
    // Effect ordering: snapshot-update events run remapSelectedScenarioIndex
    // synchronously inside the handler, so this effect always sees post-remap
    // selection state. The "only set when null" guard preserves user clicks
    // (and remap's name-match results) across recomputes.
    const currentSnapshotKey = createMemo(() => {
        const snap = navigatorContext().snapshot;
        if (!snap) return null;
        return `${snap.source}:${snap.id ?? snap.after_event_id ?? ""}`;
    });
    createEffect(() => {
        const key = currentSnapshotKey();
        if (key === null) return;
        const scenarios = navigatorContext().snapshot?.scenarios ?? [];
        if (scenarios.length === 0) return;
        if (selectedScenarioIndex() === null) {
            setSelectedScenarioIndex(0);
        }
    });
    const [syntheticTreeSignal, setSyntheticTreeSignal] =
        createSignal<NavigatorTreeNode | null>(null);
    const [lastEventIdSeen, setLastEventIdSeen] = createSignal<string | null>(null);
    const [engineHeartbeat, setEngineHeartbeat] = createSignal<LiveHeartbeat | null>(
        null
    );
    // Target note D10 item 2: the latest event id whose compute ended without a
    // result (the backend's explicit `snapshot: null`). Keyed by event id so it
    // applies to that state only; cleared by any event/draft change, by a
    // heartbeat (a new compute is running) and by a cache hit.
    const [computeFailedFor, setComputeFailedFor] = createSignal<string | null>(null);
    const [viewingGameNumber, setViewingGameNumberSignal] = createSignal<number | null>(
        null
    );

    interface CachedResult {
        tree: NavigatorTreeNode;
        scenarios: NavigatorScenario[];
        syntheticTree: NavigatorTreeNode | null;
        timestamp: number;
    }

    const snapshotCache = new Map<string, CachedResult>();

    const writeCacheEntry = (
        configVersion: number,
        events: NavigatorEventData[],
        tree: NavigatorTreeNode,
        scenarios: NavigatorScenario[],
        synthetic: NavigatorTreeNode | null
    ) => {
        const key = makeCacheKey(configVersion, hashNavigatorEvents(events));
        snapshotCache.set(key, {
            tree,
            scenarios,
            syntheticTree: synthetic,
            timestamp: Date.now()
        });
    };

    const applyCacheEntry = (entry: CachedResult, nextEvents: NavigatorEventData[]) => {
        const finalSnapshot: NavigatorSessionState["snapshot"] = {
            source: "cache",
            id: null,
            navigator_draft_id:
                untrack(navigatorContext).snapshot?.navigator_draft_id ?? "",
            after_event_id:
                nextEvents.length > 0 ? nextEvents[nextEvents.length - 1].id : null,
            tree: entry.tree,
            scenarios: entry.scenarios,
            meta: null,
            createdAt: new Date().toISOString()
        };
        batch(() => {
            setSyntheticTreeSignal(entry.syntheticTree);
            setNavigatorContext((p) => ({
                ...p,
                events: nextEvents,
                snapshot: finalSnapshot,
                error: null
            }));
            setLastEventIdSeen(
                nextEvents.length > 0 ? nextEvents[nextEvents.length - 1].id : null
            );
            setEngineHeartbeat(null);
            setComputeFailedFor(null);
        });
        console.log("[nav] cache hit — restored prior snapshot from local cache");
    };

    const currentLatestEventId = () => {
        const events = navigatorContext().events;
        return (
            lastEventIdSeen() ?? (events.length > 0 ? events[events.length - 1].id : null)
        );
    };

    const computeFailed = createMemo(() => {
        const failedFor = computeFailedFor();
        return failedFor !== null && failedFor === currentLatestEventId();
    });

    const isComputing = createMemo(() => {
        const ctx = navigatorContext();
        return deriveIsComputing({
            eventCount: ctx.events.length,
            latestEventId: currentLatestEventId(),
            snapshot: ctx.snapshot,
            hasLiveHeartbeat: engineHeartbeat() !== null,
            computeFailed: computeFailed(),
            draftComplete: ctx.draft?.status === "completed"
        });
    });

    let socketWithListeners: Socket | undefined = undefined;
    let lastSeenSocket: Socket | undefined = undefined;

    const routeSessionId = () =>
        params.sessionId ? normalizeSessionId(params.sessionId) : null;

    const getActiveSessionId = () =>
        navigatorContext().session?.id ?? params.sessionId ?? null;

    // Everything scoped to one user's view of one session. The snapshot cache
    // is keyed only by config version and event tuples, so it must go too, or
    // another session's analysis is served for the same picks.
    const resetNavigatorContext = () => {
        batch(() => {
            setSyntheticTreeSignal(null);
            setLastEventIdSeen(null);
            setEngineHeartbeat(null);
            setComputeFailedFor(null);
            setSelectedScenarioIndex(null);
            setViewingGameNumberSignal(null);
            setNavigatorContext(initialNavigatorState());
        });
        snapshotCache.clear();
    };

    const joinSession = (requestedId: string) => {
        const sessionId = normalizeSessionId(requestedId);
        const sock = untrack(currentSocket);
        if (!sock || !sock.connected) {
            return;
        }
        // One join per session per connection.
        const pending = untrack(pendingJoin);
        if (pending && pending.sessionId === sessionId && pending.socket === sock) {
            return;
        }
        const joined = untrack(joinedOn);
        if (joined && joined.sessionId === sessionId && joined.socket === sock) {
            return;
        }

        joinCounter += 1;
        const joinId = String(joinCounter);
        setPendingJoin({ sessionId, joinId, socket: sock });
        sock.emit("navigatorJoin", { sessionId, joinId });
    };

    // Whether a join answer is for the join in flight. With an echoed joinId
    // that is exact; without one (an older server) it falls back to the
    // session id, which still drops an answer for a session the route left.
    const answersPendingJoin = (echo: { joinId?: string; sessionId?: string }) => {
        const pending = untrack(pendingJoin);
        if (!pending) return false;
        if (echo.joinId !== undefined) return echo.joinId === pending.joinId;
        return (
            echo.sessionId !== undefined &&
            normalizeSessionId(echo.sessionId) === pending.sessionId
        );
    };

    // The join in flight failed. Its session's data (possibly from before a
    // reconnect) is no longer live, so the view shows the error instead.
    const failPendingJoin = (reason: string, retryable: boolean) => {
        const pending = untrack(pendingJoin);
        if (!pending) return;
        batch(() => {
            resetNavigatorContext();
            setNavigatorContext((prev) => ({ ...prev, error: reason }));
            setFailedJoin({
                sessionId: pending.sessionId,
                socket: pending.socket,
                reason,
                retryable
            });
            setPendingJoin(null);
        });
        toast.error(reason);
    };

    const joinError = createMemo(() => {
        const failed = failedJoin();
        if (
            !failed ||
            failed.socket !== currentSocket() ||
            failed.sessionId !== routeSessionId()
        ) {
            return null;
        }
        return { reason: failed.reason, retryable: failed.retryable };
    });

    // Clearing a transient failure lets the auto-join effect join again.
    const retryJoin = () => {
        if (untrack(joinError)?.retryable) {
            setFailedJoin(null);
        }
    };

    const clearJoinState = () => {
        setPendingJoin(null);
        setJoinedOn(null);
        setFailedJoin(null);
    };

    const leaveSession = () => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();

        if (sock && sessionId) {
            sock.emit("navigatorLeave", { sessionId });
        }

        clearJoinState();
        resetNavigatorContext();
    };

    const handleJoinResponse = (rawData: unknown) => {
        const response = validateSocketEvent(
            "navigatorJoinResponse",
            rawData,
            NavigatorJoinResponseSchema
        );
        if (!response) return;

        if (
            !answersPendingJoin({
                joinId: response.joinId,
                sessionId: response.sessionId ?? response.session?.id
            })
        ) {
            // A late answer to an earlier join: the route has moved on.
            return;
        }

        if (!response.success || !response.session) {
            failPendingJoin("Failed to join navigator session", true);
            return;
        }

        const confirmedTurns = eventsToConfirmedTurns(response.events ?? []);
        const draftState = draftEventsToState(response.events ?? []);
        const scenarios = response.snapshot
            ? remapScenariosSpine(
                  includeConfirmedDraftStateForScenarios(
                      response.snapshot.scenarios,
                      draftState
                  ),
                  confirmedTurns
              )
            : [];
        const joinSynthetic = response.snapshot
            ? synthesizeFullTree(response.snapshot.tree, confirmedTurns)
            : null;
        const session = response.session;
        const snapshot = response.snapshot;
        const events = response.events ?? [];
        batch(() => {
            setNavigatorContext({
                session,
                draft: response.draft ?? null,
                events,
                snapshot: snapshot ? { ...snapshot, scenarios } : null,
                completedGames: response.completedGames ?? [],
                connected: true,
                error: null
            });
            setSyntheticTreeSignal(joinSynthetic);
            setLastEventIdSeen(events.length > 0 ? events[events.length - 1].id : null);
            const pending = untrack(pendingJoin);
            setJoinedOn(
                pending ? { sessionId: pending.sessionId, socket: pending.socket } : null
            );
            setFailedJoin(null);
            setPendingJoin(null);
        });
        if (
            response.snapshot &&
            response.session &&
            shouldCacheSnapshot(response.snapshot.source)
        ) {
            writeCacheEntry(
                response.session.config_version,
                response.events ?? [],
                response.snapshot.tree,
                scenarios,
                joinSynthetic
            );
        }
    };

    const handleDraftUpdate = (rawData: unknown) => {
        const data = validateSocketEvent(
            "navigatorDraftUpdate",
            rawData,
            NavigatorDraftUpdateSchema
        );
        if (!data) return;

        const activeSessionId = untrack(currentSessionId);
        const payloadSessionId = data.session?.id ?? data.draft?.session_id ?? null;

        if (
            activeSessionId &&
            payloadSessionId &&
            normalizeSessionId(payloadSessionId) !== activeSessionId
        ) {
            return;
        }

        const prev = untrack(navigatorContext);

        // Never go back to an earlier game: a late update for game N (a
        // rejection resync, or a recompute that finished after the next game
        // started) must not replace game N+1.
        if (
            data.draft &&
            prev.draft &&
            data.draft.session_id === prev.draft.session_id &&
            data.draft.game_number < prev.draft.game_number
        ) {
            return;
        }
        // A resync describes the draft the rejected submission was for; it
        // applies only while that is still the client's current draft.
        if (data.resync && (!data.draft || !prev.draft || data.draft.id !== prev.draft.id)) {
            return;
        }

        // Design § 7: drop a stale partial for a state the client has already
        // left — the current-state derivation mirrors handleEngineHeartbeat's
        // exactly so the two gates agree. Checked before anything else touches
        // state so a stale partial's `events` payload is dropped too (Important #1).
        if (data.snapshot) {
            const latestEventIdForGate =
                untrack(lastEventIdSeen) ??
                (prev.events.length > 0 ? prev.events[prev.events.length - 1].id : null);
            if (!partialMatchesState(data.snapshot, latestEventIdForGate)) {
                return;
            }
        }

        const incomingDraft = data.draft;
        if (
            incomingDraft &&
            prev.draft &&
            incomingDraft.id !== prev.draft.id &&
            (data.events ?? []).length === 0
        ) {
            setSyntheticTreeSignal(null);
            setLastEventIdSeen(null);
            // Snapshot cache is keyed by (config_version, event-tuple hash) and
            // has no draft/game scope. Without clearing it here, Game N+1's
            // first pick can hit Game N's cached snapshot (same hash, same
            // config_version) and paint a stale tree that mergeEngineTree
            // preserves as projection even after the server's correctly-
            // excluded snapshot arrives.
            snapshotCache.clear();
        }
        const prevEvents = prev.events;
        const currentSynthetic = untrack(syntheticTreeSignal);
        const prevSnapshot = prev.snapshot;
        // A resync is authoritative: it replaces the local history even when
        // it is shorter (the client missed undos) or diverges from it. When it
        // is not a plain extension of the local history, the optimistic tree
        // was built for events that no longer exist, so the tree is rebuilt
        // from the snapshot as on join instead of extended.
        const resyncReplaces =
            data.resync === true &&
            data.events !== undefined &&
            !(
                data.events.length >= prevEvents.length &&
                prevEvents.every((e, i) => data.events?.[i]?.id === e.id)
            );
        const prevSynthetic = resyncReplaces ? null : currentSynthetic;

        // An undo removes exactly ONE event and keeps the rest by id
        // (navigatorUndo destroys a single row); a next-game update changes the
        // draft. Anything else shorter — including a vacuously-"prefix" empty
        // list on the same draft — is the stale broadcast this guard defends
        // against. This NARROWS that defence, it does not remove it: the server's
        // version check covers only snapshot-carrying broadcasts. A `resync`
        // reply (this client's own rejected submission) is authoritative and
        // always replaces the list.
        const draftChanged = Boolean(
            incomingDraft && prev.draft && incomingDraft.id !== prev.draft.id
        );
        const isUndoOfPrev = (next: NavigatorEventData[]) =>
            next.length === prevEvents.length - 1 &&
            next.every((e, i) => prevEvents[i]?.id === e.id);
        const nextEvents =
            data.events === undefined
                ? prevEvents
                : data.resync === true ||
                    data.events.length >= prevEvents.length ||
                    draftChanged ||
                    isUndoOfPrev(data.events)
                  ? data.events
                  : prevEvents;
        const nextSnapshot = data.snapshot === undefined ? prevSnapshot : data.snapshot;

        const eventsChanged = nextEvents !== prevEvents;
        // Final review #2: array identity (`eventsChanged`) is true on every
        // partial (a freshly-parsed `events` array rides every
        // navigatorDraftUpdate), which would clear a live heartbeat on every
        // partial. The heartbeat clear below needs an actual change of the
        // event LIST instead; every other use of `eventsChanged` is unchanged.
        const eventListActuallyChanged = eventListChanged(prevEvents, nextEvents);
        // D10 item 2: an explicit `snapshot: null` on the same draft is the
        // backend's "compute failed" broadcast. `finalSnapshot` below keeps the
        // previous snapshot for it, so without this flag the state would read
        // "still computing" forever (no matching snapshot, live heartbeat kept).
        const failedCompute = isFailedComputeUpdate(data, draftChanged);
        const snapshotChanged =
            nextSnapshot !== prevSnapshot && nextSnapshot !== undefined;

        let nextSynthetic = prevSynthetic;

        const prevTurns = eventsToConfirmedTurns(prevEvents);
        const nextTurns = eventsToConfirmedTurns(nextEvents);

        if (eventsChanged && prevSynthetic) {
            const isPromote =
                prevTurns.length === nextTurns.length &&
                prevTurns.length > 0 &&
                prevTurns[prevTurns.length - 1].pairState === "pair-pending" &&
                nextTurns[nextTurns.length - 1].pairState === "pair-complete";

            if (isPromote && prevSnapshot) {
                // Pair-pending -> pair-complete transition. Rebuild the whole
                // synthetic tree from scratch using the last snapshot's engine
                // tree - simpler and less error-prone than threading a "promote"
                // code path through extendSpineOptimistic.
                nextSynthetic = synthesizeFullTree(prevSnapshot.tree, nextTurns);
            } else {
                const newTurns = nextTurns.slice(prevTurns.length);
                let working = prevSynthetic;
                let spineLength = spineNodeCount(prevTurns);
                for (const turn of newTurns) {
                    working = extendSpineOptimistic(working, turn, spineLength);
                    if (turn.pairState !== "pair-pending") spineLength += 1;
                }
                nextSynthetic = working;
            }
        }

        let nextScenarios = nextSnapshot?.scenarios ?? [];
        if (snapshotChanged && nextSnapshot) {
            const confirmedTurns = eventsToConfirmedTurns(nextEvents);
            const spineLength = spineNodeCount(confirmedTurns);
            const draftState = draftEventsToState(nextEvents);
            const priority = buildPriority(nextSynthetic, prevSnapshot, spineLength);
            const tailTurn = confirmedTurns.at(-1);
            const isPairPending = tailTurn?.pairState === "pair-pending";

            if (nextSynthetic) {
                if (isPairPending) {
                    // Skip mergeEngineTree: the engine's fresh tree is rooted
                    // at post-half-pair state with solo completion children
                    // that do not share identity with the filtered pair
                    // fanout. Still prune to remove any nodes referencing
                    // newly-used champions elsewhere in the draft.
                    nextSynthetic = pruneInvalidProjection(
                        nextSynthetic,
                        draftState,
                        spineLength
                    );
                } else {
                    const merged = mergeEngineTree(
                        nextSynthetic,
                        nextSnapshot.tree,
                        spineLength,
                        draftState,
                        priority,
                        5
                    );
                    nextSynthetic = pruneInvalidProjection(
                        merged,
                        draftState,
                        spineLength
                    );
                }
            } else {
                nextSynthetic = synthesizeFullTree(nextSnapshot.tree, confirmedTurns);
            }

            if (isPairPending && tailTurn && prevSnapshot && nextSynthetic) {
                // Engine currently returns a degenerate tree for pair-pending
                // root states (search.ts bails on turn.pairEnd), which makes
                // extractScenarios emit a single empty scenario. Until that
                // is fixed engine-side, preserve the previous snapshot's
                // scenarios filtered to those whose pair side includes the
                // just-clicked champion.
                //
                // Each preserved scenario's treePath is content-addressed
                // (post-remap), so it walks to the same nodes in the new
                // (filtered) fanout without index recomputation — the pair
                // step's `championIds` match the surviving pair node by
                // sorted-set equality.
                const enteredChamp = tailTurn.championIds[0];
                const side = tailTurn.side;
                const preTurnPicks =
                    (side === "blue"
                        ? draftState.bluePicks.length
                        : draftState.redPicks.length) - 1;

                const preserved: NavigatorScenario[] = [];
                for (const s of prevSnapshot.scenarios) {
                    const picks = side === "blue" ? s.bluePicks : s.redPicks;
                    const pairA = picks[preTurnPicks];
                    const pairB = picks[preTurnPicks + 1];
                    if (pairA === undefined || pairB === undefined) continue;
                    if (pairA !== enteredChamp && pairB !== enteredChamp) continue;
                    preserved.push(s);
                }

                nextScenarios = preserved;
            } else {
                nextScenarios = remapScenariosSpine(
                    includeConfirmedDraftStateForScenarios(
                        nextSnapshot.scenarios,
                        draftState
                    ),
                    confirmedTurns
                );
            }
        } else if (!prevSynthetic && nextSnapshot) {
            const confirmedTurns = eventsToConfirmedTurns(nextEvents);
            const draftState = draftEventsToState(nextEvents);
            nextSynthetic = synthesizeFullTree(nextSnapshot.tree, confirmedTurns);
            nextScenarios = remapScenariosSpine(
                includeConfirmedDraftStateForScenarios(
                    nextSnapshot.scenarios,
                    draftState
                ),
                confirmedTurns
            );
        }

        // Step 3d (execution ruling 2026-09-07): a next-game update carries
        // `snapshot: null` and the server runs no root compute for game ≥ 2, so
        // the previous game's snapshot must not survive the draft change —
        // with the synthetic tree already cleared it read as a false
        // "No legal completion" at 0 events. The archive keeps its own copy.
        const finalSnapshot = nextSnapshot
            ? { ...nextSnapshot, scenarios: nextScenarios }
            : draftChanged
              ? null
              : prevSnapshot;

        let nextCompletedGames = prev.completedGames;
        const prevDraft = prev.draft;
        const nextDraft = data.draft === undefined ? prev.draft : data.draft;
        if (
            prevDraft &&
            nextDraft &&
            prevDraft.id === nextDraft.id &&
            prevDraft.status !== "completed" &&
            nextDraft.status === "completed"
        ) {
            const archive = {
                draft: nextDraft,
                events: nextEvents,
                snapshot: finalSnapshot ?? null
            };
            nextCompletedGames = [...nextCompletedGames, archive];
        } else if (nextDraft && prevDraft && nextDraft.id !== prevDraft.id) {
            // Safety net: new game started before the completion update
            // arrived — archive the prior draft if it was completed.
            const alreadyArchived = nextCompletedGames.some(
                (c) => c.draft.id === prevDraft.id
            );
            if (!alreadyArchived && prevDraft.status === "completed") {
                nextCompletedGames = [
                    ...nextCompletedGames,
                    {
                        draft: prevDraft,
                        events: prev.events,
                        snapshot: prev.snapshot
                    }
                ];
            }
        }

        // Wrap final-snapshot state updates in `batch` so the synthetic-tree
        // swap and the authoritative snapshot install land in a single frame.
        batch(() => {
            if (nextSynthetic !== currentSynthetic) {
                setSyntheticTreeSignal(nextSynthetic);
            }
            // A final snapshot for this state ends the heartbeat; an events change
            // or a draft change invalidates any heartbeat for the old state.
            // Final review #2: gate on the event LIST actually changing, not
            // array identity — every partial gets a fresh `events` array.
            if (
                eventListActuallyChanged ||
                draftChanged ||
                failedCompute ||
                (finalSnapshot && finalSnapshot.meta?.inProgress !== true)
            ) {
                setEngineHeartbeat(null);
            }
            if (eventListActuallyChanged || draftChanged) {
                setComputeFailedFor(null);
            }
            if (failedCompute) {
                setComputeFailedFor(
                    nextEvents.length > 0 ? nextEvents[nextEvents.length - 1].id : null
                );
            }
            setNavigatorContext((p) => ({
                session: data.session ?? p.session,
                draft: data.draft === undefined ? p.draft : data.draft,
                events: nextEvents,
                snapshot: finalSnapshot ?? null,
                completedGames: nextCompletedGames,
                connected: true,
                error: null
            }));
            setLastEventIdSeen(
                nextEvents.length > 0 ? nextEvents[nextEvents.length - 1].id : null
            );
        });

        if (
            finalSnapshot &&
            shouldCacheSnapshot(finalSnapshot.source) &&
            (data.session ?? untrack(navigatorContext).session)
        ) {
            const sess = data.session ?? untrack(navigatorContext).session;
            if (sess) {
                writeCacheEntry(
                    sess.config_version,
                    nextEvents,
                    finalSnapshot.tree,
                    finalSnapshot.scenarios,
                    nextSynthetic
                );
            }
        }

        if (snapshotChanged && prevSnapshot && finalSnapshot) {
            remapSelectedScenarioIndex(prevSnapshot.scenarios, finalSnapshot.scenarios);
        }
    };

    function buildPriority(
        currentSynthetic: NavigatorTreeNode | null,
        snapshot: NavigatorSessionState["snapshot"],
        spineLength: number
    ): ReconcilePriority {
        // Resolve every scenario's content-addressed treePath to a nodeKey
        // path, dropping ones that don't resolve against the current
        // synthetic. `trimChildrenByPriority` rank-0-protects each, so all
        // surviving lanes render in the tree visualization (not just the
        // auto-selected one).
        //
        // `mergeChildren` passes `keyPath` relative to the fanout parent
        // (starts empty, grows as recursion descends past the fanout). The
        // scenarios' nodeKey paths come back from `pathStepsToNodeKeyPath`
        // relative to the synthetic ROOT, so the first `spineLength` keys
        // are the confirmed-turn spine. Slice those off so the path the
        // trim sees aligns with `keyPath.length` at each merge level.
        const scenarioKeyPaths: string[] = [];
        if (currentSynthetic && snapshot) {
            for (const scenario of snapshot.scenarios) {
                const keyPath = pathStepsToNodeKeyPath(
                    currentSynthetic,
                    scenario.treePath
                );
                if (keyPath === null) continue;
                const segs = keyPath === "" ? [] : keyPath.split(">");
                const fanoutRelativeSegs = segs.slice(spineLength);
                scenarioKeyPaths.push(fanoutRelativeSegs.join(">"));
            }
        }
        return {
            scenarioKeyPaths,
            // The radial tree's manual expansions are gone (design § 1); the
            // reconcile's priority contract keeps the field.
            manualExpansionKeyPaths: new Set<string>()
        };
    }

    function remapSelectedScenarioIndex(
        prevScenarios: NavigatorScenario[],
        nextScenarios: NavigatorScenario[]
    ) {
        const idx = untrack(selectedScenarioIndex);
        if (idx === null) return;
        const prevName = prevScenarios[idx]?.name ?? null;
        if (!prevName) {
            setSelectedScenarioIndex(null);
            return;
        }
        const newIdx = nextScenarios.findIndex((scenario) => scenario.name === prevName);
        setSelectedScenarioIndex(newIdx >= 0 ? newIdx : null);
    }

    const handleError = (rawData: unknown) => {
        const data = validateSocketEvent(
            "navigatorError",
            rawData,
            NavigatorErrorPayloadSchema
        );
        if (!data) return;

        if (data.event === "navigatorJoin") {
            // A join's refusal. Only a complete one (the pending join's joinId
            // and a code) fails the join; a complete one for a join the route
            // has left is dropped. A partial one cannot be tied to this join
            // or classified, so it is shown like any uncorrelated error and the
            // join stays pending. Only a transient failure is worth retrying;
            // remembering either kind stops the auto-join effect from
            // re-sending the join on every refusal (small-fixes 14).
            const pending = untrack(pendingJoin);
            const complete =
                data.joinId !== undefined &&
                data.code !== undefined &&
                pending !== null &&
                data.joinId === pending.joinId;
            if (complete) {
                failPendingJoin(
                    data.error,
                    data.code === NAVIGATOR_JOIN_ERROR_CODES.transient
                );
                return;
            }
            if (data.joinId !== undefined && data.code !== undefined) {
                // A complete refusal for a join the route has left: dropped.
                return;
            }
        }

        // Not a join's answer (or from a server that does not say): shown, but
        // the join bookkeeping is left alone. A join still in flight stays
        // pending, so it is not re-sent either.
        setNavigatorContext((prev) => ({
            ...prev,
            error: data.error
        }));
        toast.error(data.error);
    };

    const handleEngineHeartbeat = (rawData: unknown) => {
        const hb = validateSocketEvent(
            "navigatorEngineHeartbeat",
            rawData,
            NavigatorEngineHeartbeatSchema
        );
        if (!hb) return;
        const ctx = untrack(navigatorContext);
        const latestEventId =
            untrack(lastEventIdSeen) ??
            (ctx.events.length > 0 ? ctx.events[ctx.events.length - 1].id : null);
        if (!heartbeatMatchesState(hb, ctx.draft?.id ?? null, latestEventId)) return;
        setEngineHeartbeat({ ...hb, receivedAt: Date.now() });
        // A heartbeat for this state means a new compute is running for it.
        setComputeFailedFor(null);
    };

    createEffect(() => {
        const sock = socketAccessor();
        const connectionStatus = connectionStatusAccessor();

        if (sock !== lastSeenSocket) {
            if (lastSeenSocket) {
                // The socket went or was replaced: a sign-out or another user.
                // The old user's session data must not stay on screen, even
                // while the new socket is still connecting. Only a reconnect of
                // the same socket keeps it.
                batch(() => {
                    setCurrentSocket(undefined);
                    clearJoinState();
                    resetNavigatorContext();
                });
            }
            lastSeenSocket = sock;
        }

        if (!sock) {
            setCurrentSocket(undefined);
            clearJoinState();
            return;
        }

        if (!sock.connected || connectionStatus !== "connected") {
            // The server drops a socket's rooms and in-flight joins with the
            // connection; the reconnect joins afresh.
            clearJoinState();
            return;
        }

        setCurrentSocket(sock);

        if (socketWithListeners === sock) {
            return;
        }

        sock.on("navigatorJoinResponse", handleJoinResponse);
        sock.on("navigatorDraftUpdate", handleDraftUpdate);
        sock.on("navigatorError", handleError);
        sock.on("navigatorEngineHeartbeat", handleEngineHeartbeat);

        socketWithListeners = sock;

        onCleanup(() => {
            if (socketWithListeners === sock) {
                socketWithListeners = undefined;
            }

            sock.off("navigatorJoinResponse");
            sock.off("navigatorDraftUpdate");
            sock.off("navigatorError");
            sock.off("navigatorEngineHeartbeat");
        });
    });

    createEffect(() => {
        const sessionId = routeSessionId();
        const previousSessionId = untrack(currentSessionId);

        if (previousSessionId && previousSessionId !== sessionId) {
            const sock = untrack(currentSocket);
            if (sock) {
                sock.emit("navigatorLeave", { sessionId: previousSessionId });
            }

            clearJoinState();
            resetNavigatorContext();
        }

        setCurrentSessionId(sessionId);
    });

    // The rejoin after a reconnect is the auto-join effect's: the disconnect
    // cleared `joinedOn`. Joining here as well sent a second join whenever the
    // session had changed during the outage (small-fixes 8).
    createEffect(() => {
        if (!justReconnected()) return;
        clearReconnected();
    });

    // The one join path: the route's session, joined once per connection.
    createEffect(() => {
        const sessionId = routeSessionId();
        const sock = currentSocket();
        const connectionStatus = connectionStatusAccessor();

        if (!sessionId || !sock || !sock.connected || connectionStatus !== "connected") {
            return;
        }

        const pending = pendingJoin();
        if (pending && pending.sessionId === sessionId && pending.socket === sock) {
            return;
        }

        const joined = joinedOn();
        if (joined && joined.sessionId === sessionId && joined.socket === sock) {
            return;
        }

        const failed = failedJoin();
        if (failed && failed.sessionId === sessionId && failed.socket === sock) {
            return;
        }

        joinSession(sessionId);
    });

    createEffect(() => {
        const isNavigatorRoute = location.pathname.startsWith("/navigator");

        if (!isNavigatorRoute && navigatorContext().connected) {
            leaveSession();
        }
    });

    const lookupCachePick = (
        championId: string,
        slot: number,
        eventType: "pick" | "ban"
    ): {
        entry: CachedResult | undefined;
        nextEvents: NavigatorEventData[];
    } => {
        const ctx = untrack(navigatorContext);
        const session = ctx.session;
        if (!session) return { entry: undefined, nextEvents: ctx.events };
        const turn = TURN_SEQUENCE[slot];
        const side = turn ? turn.side : "blue";
        const syntheticEvent: NavigatorEventData = {
            id: `optimistic-${slot}`,
            navigator_draft_id: ctx.draft?.id ?? "",
            event_type: eventType,
            slot,
            side,
            champion_id: championId,
            user_injected: false,
            createdAt: new Date().toISOString()
        };
        const nextEvents = [...ctx.events, syntheticEvent];
        const key = makeCacheKey(session.config_version, hashNavigatorEvents(nextEvents));
        return { entry: snapshotCache.get(key), nextEvents };
    };

    const lookupCachePickStep = (
        championIds: string[],
        firstSlot: number,
        eventType: "pick"
    ): {
        entry: CachedResult | undefined;
        nextEvents: NavigatorEventData[];
    } => {
        const ctx = untrack(navigatorContext);
        const session = ctx.session;
        if (!session) return { entry: undefined, nextEvents: ctx.events };
        const syntheticEvents: NavigatorEventData[] = championIds.map((cid, i) => {
            const slot = firstSlot + i;
            const turn = TURN_SEQUENCE[slot];
            const side = turn ? turn.side : "blue";
            return {
                id: `optimistic-${slot}`,
                navigator_draft_id: ctx.draft?.id ?? "",
                event_type: eventType,
                slot,
                side,
                champion_id: cid,
                user_injected: false,
                createdAt: new Date(Date.now() + i).toISOString()
            };
        });
        const nextEvents = [...ctx.events, ...syntheticEvents];
        const key = makeCacheKey(session.config_version, hashNavigatorEvents(nextEvents));
        return { entry: snapshotCache.get(key), nextEvents };
    };

    const lookupCacheUndo = (): {
        entry: CachedResult | undefined;
        nextEvents: NavigatorEventData[];
    } => {
        const ctx = untrack(navigatorContext);
        const session = ctx.session;
        if (!session || ctx.events.length === 0)
            return { entry: undefined, nextEvents: ctx.events };
        const nextEvents = ctx.events.slice(0, -1);
        const key = makeCacheKey(session.config_version, hashNavigatorEvents(nextEvents));
        return { entry: snapshotCache.get(key), nextEvents };
    };

    const emitPickStep = (draftId: string, championIds: string[], firstSlot: number) => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();

        if (!sock || !sessionId) return;
        if (championIds.length < 1 || championIds.length > 2) return;

        const { entry, nextEvents } = lookupCachePickStep(championIds, firstSlot, "pick");
        if (entry) {
            applyCacheEntry(entry, nextEvents);
        }

        sock.emit("navigatorPick", {
            sessionId,
            draftId,
            championIds,
            firstSlot
        });
    };

    const swapChampion: NavigatorWorkflowContextValue["swapChampion"] = ({
        path,
        targetSlot,
        newChampionId
    }) => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();
        const draftId = navigatorContext().draft?.id;
        if (!sock || !sessionId || !draftId) return;
        sock.emit("navigatorSwapChampion", {
            sessionId,
            draftId,
            path,
            targetSlot,
            championId: newChampionId
        });
    };

    const createBranch: NavigatorWorkflowContextValue["createBranch"] = ({
        path,
        targetSlot,
        newChampionId
    }) => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();
        const draftId = navigatorContext().draft?.id;
        if (!sock || !sessionId || !draftId) return;
        sock.emit("navigatorBranch", {
            sessionId,
            draftId,
            path,
            targetSlot,
            championId: newChampionId
        });
    };

    const emitBan = (draftId: string, championId: string, slot: number) => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();

        if (!sock || !sessionId) return;

        const { entry, nextEvents } = lookupCachePick(championId, slot, "ban");
        if (entry) {
            applyCacheEntry(entry, nextEvents);
        }

        sock.emit("navigatorBan", {
            sessionId,
            draftId,
            championId,
            slot
        });
    };

    const emitUndo = (draftId: string) => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();

        if (!sock || !sessionId) return;

        const { entry, nextEvents } = lookupCacheUndo();
        if (entry) {
            applyCacheEntry(entry, nextEvents);
        }

        sock.emit("navigatorUndo", {
            sessionId,
            draftId
        });
    };

    const startDraft = () => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();

        if (!sock || !sessionId) return;

        sock.emit("navigatorStartDraft", { sessionId });
    };

    const nextGame = () => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();

        if (!sock || !sessionId) return;

        sock.emit("navigatorNextGame", { sessionId });
    };

    const viewGame = (gameNumber: number | null) => {
        setViewingGameNumberSignal(gameNumber);
    };

    const startNextGame = (ourSideOverride?: "blue" | "red") => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();
        if (!sock || !sessionId) return;

        sock.emit("navigatorNextGame", {
            sessionId,
            ourSideOverride: ourSideOverride ?? null
        });
        setViewingGameNumberSignal(null);
    };

    const updateSessionPools = (bluePool: TeamPool, redPool: TeamPool) => {
        const sock = currentSocket();
        const sessionId = getActiveSessionId();
        if (!sock || !sessionId) return;

        sock.emit("navigatorUpdatePools", {
            sessionId,
            blue_pool: bluePool,
            red_pool: redPool
        });
    };

    const effectiveTree = createMemo(() => {
        return syntheticTreeSignal();
    });
    const effectiveScenarios = createMemo<NavigatorScenario[]>(() => {
        return navigatorContext().snapshot?.scenarios ?? [];
    });

    const currentMeta = createMemo<NavigatorSnapshotData["meta"]>(() => {
        return navigatorContext().snapshot?.meta ?? null;
    });

    const contextValue: NavigatorWorkflowContextValue = {
        navigatorContext,
        syntheticTree: effectiveTree,
        effectiveScenarios,
        isComputing,
        computeFailed,
        currentMeta,
        engineHeartbeat,
        joinSession,
        joinError,
        retryJoin,
        leaveSession,
        emitPickStep,
        emitBan,
        emitUndo,
        startDraft,
        nextGame,
        startNextGame,
        updateSessionPools,
        viewingGameNumber,
        viewGame,
        selectedScenarioIndex,
        setSelectedScenarioIndex,
        swapChampion,
        createBranch
    };

    return (
        <NavigatorWorkflowContext.Provider value={contextValue}>
            {props.children}
        </NavigatorWorkflowContext.Provider>
    );
};

export default NavigatorWorkflow;
