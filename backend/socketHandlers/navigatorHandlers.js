const log = require("../utils/logger");
const NavigatorSession = require("../models/NavigatorSession");
const NavigatorDraft = require("../models/NavigatorDraft");
const NavigatorEvent = require("../models/NavigatorEvent");
const NavigatorSnapshot = require("../models/NavigatorSnapshot");
const navigatorEngine = require("../services/navigatorEngine");
const navigatorTransport = require("../services/navigatorTransport");
// Note: computeForDraft is accessed via navigatorEngine.* (not destructured)
// so test-time spies on navigatorEngine.computeForDraft are honoured.
const { getOurSideForGame } = require("../utils/navigatorSide");
const { getTurn, TOTAL_TURNS } = require("../utils/navigatorTurns");

// Per-session engine job version. Bumped on every pick/ban/undo. Results whose
// job version is behind the session's current version are dropped.
const sessionVersions = new Map();

function bumpVersion(sessionId) {
  const next = (sessionVersions.get(sessionId) || 0) + 1;
  sessionVersions.set(sessionId, next);
  return next;
}

function getCurrentVersion(sessionId) {
  return sessionVersions.get(sessionId) || 0;
}

function getSocketUserId(socket) {
  return socket.user?.id || socket.user?.dataValues?.id || null;
}

const { getRoomName, getCompressedRoomName } = navigatorTransport;

// Per-session final-snapshot insert still in flight. The final is broadcast
// before its JSONB insert; a join or snapshot re-request in that window waits
// for the insert so it reads the snapshot the room already has. Entries never
// reject and are removed when the insert settles.
const pendingPersists = new Map();

// Per-session broadcast final that is not (yet) in the DB. Set at broadcast,
// removed once the insert succeeds. If the insert fails even after one retry
// the entry stays — replaced only by the session's next broadcast final — and
// joins / snapshot re-requests serve it instead of the older DB row, so no
// client is left on "computing" for a tree the room already saw.
const unpersistedFinals = new Map();

const PERSIST_RETRY_DELAY_MS = 250;

function isAlreadyInserted(error) {
  // The first attempt may have committed before it reported failure; the row
  // id is fixed up front, so a retry that hits the primary key means "done".
  return Boolean(error) && error.name === "SequelizeUniqueConstraintError";
}

async function persistWithRetry(sessionId, persist) {
  try {
    await persist();
    return true;
  } catch (firstError) {
    console.warn(
      `[nav] snapshot persist failed session=${sessionId}, retrying once: ${firstError && firstError.message}`,
    );
  }
  await new Promise((resolve) => setTimeout(resolve, PERSIST_RETRY_DELAY_MS));
  try {
    await persist();
    return true;
  } catch (error) {
    if (isAlreadyInserted(error)) return true;
    console.error(
      `[nav] snapshot persist failed twice session=${sessionId} (served from memory until the next final):`,
      error,
    );
    return false;
  }
}

// `broadcastSnapshot` is the final the room just received (null for a stale,
// unbroadcast result, which is persisted best-effort as before).
function trackPersist(sessionId, persist, broadcastSnapshot = null) {
  if (broadcastSnapshot) unpersistedFinals.set(sessionId, broadcastSnapshot);
  const pending = persistWithRetry(sessionId, persist).then((ok) => {
    if (ok && broadcastSnapshot && unpersistedFinals.get(sessionId) === broadcastSnapshot) {
      unpersistedFinals.delete(sessionId);
    }
  });
  const tracked = pending.finally(() => {
    if (pendingPersists.get(sessionId) === tracked) {
      pendingPersists.delete(sessionId);
    }
  });
  pendingPersists.set(sessionId, tracked);
  return tracked;
}

async function waitForPendingPersist(sessionId) {
  const pending = pendingPersists.get(sessionId);
  if (pending) await pending;
}

// The authoritative latest snapshot for a draft: a broadcast final whose
// insert failed wins over the (older) DB row.
async function latestSnapshotForClient(sessionId, draftId) {
  await waitForPendingPersist(sessionId);
  const inMemory = unpersistedFinals.get(sessionId);
  if (inMemory && inMemory.navigator_draft_id === draftId) return inMemory;
  return toClientSnapshot(await findLatestSnapshot(draftId));
}

function emitNavigatorError(socket, error) {
  socket.emit("navigatorError", { error });
}

