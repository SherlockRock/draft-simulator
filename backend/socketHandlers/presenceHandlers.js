const {
  InputFocusPresenceSchema,
  SelectionPresenceSchema,
} = require("@draft-sim/shared-types");
const {
  assertCanvasAccess,
  CanvasMutationError,
  InvalidMutationError,
  NotAuthorizedError,
} = require("../services/canvasMutations");

// Presence payload deliberately excludes the email — it is broadcast to
// everyone in the canvas room.
function getPresenceUser(socket) {
  const row = socket.user?.dataValues ?? socket.user;
  if (!row?.id) return null;
  return {
    userId: row.id,
    // Non-empty fallback: clients validate the whole snapshot at once, so a
    // single blank name must not be able to drop presence for everyone.
    displayName: row.display_name || row.name || "Unknown",
    picture: row.picture ?? null,
  };
}

// Gated canvas room membership: joinCanvas verifies view access through the
// Canvas Mutation Gate before joining the socket.io room (named by canvasId,
// same room the gate broadcasts to) and registering presence. The legacy
// unauthenticated joinRoom remains for draft rooms only. Once inside, room
// membership IS the ACL for high-frequency presence relays; revocation must
// eject sockets from the room (slice 3).
function setupPresenceHandlers(socket, store, wrapSocketHandler) {
  // Canvases this socket currently wants to be in. joinCanvas re-checks the
  // set after its async ACL lookup: a leaveCanvas processed while the check
  // was in flight cancels the join instead of leaving ghost membership.
  const wantedCanvases = new Set();
  // Set on "disconnecting". A join whose ACL lookup was still in flight must
  // not register presence after the disconnect cleanup below has already run:
  // nothing would ever remove that ghost.
  let disconnected = false;

  wrapSocketHandler(socket, "joinCanvas", async (data) => {
    const canvasId = data?.canvasId;
    try {
      if (typeof canvasId !== "string" || !canvasId) {
        throw new InvalidMutationError("canvasId is required");
      }
      wantedCanvases.add(canvasId);
      const user = getPresenceUser(socket);
      // Snapshot before the async ACL lookup: if a revocation lands while
      // the lookup is in flight, the lookup read the pre-delete row and its
      // success is stale — the counter moving is how we detect that.
      const revocationsSeen = user
        ? store.revocationCount(canvasId, user.userId)
        : 0;
      await assertCanvasAccess({
        userId: user?.userId ?? null,
        canvasId,
        level: "view",
      });
      if (disconnected || socket.connected === false) return;
      if (!wantedCanvases.has(canvasId)) return;
      if (user && store.revocationCount(canvasId, user.userId) !== revocationsSeen) {
        throw new NotAuthorizedError();
      }

      socket.join(canvasId);
      const newlyPresent = store.join(canvasId, user, socket.id);
      if (newlyPresent) {
        socket.to(canvasId).emit("presenceJoin", { canvasId, user });
      }
      socket.emit("presenceSnapshot", {
        canvasId,
        // Relays only reach sockets already in the room; locks and selections
        // ride the snapshot so late joiners see the current session state.
        annotationLocks: store.annotationLocksSnapshot(canvasId),
        selections: store.selectionsSnapshot(canvasId),
        inputFocuses: store.inputFocusesSnapshot(canvasId),
        users: store.snapshot(canvasId),
      });
    } catch (err) {
      if (err instanceof CanvasMutationError) {
        socket.emit("canvasMutationError", {
          event: "joinCanvas",
          code: err.code,
          message: err.message,
        });
      } else {
        console.error("Unexpected error in joinCanvas handler:", err);
      }
    }
  });

  wrapSocketHandler(socket, "leaveCanvas", async (data) => {
    const canvasId = data?.canvasId;
    if (typeof canvasId !== "string" || !canvasId) return;

    wantedCanvases.delete(canvasId);
    socket.leave(canvasId);
    const user = getPresenceUser(socket);
    if (!user) return;

    if (store.clearSelection(canvasId, user.userId, socket.id)) {
      socket.to(canvasId).emit("selectionPresence", {
        canvasId,
        userId: user.userId,
        items: [],
      });
    }
    if (store.clearInputFocus(canvasId, user.userId, socket.id)) {
      socket.to(canvasId).emit("inputFocusPresence", {
        canvasId,
        userId: user.userId,
        target: null,
      });
    }

    if (store.leave(canvasId, user.userId, socket.id)) {
      socket.to(canvasId).emit("presenceLeave", {
        canvasId,
        userId: user.userId,
      });
    }
  });

  // High-frequency presence relay. Room membership is the ONLY access check —
  // a deliberate, documented exception to the Canvas Mutation Gate convention:
  // the gate covers mutations and persisted relays; cursor positions are
  // session-scoped ephemera, and a DB hit per mousemove would not survive
  // production traffic. joinCanvas is the gate that controls room membership,
  // and revocation must eject sockets from the room (slice 3). Laser and
  // viewport events (slices 4-5) are meant to ride this same channel shape.
  wrapSocketHandler(socket, "cursorMove", async (data) => {
    const canvasId = data?.canvasId;
    if (typeof canvasId !== "string" || !canvasId) return;
    if (!socket.rooms.has(canvasId)) return;
    if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    // userId is stamped server-side; a client-supplied one is ignored.
    socket.to(canvasId).emit("cursorMove", {
      canvasId,
      userId: user.userId,
      x: data.x,
      y: data.y,
    });
  });

  // Fired when a client leaves the canvas *view* while staying in the canvas
  // room (e.g. drilling into a child draft): receivers prune the cursor
  // immediately instead of waiting out the idle fade. Same trust model as
  // cursorMove: room membership is the check, userId is stamped server-side.
  wrapSocketHandler(socket, "cursorLeave", async (data) => {
    const canvasId = data?.canvasId;
    if (typeof canvasId !== "string" || !canvasId) return;
    if (!socket.rooms.has(canvasId)) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    socket.to(canvasId).emit("cursorLeave", {
      canvasId,
      userId: user.userId,
    });
  });

  // Viewport broadcast (slice 4): same thin-relay trust model as cursorMove,
  // plus the store keeps the sender's last-known viewport so presence
  // snapshots can offer jump-to-viewport to late joiners immediately.
  wrapSocketHandler(socket, "viewportMove", async (data) => {
    const canvasId = data?.canvasId;
    if (typeof canvasId !== "string" || !canvasId) return;
    if (!socket.rooms.has(canvasId)) return;
    if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
    if (!Number.isFinite(data.zoom) || data.zoom <= 0) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    const viewport = { x: data.x, y: data.y, zoom: data.zoom };
    store.setViewport(canvasId, user.userId, viewport);
    socket.to(canvasId).emit("viewportMove", {
      canvasId,
      userId: user.userId,
      ...viewport,
    });
  });

  // Fired when a client leaves the canvas *view* while staying in the canvas
  // room (draft drilldown, canvas-to-canvas nav): the stored viewport is no
  // longer live, so jump-to-viewport must stop offering it. Like cursors,
  // the viewport is USER-scoped by design ("two tabs = follows the last tab
  // that moved"), so one tab's leave clears a viewport another tab may still
  // be broadcasting — it self-corrects on that tab's next viewportMove.
  wrapSocketHandler(socket, "viewportLeave", async (data) => {
    const canvasId = data?.canvasId;
    if (typeof canvasId !== "string" || !canvasId) return;
    if (!socket.rooms.has(canvasId)) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    store.clearViewport(canvasId, user.userId);
    socket.to(canvasId).emit("viewportLeave", {
      canvasId,
      userId: user.userId,
    });
  });

  // Selection is session ephemera, using the same room-membership trust
  // model as cursorMove. Invalid packets are quietly dropped as a whole.
  wrapSocketHandler(socket, "selectionPresence", async (data) => {
    const canvasId = data?.canvasId;
    if (typeof canvasId !== "string" || !socket.rooms.has(canvasId)) return;
    const parsed = SelectionPresenceSchema.safeParse(data);
    if (!parsed.success) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    const { items, reason } = parsed.data;
    if (reason === "leave") {
      if (
        items.length > 0 ||
        !store.clearSelection(canvasId, user.userId, socket.id)
      ) return;
    } else if (!store.setSelection(canvasId, user.userId, socket.id, items)) return;
    socket.to(canvasId).emit("selectionPresence", {
      canvasId,
      userId: user.userId,
      items,
    });
  });

  // Champion-input focus (which slot a coach's picker is open on). Same
  // presence-path trust model as selectionPresence: never a mutation, room
  // membership is the ACL, invalid packets are dropped whole. A "leave" only
  // clears a focus this socket owns, so a second tab can't erase the first.
  wrapSocketHandler(socket, "inputFocusPresence", async (data) => {
    const canvasId = data?.canvasId;
    if (typeof canvasId !== "string" || !socket.rooms.has(canvasId)) return;
    const parsed = InputFocusPresenceSchema.safeParse(data);
    if (!parsed.success) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    const { target, reason } = parsed.data;
    if (reason === "leave") {
      if (
        target !== null ||
        !store.clearInputFocus(canvasId, user.userId, socket.id)
      ) return;
    } else if (!store.setInputFocus(canvasId, user.userId, socket.id, target)) return;
    socket.to(canvasId).emit("inputFocusPresence", {
      canvasId,
      userId: user.userId,
      target,
    });
  });

  // Laser pointer points (slice 5): same thin-relay trust model as
  // cursorMove. Deliberately stateless server-side — a laser stroke is pure
  // session ephemera, so a late joiner simply doesn't see one in flight.
  wrapSocketHandler(socket, "laserPoint", async (data) => {
    const canvasId = data?.canvasId;
    if (typeof canvasId !== "string" || !canvasId) return;
    if (!socket.rooms.has(canvasId)) return;
    if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    socket.to(canvasId).emit("laserPoint", {
      canvasId,
      userId: user.userId,
      x: data.x,
      y: data.y,
    });
  });

  // Fired on Tab release (and on leaving the canvas view mid-stroke):
  // receivers close the sender's current stroke so the remaining tail fades
  // out and a quick re-press starts a fresh stroke instead of connecting to
  // the old one. Same trust model: room membership is the check, userId is
  // stamped server-side.
  wrapSocketHandler(socket, "laserEnd", async (data) => {
    const canvasId = data?.canvasId;
    if (typeof canvasId !== "string" || !canvasId) return;
    if (!socket.rooms.has(canvasId)) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    socket.to(canvasId).emit("laserEnd", {
      canvasId,
      userId: user.userId,
    });
  });

  // Advisory edit lock (design D12), on the same thin-relay trust model as
  // cursorMove: room membership is the access check and userId is stamped
  // server-side. Fired on focus AND periodically while editing, so a long edit
  // keeps refreshing its own lock against the inactivity timeout.
  wrapSocketHandler(socket, "annotationEditStart", async (data) => {
    const canvasId = data?.canvasId;
    const annotationId = data?.annotationId;
    if (typeof canvasId !== "string" || !canvasId) return;
    if (typeof annotationId !== "string" || !annotationId) return;
    if (!socket.rooms.has(canvasId)) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    // Sweep FIRST: an expired lock must not refuse a legitimate acquire.
    // There is no server-side timer by design — the sweep rides the next
    // request, which is the only moment anyone needs the answer — so this is
    // also the only thing that tells the expired holder's peers to stop
    // painting a lock that no longer exists.
    for (const expired of store.expireStaleAnnotationLocks(canvasId)) {
      socket.to(canvasId).emit("annotationLockChanged", {
        ...expired,
        userId: null,
      });
    }

    if (
      store.acquireAnnotationLock(
        canvasId,
        annotationId,
        user.userId,
        socket.id,
      )
    ) {
      socket.to(canvasId).emit("annotationLockChanged", {
        canvasId,
        annotationId,
        userId: user.userId,
      });
    } else {
      // Refused. Advisory, so this is a HINT to the requester and never a
      // block on the write: their PATCH still succeeds and LWW still decides.
      socket.emit("annotationLockDenied", { canvasId, annotationId });
    }
  });

  wrapSocketHandler(socket, "annotationEditEnd", async (data) => {
    const canvasId = data?.canvasId;
    const annotationId = data?.annotationId;
    if (typeof canvasId !== "string" || !canvasId) return;
    if (typeof annotationId !== "string" || !annotationId) return;
    const user = getPresenceUser(socket);
    if (!user) return;

    // Deliberately no room check: a client that left the view must still be
    // able to release; ownership in the store is the guard.
    if (store.releaseAnnotationLock(canvasId, annotationId, user.userId)) {
      socket.to(canvasId).emit("annotationLockChanged", {
        canvasId,
        annotationId,
        userId: null,
      });
    }
  });

  socket.on("disconnecting", () => {
    disconnected = true;
    wantedCanvases.clear();
    for (const { canvasId, userId } of store.clearInputFocusesOf(socket.id)) {
      socket.to(canvasId).emit("inputFocusPresence", { canvasId, userId, target: null });
    }
    for (const { canvasId, userId } of store.clearSelectionsOf(socket.id)) {
      socket.to(canvasId).emit("selectionPresence", { canvasId, userId, items: [] });
    }
    for (const { canvasId, annotationId } of store.releaseLocksOf(socket.id)) {
      socket.to(canvasId).emit("annotationLockChanged", {
        canvasId,
        annotationId,
        userId: null,
      });
    }
    for (const { canvasId, userId, departed } of store.leaveAll(socket.id)) {
      if (departed) {
        socket.to(canvasId).emit("presenceLeave", { canvasId, userId });
      }
    }
  });
}

module.exports = { setupPresenceHandlers };
