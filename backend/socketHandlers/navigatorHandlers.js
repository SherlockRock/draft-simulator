const log = require("../utils/logger");
const sequelize = require("../config/database");
const NavigatorSession = require("../models/NavigatorSession");
const NavigatorDraft = require("../models/NavigatorDraft");
const NavigatorEvent = require("../models/NavigatorEvent");
const NavigatorSnapshot = require("../models/NavigatorSnapshot");
const navigatorEngine = require("../services/navigatorEngine");
// Note: computeForDraft is accessed via navigatorEngine.* (not destructured)
// so test-time spies on navigatorEngine.computeForDraft are honoured.
const { getOurSideForGame } = require("../utils/navigatorSide");
const { getTurn, TOTAL_TURNS } = require("../utils/navigatorTurns");
const { NAVIGATOR_JOIN_ERROR_CODES: JOIN_CODES } = require("@draft-sim/shared-types");

// Per-session engine job version, owned by the engine service (see
// claimVersion there): bumped on every pick/ban/undo/branch, slot-0 compute
// and pool edit. Work whose version is no longer current does nothing.
function bumpVersion(sessionId, state = null) {
  return navigatorEngine.claimVersion(sessionId, state);
}

function getCurrentVersion(sessionId) {
  return navigatorEngine.currentVersion(sessionId);
}

// The version state a slot-0 compute is claimed for (see claimVersion).
function slotZeroState(draftId) {
  return `${draftId}:0`;
}

function getSocketUserId(socket) {
  return socket.user?.id || socket.user?.dataValues?.id || null;
}

function getRoomName(sessionId) {
  return `navigator:${sessionId}`;
}

// `joinMeta` is set only for navigatorJoin: the error then names the join it
// answers (event, sessionId, joinId) and carries a code saying whether a retry
// can help. Errors from other handlers keep the plain `{ error }` shape.
function emitNavigatorError(
  socket,
  error,
  joinMeta = null,
  code = JOIN_CODES.transient,
) {
  socket.emit("navigatorError", joinMeta ? { error, code, ...joinMeta } : { error });
}

function joinMetaFor(data) {
  const { sessionId, joinId } = data || {};
  const meta = { event: "navigatorJoin" };
  if (typeof sessionId === "string") meta.sessionId = sessionId;
  if (typeof joinId === "string") meta.joinId = joinId;
  return meta;
}

async function findOwnedSession(sessionId, socket, joinMeta = null) {
  const userId = getSocketUserId(socket);

  if (!userId) {
    emitNavigatorError(
      socket,
      "Authentication required",
      joinMeta,
      JOIN_CODES.unauthenticated,
    );
    return null;
  }

  const session = await NavigatorSession.findByPk(sessionId);
  if (!session) {
    emitNavigatorError(
      socket,
      "Navigator session not found",
      joinMeta,
      JOIN_CODES.notFound,
    );
    return null;
  }

  if (session.user_id !== userId) {
    emitNavigatorError(
      socket,
      "Not authorized",
      joinMeta,
      JOIN_CODES.notAuthorized,
    );
    return null;
  }

  return session;
}

async function findCurrentDraft(sessionId) {
  const activeDraft = await NavigatorDraft.findOne({
    where: {
      session_id: sessionId,
      status: "active",
    },
    order: [["game_number", "DESC"]],
  });

  if (activeDraft) {
    return activeDraft;
  }

  return NavigatorDraft.findOne({
    where: { session_id: sessionId },
    order: [["game_number", "DESC"]],
  });
}

async function findSessionDraft(sessionId, draftId) {
  return NavigatorDraft.findOne({
    where: {
      id: draftId,
      session_id: sessionId,
    },
  });
}

async function listDraftEvents(draftId, transaction) {
  return NavigatorEvent.findAll({
    where: { navigator_draft_id: draftId },
    order: [
      ["createdAt", "ASC"],
      ["slot", "ASC"],
      ["id", "ASC"],
    ],
    transaction,
  });
}