async function findOwnedSession(sessionId, socket) {
  const userId = getSocketUserId(socket);

  if (!userId) {
    emitNavigatorError(socket, "Authentication required");
    return null;
  }

  const session = await NavigatorSession.findByPk(sessionId);
  if (!session) {
    emitNavigatorError(socket, "Navigator session not found");
    return null;
  }

  if (session.user_id !== userId) {
    emitNavigatorError(socket, "Not authorized");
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

async function listDraftEvents(draftId) {
  return NavigatorEvent.findAll({
    where: { navigator_draft_id: draftId },
    order: [
      ["createdAt", "ASC"],
      ["slot", "ASC"],
      ["id", "ASC"],
    ],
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
async function loadAuthorizedContext(socket, data, options = {}) {
  const { requireDraftId = false, fetchEvents = true } = options;
  const { sessionId, draftId } = data || {};

  if (!sessionId) {
    emitNavigatorError(socket, "sessionId is required");
    return null;
  }
  if (requireDraftId && !draftId) {
    emitNavigatorError(socket, "draftId is required");
    return null;
  }

  const session = await findOwnedSession(sessionId, socket);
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

async function findLatestSnapshot(draftId) {
  return NavigatorSnapshot.findOne({
    where: { navigator_draft_id: draftId },
    order: [["createdAt", "DESC"]],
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
// `shapeSnapshot`/`persistSnapshot` produce wire shape directly.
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

async function emitDraftUpdate(io, sessionId, payload, options) {
  return navigatorTransport.broadcastDraftUpdate(io, sessionId, payload, options);
}

async function recomputeAndBroadcast(io, socket, session, draft, events, version, options = {}) {
  try {
    // Streaming (design § 3). Partials ride navigatorDraftUpdate as a
    // `source: "partial"` snapshot (never persisted); heartbeats are their own
    // lightweight room event. `afterEventId` lets the client discard anything
    // for a state it has already left. The version gate lives in the service.
    const lastEventId = navigatorEngine.getLastEventId(events);
    let depthPainted = 0;
    // Content hash of the last partial broadcast for this compute: a final
    // with the same hash goes out as a small marker (navigatorTransport).
    let lastPartialHash = null;
    const onProgress = (message) => {
      if (message.kind === "partial") {
        const response = message.response;
        depthPainted = response.meta.depthReached;
        const snapshot = {
          ...navigatorEngine.shapeSnapshot(draft.id, lastEventId, response),
          source: "partial",
        };
        lastPartialHash = navigatorTransport.broadcastDraftUpdate(io, session.id, {
          draft,
          events,
          snapshot,
        });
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
      // Not broadcast, but still persisted, as before the broadcast moved
      // ahead of the insert.
      if (typeof result.persist === "function") {
        await trackPersist(session.id, result.persist);
      }
      return null;
    }
    // Broadcast first, then insert: the room never waits on the JSONB write.
    // An insert failure is logged by trackPersist and does not turn into a
    // "compute failed" broadcast — every watcher already has a valid tree.
    navigatorTransport.broadcastDraftUpdate(
      io,
      session.id,
      { draft, events, snapshot: result.snapshot },
      { previousContentHash: lastPartialHash },
    );
    if (typeof result.persist === "function") {
      await trackPersist(session.id, result.persist, result.snapshot);
    }
    return result.snapshot;
  } catch (error) {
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
    try {
      const { sessionId } = data;
      if (!sessionId) {
        emitNavigatorError(socket, "sessionId is required");
        return;
      }
      const session = await findOwnedSession(sessionId, socket);
      if (!session) return;

      // Join the rooms BEFORE reading draft, events and snapshot: anything
      // broadcast from here on reaches this socket, and anything broadcast
      // earlier is in the reads below (a final's insert is awaited). The
      // client dedupes a snapshot it gets both ways (joinKeepsHeldSnapshot).
      const compression = navigatorTransport.wantsCompression(data);
      if (socket.data) socket.data.navigatorCompression = compression;
      socket.join(getRoomName(sessionId));
      if (compression) {
        socket.join(getCompressedRoomName(sessionId));
      } else if (typeof socket.leave === "function") {
        socket.leave(getCompressedRoomName(sessionId));
      }

      const draft = await findCurrentDraft(sessionId);
      const events = draft ? await listDraftEvents(draft.id) : [];
      const snapshot = draft ? await latestSnapshotForClient(sessionId, draft.id) : null;
      const completedGames = await listCompletedGames(
        sessionId,
        draft ? draft.id : null,
      );

      navigatorTransport.emitToSocket(socket, "navigatorJoinResponse", {
        success: true,
        session,
        draft,
        events,
        snapshot,
        completedGames,
      });
    } catch (error) {
      console.error("Error in navigatorJoin:", error);
      emitNavigatorError(socket, "Failed to join navigator session");
    }
  });

  // A compressing client that got a final marker it cannot promote (it joined
  // or reconnected after the matching partial, or the final differed) asks
  // for the full latest snapshot of this draft.
  wrap("navigatorSnapshotRequest", async (data = {}) => {
    try {
      const ctx = await loadAuthorizedContext(socket, data, { requireDraftId: true });
      if (!ctx) return;
      const { session, draft, events } = ctx;
      const snapshot = await latestSnapshotForClient(session.id, draft.id);
      navigatorTransport.emitToSocket(socket, "navigatorDraftUpdate", {
        draft,
        events,
        snapshot,
      });
    } catch (error) {
      console.error("Error in navigatorSnapshotRequest:", error);
      emitNavigatorError(socket, "Failed to load navigator snapshot");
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
      });
      if (!ctx) return;
      const { session, draft, events: priorEvents } = ctx;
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

      // Reject a champion already reflected in the engine's wire root state
      // (any persisted pick or ban, either side) before it can produce a
      // duplicate-champion state the engine rejects as invalid input.
      if (championIds.length === 2 && championIds[0] === championIds[1]) {
        emitNavigatorError(socket, "A pair pick needs two different champions");
        return;
      }
      const taken = takenChampionIds(priorEvents);
      for (const id of championIds) {
        if (taken.has(id)) {
          emitNavigatorError(socket, `Champion ${id} is already picked or banned`);
          return;
        }
      }

      // Persist 1 or 2 NavigatorEvent rows for this turn.
      for (let i = 0; i < championIds.length; i++) {
        const slot = firstSlot + i;
        const turn = getTurn(slot);
        await NavigatorEvent.create({
          navigator_draft_id: draftId,
          event_type: "pick",
          slot,
          side: turn.side,
          champion_id: championIds[i],
          user_injected: false,
        });
      }

      const events = await listDraftEvents(draft.id);

      if (events.length >= TOTAL_TURNS && draft.status !== "completed") {
        draft.status = "completed";
        await draft.save();
      }

      await emitDraftUpdate(io, sessionId, { draft, events });

      const version = bumpVersion(sessionId);

      await recomputeAndBroadcast(io, socket, session, draft, events, version);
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
      });
      if (!ctx) return;
      const { session, draft, events: priorEvents } = ctx;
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

      if (takenChampionIds(priorEvents).has(championId)) {
        emitNavigatorError(socket, `Champion ${championId} is already picked or banned`);
        return;
      }

      await NavigatorEvent.create({
        navigator_draft_id: draftId,
        event_type: "ban",
        slot,
        side: turn.side,
        champion_id: championId,
        user_injected: false,
      });

      const events = await listDraftEvents(draft.id);

      if (events.length >= TOTAL_TURNS && draft.status !== "completed") {
        draft.status = "completed";
        await draft.save();
      }

      await emitDraftUpdate(io, sessionId, { draft, events });

      const version = bumpVersion(sessionId);

      await recomputeAndBroadcast(io, socket, session, draft, events, version);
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
      const { session, draft } = ctx;
      const { sessionId, draftId } = data;

      const lastEvent = await NavigatorEvent.findOne({
        where: { navigator_draft_id: draftId },
        order: [
          ["createdAt", "DESC"],
          ["id", "DESC"],
        ],
      });

      if (!lastEvent) {
        emitNavigatorError(socket, "No navigator events to undo");
        return;
      }

      await lastEvent.destroy();

      const events = await listDraftEvents(draft.id);
      await emitDraftUpdate(io, sessionId, {
        draft,
        events,
      });

      const version = bumpVersion(sessionId);
      await recomputeAndBroadcast(io, socket, session, draft, events, version);
    } catch (error) {
      console.error("Error in navigatorUndo:", error);
      emitNavigatorError(socket, "Failed to undo navigator event");
    }
  });

  wrap("navigatorStartDraft", async (data = {}) => {
    try {
      const ctx = await loadAuthorizedContext(socket, data);
      if (!ctx) return;
      const { session, draft, events } = ctx;

      if (session.status === "setup") {
        session.status = "active";
        await session.save();
      }
      const snapshot = draft ? await findLatestSnapshot(draft.id) : null;

      await emitDraftUpdate(io, session.id, {
        session,
        draft,
        events,
        snapshot: toClientSnapshot(snapshot),
      });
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

      await emitDraftUpdate(io, sessionId, { session });
    } catch (error) {
      console.error("Error in navigatorUpdatePools:", error);
      emitNavigatorError(socket, "Failed to update pools");
    }
  });
}

module.exports = { setupNavigatorHandlers, toClientSnapshot, loadAuthorizedContext };
