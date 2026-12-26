// The error boundary for every Socket.IO handler, the legacy draft-room
// handlers, and a process-level net for promise rejections nobody awaited.
//
// Socket.IO does not await listeners or catch their rejections, and Node 22
// exits on an unhandled rejection. Before this, any handler that threw took
// the whole server down. The easiest case needed no login: `joinRoom` with a
// non-UUID string ran Draft.findByPk on it, and Postgres rejected the cast.

const log = require("../utils/logger");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === "string" && UUID.test(value);

const INTERNAL_ERROR_ACK = Object.freeze({
  success: false,
  message: "Internal server error",
});

/**
 * Returns `wrapSocketHandler(socket, eventName, handler, flow)`, the function
 * every handler module registers its events through.
 *
 * A handler that throws or rejects is logged with its event and flow and
 * counted in the duration histogram with outcome "error". If the client sent
 * an acknowledgement callback (the last argument), it gets the usual
 * `{ success: false, message }` shape, so it isn't left waiting. Socket.IO
 * ignores a second call, so this is safe when the handler had already acked.
 * The socket stays connected and later events are handled as normal.
 *
 * `metrics` is read at event time: tracing.js may fill it in after this runs.
 */
function createSocketHandlerWrapper({ metrics = {}, logError = console.error } = {}) {
  return function wrapSocketHandler(socket, eventName, handler, flow = "canvas") {
    socket.on(eventName, async (...args) => {
      metrics.socketEvents?.add(1, { event: eventName, flow });
      const start = Date.now();
      let outcome = "ok";
      try {
        await handler(...args);
      } catch (error) {
        outcome = "error";
        logError(`[socket] ${flow}/${eventName} failed for ${socket.id}:`, error);
        const ack = args[args.length - 1];
        if (typeof ack === "function") {
          try {
            ack(INTERNAL_ERROR_ACK);
          } catch (ackError) {
            logError(`[socket] ${flow}/${eventName} ack failed:`, ackError);
          }
        }
      } finally {
        metrics.socketEventDuration?.record(Date.now() - start, {
          event: eventName,
          flow,
          outcome,
        });
      }
    });
  };
}

/**
 * The legacy draft-room events. They are unauthenticated: joining a room only
 * subscribes the socket to that draft's broadcasts and user count.
 * `deps` is injectable for tests.
 */
function setupRoomHandlers(io, socket, wrapSocketHandler, deps) {
  const { Draft, getRoomSize } = deps;
  // Joins whose draft lookup is still in flight. A leaveRoom in that window
  // cancels the join, so fast navigation can't leave the socket subscribed to
  // the draft it just left (the joinCanvas pattern).
  const pendingJoins = new Set();

  wrapSocketHandler(socket, "joinRoom", async (room) => {
    // Draft rooms only. Canvas rooms (named by canvasId) are ACL-gated behind
    // joinCanvas and carry presence identities, so refuse anything that isn't
    // a known draft. Check the shape before the lookup: Postgres rejects a
    // non-UUID id with an error, which used to crash the process.
    if (!isUuid(room)) return;
    pendingJoins.add(room);
    let draft;
    try {
      draft = await Draft.findByPk(room);
    } finally {
      // Still wanted only if no leaveRoom arrived meanwhile.
      if (!pendingJoins.delete(room)) draft = null;
    }
    if (!draft) return;
    socket.join(room);
    log.debug(`${socket.id} joined room: ${room}`);
    const roomSize = await getRoomSize(room);
    io.to(room).emit("userCountUpdate", roomSize);
  });

  wrapSocketHandler(socket, "leaveRoom", async (room) => {
    if (typeof room !== "string" || room === socket.id) return;
    pendingJoins.delete(room);
    // Only rooms this socket is in, and never its own id room.
    if (!socket.rooms.has(room)) return;
    socket.leave(room);
    log.debug(`${socket.id} left room: ${room}`);
    const roomSize = await getRoomSize(room);
    io.to(room).emit("userCountUpdate", roomSize);
  });

  // Synchronous listener: a throw here would be an uncaught exception, so
  // don't assume the adapter still holds the room.
  socket.on("disconnecting", () => {
    for (const room of socket.rooms) {
      if (room === socket.id) continue;
      const size = io.sockets.adapter.rooms.get(room)?.size ?? 1;
      io.to(room).emit("userCountUpdate", Math.max(0, size - 1));
    }
  });
}

/**
 * Puts the socket's lifecycle listeners (`disconnecting`, `disconnect`)
 * behind the same boundary. They are plain `socket.on` listeners, registered
 * by several modules, and a throw in one used to be an uncaught exception
 * (fatal) that also skipped every listener after it. Call this once, after
 * all handlers are registered: each listener is re-registered, in order,
 * with a guard that logs a synchronous throw or a returned rejection and lets
 * the next listener run.
 */
function guardLifecycleListeners(
  socket,
  { events = ["disconnecting", "disconnect"], logError = console.error } = {},
) {
  for (const event of events) {
    for (const listener of socket.listeners(event)) {
      socket.off(event, listener);
      socket.on(event, function guarded(...args) {
        const fail = (error) =>
          logError(`[socket] ${event} listener failed for ${socket.id}:`, error);
        try {
          const result = listener.apply(this, args);
          if (result && typeof result.then === "function") result.then(undefined, fail);
        } catch (error) {
          fail(error);
        }
      });
    }
  }
}

/**
 * Log promise rejections nobody awaited instead of letting Node 22 exit on
 * them. Express 4 does not forward a rejected async route to its error
 * handler either, so before this one failing query in a route crashed the
 * server; now that request fails on its own (and still needs its own catch
 * to answer). Uncaught *exceptions* stay fatal: the process state after one
 * is unknown. Returns a function that removes the listener.
 */
function installProcessErrorHandlers(proc = process, logError = console.error) {
  const onRejection = (reason) => {
    logError("[process] unhandled promise rejection (process kept running):", reason);
  };
  proc.on("unhandledRejection", onRejection);
  return () => proc.off("unhandledRejection", onRejection);
}

module.exports = {
  createSocketHandlerWrapper,
  setupRoomHandlers,
  guardLifecycleListeners,
  installProcessErrorHandlers,
  isUuid,
  INTERNAL_ERROR_ACK,
};