// Consolidates the auth + draft-lookup + events-fetch preamble that most
// navigator socket handlers open-code. Returns null and emits a navigatorError
// to the socket on any failure step; otherwise returns { session, draft, events }.
//
// Options:
//   requireDraftId  — when true, look up the draft by data.draftId (must match session_id).
//                     when false (default), look up the current draft via findCurrentDraft.
//   fetchEvents     — when true (default), listDraftEvents for the resolved draft (or [] if no draft).
//                     when false, events: null.
//   joinMeta        — navigatorJoin only: correlate the emitted errors with the join (see emitNavigatorError).
async function loadAuthorizedContext(socket, data, options = {}) {
  const {
    requireDraftId = false,
    fetchEvents = true,
    joinMeta = null,
  } = options;
  const { sessionId, draftId } = data || {};

  if (!sessionId) {
    emitNavigatorError(
      socket,
      "sessionId is required",
      joinMeta,
      JOIN_CODES.invalidRequest,
    );
    return null;
  }
  if (requireDraftId && !draftId) {
    emitNavigatorError(socket, "draftId is required");
    return null;
  }

  const session = await findOwnedSession(sessionId, socket, joinMeta);
  if (!session) return null;

  let draft;
  if (requireDraftId) {
    draft = await findSessionDraft(sessionId, draftId);
    if (!draft) {
      emitNavigatorError(socket, "Navigator draft not found");
      return null;
    }
  } else {
    draft = await findCurrentDraft(sessionId);
  }

  let events;
  if (!fetchEvents) {
    events = null;
  } else if (draft) {
    events = await listDraftEvents(draft.id);
  } else {
    events = [];
  }

  return { session, draft, events };
}

// Every persisted event (pick or ban, any side, user_injected included) is
// baked into the wire root state the engine validates, so the taken set is
// simply every event's champion_id.
function takenChampionIds(events) {
  return new Set((events || []).map((event) => event.champion_id));
}

// A stale rejection carries everything its resync needs, read inside the
// locked transaction. Nothing is awaited between the commit and the resync
// emit, so a later turn (which waits on this lock) cannot commit and
// broadcast first and then be rolled back by this older `resync: true`.
async function staleRejection(error, draft, events, transaction) {
  const snapshot = await findLatestSnapshot(draft.id, transaction);
  return { error, draft, events, snapshot };
}

// Records one turn (a ban, a solo pick or a pair pick) as a single atomic
// step. The draft row is locked FOR UPDATE, so every pick/ban for a draft
// queues behind the one in flight, across tabs and processes. Under the lock
// the handler re-reads the events and requires the draft to be open and the
// submitted slot to be the expected next turn (events fill slots 0..n-1, so
// the next slot is the event count), then writes the 1 or 2 events and the
// completion status in the same transaction. A stale replay from a second
// tab, or the loser of two concurrent submissions, therefore writes nothing.
//
// Resolves to { draft, events } on success, or { error, draft?, events? } on
// rejection; when draft and events are present the rejection was stale and
// the caller sends them back so the client can resync.
async function appendTurnEvents({ sessionId, draftId, eventType, firstSlot, championIds }) {
  return sequelize.transaction(async (transaction) => {
    const draft = await NavigatorDraft.findOne({
      where: { id: draftId, session_id: sessionId },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!draft) {
      return { error: "Navigator draft not found" };
    }

    const priorEvents = await listDraftEvents(draftId, transaction);
    if (draft.status === "completed" || priorEvents.length >= TOTAL_TURNS) {
      return staleRejection("This draft is already complete", draft, priorEvents, transaction);
    }
    const expectedSlot = priorEvents.length;
    if (firstSlot !== expectedSlot) {
      return staleRejection(
        `Slot ${firstSlot} is not the next turn (next is slot ${expectedSlot}); refreshed to the current draft`,
        draft,
        priorEvents,
        transaction,
      );
    }

    // Reject a champion already reflected in the engine's wire root state
    // (any persisted pick or ban, either side) before it can produce a
    // duplicate-champion state the engine rejects as invalid input.
    const taken = takenChampionIds(priorEvents);
    for (const id of championIds) {
      if (taken.has(id)) {
        return { error: `Champion ${id} is already picked or banned` };
      }
    }

    for (let i = 0; i < championIds.length; i++) {
      const slot = firstSlot + i;
      await NavigatorEvent.create(
        {
          navigator_draft_id: draftId,
          event_type: eventType,
          slot,
          side: getTurn(slot).side,
          champion_id: championIds[i],
          user_injected: false,
        },
        { transaction },
      );
    }

    const events = await listDraftEvents(draftId, transaction);
    if (events.length >= TOTAL_TURNS && draft.status !== "completed") {
      draft.status = "completed";
      await draft.save({ transaction });
    }
    return { draft, events };
  });
}

// Removes the last turn's event (the highest slot) as one atomic step, under
// the same draft row lock as appendTurnEvents, so an undo can never delete a
// row between a pick's locked read and its insert. Slots, not timestamps,
// decide which row is last: both rows of a pair pick can share a createdAt.
// One undo removes one row, so undoing a pair takes two undos, as before.
//
// A completed draft is not reopened: the UI shows no undo once a draft is
// complete (the between-games panel replaces the columns), and reopening
// would race navigatorNextGame. A stale undo (completed, or nothing left) is
// rejected with the current draft and events so the client can resync.
//
// Resolves to the same { draft, events } / { error, draft?, events? } shape
// as appendTurnEvents.
async function removeLastTurnEvent({ sessionId, draftId }) {
  return sequelize.transaction(async (transaction) => {
    const draft = await NavigatorDraft.findOne({
      where: { id: draftId, session_id: sessionId },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!draft) {
      return { error: "Navigator draft not found" };
    }

    if (draft.status === "completed") {
      const events = await listDraftEvents(draftId, transaction);
      return staleRejection(
        "This draft is already complete; undo is not available",
        draft,
        events,
        transaction,
      );
    }

    const lastEvent = await NavigatorEvent.findOne({
      where: { navigator_draft_id: draftId },
      order: [
        ["slot", "DESC"],
        ["createdAt", "DESC"],
        ["id", "DESC"],
      ],
      transaction,
    });
    if (!lastEvent) {
      return staleRejection("No navigator events to undo", draft, [], transaction);
    }

    await lastEvent.destroy({ transaction });
    const events = await listDraftEvents(draftId, transaction);
    return { draft, events };
  });
}

// Runs after the transaction has settled: a rejected turn gets a
// navigatorError, plus the current draft and events when it was stale, so
// the client drops its optimistic view; an accepted one is broadcast and
// recomputed exactly as before. The resync carries `resync: true`, which
// tells the client to take the events as-is even when the list is shorter
// than its own (it missed an undo); it applies only to the client's own
// current draft.
async function finishTurn(io, socket, session, sessionId, outcome) {
  if (outcome.error) {
    emitNavigatorError(socket, outcome.error);
    if (outcome.draft && outcome.events) {
      // Read inside the lock (staleRejection); no await before this emit.
      const snapshot = toClientSnapshot(outcome.snapshot ?? null);
      socket.emit("navigatorDraftUpdate", {
        draft: outcome.draft,
        events: outcome.events,
        resync: true,
        // An explicit null snapshot means "compute failed" to the client, so
        // the field is left out when there is none.
        ...(snapshot ? { snapshot } : {}),
      });
    }
    return;
  }

  const { draft, events } = outcome;
  await emitDraftUpdate(io, sessionId, { draft, events });

  const version = bumpVersion(sessionId);

  await recomputeAndBroadcast(io, socket, session, draft, events, version);
}

async function findLatestSnapshot(draftId, transaction) {
  return NavigatorSnapshot.findOne({
    where: { navigator_draft_id: draftId },
    order: [["createdAt", "DESC"]],
    ...(transaction ? { transaction } : {}),
  });
}

async function listCompletedGames(sessionId, currentDraftId) {
  const drafts = await NavigatorDraft.findAll({
    where: { session_id: sessionId, status: "completed" },
    order: [["game_number", "ASC"]],
  });

  const result = [];
  for (const draft of drafts) {
    if (draft.id === currentDraftId) continue;
    const events = await listDraftEvents(draft.id);
    const snapshot = await findLatestSnapshot(draft.id);
    result.push({
      draft,
      events,
      snapshot: toClientSnapshot(snapshot),
    });
  }
  return result;
}

// Normalizes navigator snapshots to wire shape for socket emission.
// Accepts two input shapes:
//   1. Sequelize DB row (has `pruned_tree`/`compute_meta` columns) — converts to wire shape.
//   2. Already wire-shaped object (has `tree`/`meta` plus a `source` field) — passes through.
// The polymorphism is deliberate: `findLatestSnapshot` returns DB rows while
// `storeSnapshot`/`persistSnapshot` produce wire shape directly.
function toClientSnapshot(snapshot) {
  if (!snapshot) {
    return null;
  }

  if (snapshot.source) {
    return snapshot;
  }

  return {
    source: "persisted",
    id: snapshot.id,
    navigator_draft_id: snapshot.navigator_draft_id,
    after_event_id: snapshot.after_event_id,
    tree: snapshot.pruned_tree,
    scenarios: snapshot.scenarios,
    meta: snapshot.compute_meta,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
  };
}

// Start Draft and pool edits decide whether slot 0 needs a compute. They read
// the draft's events and latest snapshot with the draft row locked FOR UPDATE
// and claim the engine version in the same step, so a turn cannot commit
// between the "empty draft" check and the claim (pick, ban and undo queue on
// the same row lock once they lock it).
//
// Resolves to { draft, events, snapshot, version, fresh }:
//  - fresh is false when the version moved past `seenVersion` (read before
//    any of the caller's reads): a newer change has already broadcast a newer
//    state than this read. Nothing is claimed then.
//  - version is the claimed version, or null when slot 0 needs no compute:
//    the draft is not an open empty draft, or (unless `force`, for new pools)
//    it already has a snapshot or the current version is already a slot-0
//    job for it (a second tab's Start Draft while the first one computes).
async function claimSlotZeroCompute(sessionId, draftId, { seenVersion = null, force = false } = {}) {
  return sequelize.transaction(async (transaction) => {
    const draft = await NavigatorDraft.findOne({
      where: { id: draftId, session_id: sessionId },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!draft) {
      return { draft: null, events: [], snapshot: null, version: null, fresh: false };
    }
    const events = await listDraftEvents(draftId, transaction);
    const snapshot = await NavigatorSnapshot.findOne({
      where: { navigator_draft_id: draftId },
      order: [["createdAt", "DESC"]],
      transaction,
    });
    if (seenVersion !== null && !navigatorEngine.isCurrentVersion(sessionId, seenVersion)) {
      return { draft, events, snapshot, version: null, fresh: false };
    }
    const state = slotZeroState(draftId);
    const needed =
      draft.status === "active" &&
      events.length === 0 &&
      (force || (!snapshot && navigatorEngine.currentVersionState(sessionId) !== state));
    const version = needed ? bumpVersion(sessionId, state) : null;
    return { draft, events, snapshot, version, fresh: true };
  });
}

async function emitDraftUpdate(io, sessionId, payload) {
  io.to(getRoomName(sessionId)).emit("navigatorDraftUpdate", payload);
}

async function recomputeAndBroadcast(io, socket, session, draft, events, version, options = {}) {
  // A full draft has no next turn, so there is nothing to compute: the engine
  // service would throw "draft is complete", and the catch below would log it
  // and broadcast the `snapshot: null` the client reads as "compute failed".
  // The caller has already broadcast the final draft and events, and the
  // caller's version bump drops any in-flight result for an earlier state.
  if ((events || []).length >= TOTAL_TURNS) {
    return null;
  }
  try {
    // Streaming (design § 3). Partials ride navigatorDraftUpdate as a
    // `source: "partial"` snapshot (never persisted); heartbeats are their own
    // lightweight room event. `afterEventId` lets the client discard anything
    // for a state it has already left. The version gate lives in the service.
    const lastEventId = navigatorEngine.getLastEventId(events);
    let depthPainted = 0;
    const onProgress = (message) => {
      if (!navigatorEngine.isCurrentVersion(session.id, version)) return;
      if (message.kind === "partial") {
        const response = message.response;
        depthPainted = response.meta.depthReached;
        const snapshot = {
          ...navigatorEngine.shapeSnapshot(draft.id, lastEventId, response),
          source: "partial",
        };
        void emitDraftUpdate(io, session.id, { draft, events, snapshot });
      } else if (message.kind === "heartbeat") {
        io.to(getRoomName(session.id)).emit("navigatorEngineHeartbeat", {
          draftId: draft.id,
          afterEventId: lastEventId,
          depthPainted,
          depthInProgress: message.depthInProgress,
          nodes: message.nodes,
          elapsedMs: message.elapsedMs,
        });
      }
    };
    const mergedOptions = { ...options, socketId: socket.id, onProgress };
    const result = await navigatorEngine.computeForDraft(draft, session, events, version, io, mergedOptions);

    // Cancellation-driven swallow (engine.cancelled or meta.cancelled === true).
    // Newer compute will broadcast its own snapshot — drop silently.
    if (result.cancelled || (!result.snapshot && result.partial)) {
      return null;
    }

    const currentVersion = getCurrentVersion(session.id);
    if (result.version !== currentVersion) {
      log.debug(
        `[nav] dropping stale engine result: session=${session.id} job_v=${result.version} current_v=${currentVersion}`,
      );
      return null;
    }
    await emitDraftUpdate(io, session.id, {
      draft,
      events,
      snapshot: result.snapshot,
    });
    return result.snapshot;
  } catch (error) {
    // A superseded job's failure is not news: the newer version (or the
    // completed draft) owns what the room shows.
    if (!navigatorEngine.isCurrentVersion(session.id, version)) {
      log.debug(
        `[nav] dropping stale engine failure: session=${session.id} job_v=${version} code=${error && error.code}`,
      );
      return null;
    }
    if (error && error.code === "engine.invalid_input") {
      console.warn(
        `[nav] engine.invalid_input session=${session.id} draft=${draft.id} path=${JSON.stringify(error.path || [])}`,
      );
      emitNavigatorError(socket, "Engine rejected request: invalid input");
      return null;
    }
    console.error("Navigator engine compute failed:", error);
    await emitDraftUpdate(io, session.id, {
      draft,
      events,
      snapshot: null,
    });
    return null;
  }
}

function setupNavigatorHandlers(io, socket, wrapSocketHandler) {
  const wrap = (eventName, handler) =>
    wrapSocketHandler(socket, eventName, handler, "navigator");

  wrap("navigatorJoin", async (data = {}) => {
    const joinMeta = joinMetaFor(data);
    try {
      const ctx = await loadAuthorizedContext(socket, data, { joinMeta });
      if (!ctx) return;
      const { session, draft, events } = ctx;
      const { sessionId } = data;
      const snapshot = draft ? await findLatestSnapshot(draft.id) : null;
      const completedGames = await listCompletedGames(
        sessionId,
        draft ? draft.id : null,
      );

      socket.join(getRoomName(sessionId));
      socket.emit("navigatorJoinResponse", {
        success: true,
        sessionId: joinMeta.sessionId,
        joinId: joinMeta.joinId,
        session,
        draft,
        events,
        snapshot: toClientSnapshot(snapshot),
        completedGames,
      });
    } catch (error) {
      console.error("Error in navigatorJoin:", error);
      emitNavigatorError(
        socket,
        "Failed to join navigator session",
        joinMeta,
        JOIN_CODES.transient,
      );
    }
  });

  wrap("navigatorPick", async (data = {}) => {
    try {
      const { championIds, firstSlot } = data;
      if (
        !Array.isArray(championIds) ||
        championIds.length < 1 ||
        championIds.length > 2 ||
        !championIds.every((c) => typeof c === "string" && c.length > 0) ||
        typeof firstSlot !== "number" ||
        firstSlot < 0
      ) {
        emitNavigatorError(
          socket,
          "championIds (1 or 2 strings) and numeric firstSlot are required",
        );
        return;
      }

      const ctx = await loadAuthorizedContext(socket, data, {
        requireDraftId: true,
        fetchEvents: false,
      });
      if (!ctx) return;
      const { session } = ctx;
      const { sessionId, draftId } = data;

      // Validate each slot is a pick turn.
      for (let i = 0; i < championIds.length; i++) {
        const slot = firstSlot + i;
        const turn = getTurn(slot);
        if (!turn) {
          emitNavigatorError(socket, `Invalid draft slot ${slot}`);
          return;
        }
        if (turn.type !== "pick") {
          emitNavigatorError(socket, `Slot ${slot} does not accept a pick`);
          return;
        }
      }

      if (championIds.length === 2 && championIds[0] === championIds[1]) {
        emitNavigatorError(socket, "A pair pick needs two different champions");
        return;
      }

      // Turn check and 1 or 2 NavigatorEvent rows, atomically.
      const outcome = await appendTurnEvents({
        sessionId,
        draftId,
        eventType: "pick",
        firstSlot,
        championIds,
      });
      await finishTurn(io, socket, session, sessionId, outcome);
    } catch (error) {
      console.error("Error in navigatorPick:", error);
      emitNavigatorError(socket, "Failed to record pick");
    }
  });

  wrap("navigatorBan", async (data = {}) => {
    try {
      const { championId, slot } = data;
      if (
        typeof championId !== "string" ||
        championId.length === 0 ||
        typeof slot !== "number" ||
        slot < 0
      ) {
        emitNavigatorError(
          socket,
          "championId and numeric slot are required",
        );
        return;
      }

      const ctx = await loadAuthorizedContext(socket, data, {
        requireDraftId: true,
        fetchEvents: false,
      });
      if (!ctx) return;
      const { session } = ctx;
      const { sessionId, draftId } = data;

      const turn = getTurn(slot);
      if (!turn) {
        emitNavigatorError(socket, "Invalid draft slot");
        return;
      }
      if (turn.type !== "ban") {
        emitNavigatorError(socket, `Slot ${slot} does not accept a ban`);
        return;
      }

      const outcome = await appendTurnEvents({
        sessionId,
        draftId,
        eventType: "ban",
        firstSlot: slot,
        championIds: [championId],
      });
      await finishTurn(io, socket, session, sessionId, outcome);
    } catch (error) {
      console.error("Error in navigatorBan:", error);
      emitNavigatorError(socket, "Failed to record ban");
    }
  });

  // Phase 11 frontend will switch to the content-addressed { path, targetSlot,
  // championId } payload. Until then, this handler validates the new shape
  // and rejects the legacy { pathToParent, newChampionId } shape with a clear
  // error — that's intentional: the legacy payload can't be served by the
  // Rust engine, so we'd rather fail loudly than silently misinterpret.
  function dispatchForcedBranch(eventName, mode) {
    return async (data = {}) => {
      try {
        const { path, targetSlot, championId } = data;

        if (
          !Array.isArray(path) ||
          typeof targetSlot !== "number" ||
          !championId
        ) {
          emitNavigatorError(
            socket,
            `Invalid ${eventName} payload (expected { path, targetSlot, championId })`,
          );
          return;
        }

        const ctx = await loadAuthorizedContext(socket, data, {
          requireDraftId: true,
        });
        if (!ctx) return;
        const { session, draft, events } = ctx;
        const { sessionId } = data;

        // Append a single forcedBranches entry for this dispatch. The engine
        // produces a full tree with the forced node marked userInjected: true.
        const forcedBranches = [{ path, targetSlot, championId, mode }];
        const version = bumpVersion(sessionId);
        await recomputeAndBroadcast(io, socket, session, draft, events, version, {
          forcedBranches,
        });
      } catch (error) {
        console.error(`Error in ${eventName}:`, error);
        emitNavigatorError(socket, `${eventName} failed`);
      }
    };
  }

  wrap("navigatorSwapChampion", dispatchForcedBranch("navigatorSwapChampion", "sole"));
  wrap("navigatorBranch", dispatchForcedBranch("navigatorBranch", "include"));

  wrap("navigatorUndo", async (data = {}) => {
    try {
      const ctx = await loadAuthorizedContext(socket, data, {
        requireDraftId: true,
        fetchEvents: false,
      });
      if (!ctx) return;
      const { session } = ctx;
      const { sessionId, draftId } = data;

      const outcome = await removeLastTurnEvent({ sessionId, draftId });
      await finishTurn(io, socket, session, sessionId, outcome);
    } catch (error) {
      console.error("Error in navigatorUndo:", error);
      emitNavigatorError(socket, "Failed to undo navigator event");
    }
  });

  wrap("navigatorStartDraft", async (data = {}) => {
    try {
      // Read before any draft state: if a turn claims a version after this,
      // the turn's own broadcast is newer than anything read below.
      const seenVersion = getCurrentVersion(data.sessionId);
      const ctx = await loadAuthorizedContext(socket, data, { fetchEvents: false });
      if (!ctx) return;
      const { session, draft: currentDraft } = ctx;

      if (session.status === "setup") {
        session.status = "active";
        await session.save();
      }

      if (!currentDraft) {
        await emitDraftUpdate(io, session.id, { session, draft: null, events: [], snapshot: null });
        return;
      }

      // Slot 0 has no triggering pick or ban, so compute it here; otherwise
      // the UI waits for engine output until the first ban. Joins never
      // compute. Nothing is awaited between the commit and this check.
      const claim = await claimSlotZeroCompute(session.id, currentDraft.id, { seenVersion });
      if (!claim.fresh || !navigatorEngine.isCurrentVersion(session.id, claim.version ?? seenVersion)) {
        // Superseded: only the (now active) session goes out; the draft
        // state this read is older than what the room already has.
        await emitDraftUpdate(io, session.id, { session });
        return;
      }

      // An explicit null snapshot reads as "compute failed" to the client,
      // so the field is left out when there is none.
      const snapshot = toClientSnapshot(claim.snapshot);
      await emitDraftUpdate(io, session.id, {
        session,
        draft: claim.draft,
        events: claim.events,
        ...(snapshot ? { snapshot } : {}),
      });

      if (claim.version !== null) {
        await recomputeAndBroadcast(io, socket, session, claim.draft, claim.events, claim.version);
      }
    } catch (error) {
      console.error("Error in navigatorStartDraft:", error);
      emitNavigatorError(socket, "Failed to start navigator draft");
    }
  });

  wrap("navigatorNextGame", async (data = {}) => {
    try {
      const { ourSideOverride } = data;

      const ctx = await loadAuthorizedContext(socket, data, { fetchEvents: false });
      if (!ctx) return;
      const { session, draft: currentDraft } = ctx;
      const { sessionId } = data;

      if (!currentDraft) {
        emitNavigatorError(socket, "No current draft for this session");
        return;
      }

      if (currentDraft.status !== "completed") {
        emitNavigatorError(socket, "Current game must be completed first");
        return;
      }

      const nextGameNumber = currentDraft.game_number + 1;
      if (nextGameNumber > session.series_length) {
        emitNavigatorError(socket, "Series already complete");
        return;
      }

      // Validate manual-mode override:
      //  - manual + override present => write override
      //  - manual + no override      => derive (defaults to session.our_side)
      //  - auto   + override present => ignore (auto is authoritative)
      //  - auto   + no override      => derive (alternates)
      const newDraftAttrs = {
        session_id: sessionId,
        game_number: nextGameNumber,
        status: "active",
        our_side_override: null,
      };

      if (session.side_swap_mode === "manual") {
        if (ourSideOverride === "blue" || ourSideOverride === "red") {
          newDraftAttrs.our_side_override = ourSideOverride;
        }
      }

      const newDraft = await NavigatorDraft.create(newDraftAttrs);

      const derivedSide = getOurSideForGame(session, newDraft);
      log.debug(
        `[nav] Game ${nextGameNumber} started for session ${sessionId} on ${derivedSide}`,
      );

      await emitDraftUpdate(io, sessionId, {
        session,
        draft: newDraft,
        events: [],
        snapshot: null,
      });

      // Compute slot 0 of the new game (see navigatorStartDraft).
      const version = bumpVersion(sessionId, slotZeroState(newDraft.id));
      await recomputeAndBroadcast(io, socket, session, newDraft, [], version);
    } catch (error) {
      console.error("Error in navigatorNextGame:", error);
      emitNavigatorError(socket, "Failed to create next navigator draft");
    }
  });

  wrap("navigatorUpdatePools", async (data = {}) => {
    try {
      const { sessionId, blue_pool, red_pool } = data;

      if (!sessionId) {
        emitNavigatorError(socket, "sessionId is required");
        return;
      }

      const session = await findOwnedSession(sessionId, socket);
      if (!session) {
        return;
      }

      // Reject pool edits while a draft is mid-game. Allowed between games
      // (current draft is completed OR empty).
      const currentDraft = await findCurrentDraft(sessionId);
      const midGame =
        currentDraft &&
        currentDraft.status === "active" &&
        (await NavigatorEvent.count({
          where: { navigator_draft_id: currentDraft.id },
        })) > 0;
      if (midGame) {
        emitNavigatorError(
          socket,
          "Cannot edit pools while a game is in progress",
        );
        return;
      }

      if (blue_pool) session.blue_pool = blue_pool;
      if (red_pool) session.red_pool = red_pool;
      await session.save();

      // A started, still-empty draft already has (or is computing) slot-0
      // recommendations for the old pools: recompute them. Claiming the
      // version drops the older job.
      const claim =
        session.status !== "setup" && currentDraft && currentDraft.status === "active"
          ? await claimSlotZeroCompute(sessionId, currentDraft.id, { force: true })
          : null;

      await emitDraftUpdate(io, sessionId, { session });

      if (claim && claim.version !== null) {
        await recomputeAndBroadcast(io, socket, session, claim.draft, claim.events, claim.version);
      }
    } catch (error) {
      console.error("Error in navigatorUpdatePools:", error);
      emitNavigatorError(socket, "Failed to update pools");
    }
  });
}

module.exports = { setupNavigatorHandlers, toClientSnapshot, loadAuthorizedContext };
