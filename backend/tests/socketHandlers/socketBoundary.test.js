import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  createSocketHandlerWrapper,
  setupRoomHandlers,
  guardLifecycleListeners,
  installProcessErrorHandlers,
  isUuid,
  INTERNAL_ERROR_ACK,
} = require("../../socketHandlers/socketBoundary");

// Vitest fails the run on any unhandled rejection, so every test below that
// throws inside a handler also proves the error never escapes the boundary
// (in production an escaped rejection would now exit the process).

const DRAFT_ID = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";

function fakeSocket(id = "sock-1") {
  const socket = new EventEmitter();
  socket.id = id;
  socket.rooms = new Set([id]);
  socket.join = vi.fn((room) => socket.rooms.add(room));
  socket.leave = vi.fn((room) => socket.rooms.delete(room));
  return socket;
}

// Emit an event the way Socket.IO would and wait for the async listener.
async function fire(socket, event, ...args) {
  const done = socket.listeners(event).map((listener) => listener(...args));
  await Promise.all(done);
}

function fakeMetrics() {
  return {
    socketEvents: { add: vi.fn() },
    socketEventDuration: { record: vi.fn() },
  };
}

describe("createSocketHandlerWrapper", () => {
  it("catches a rejecting handler, logs it and answers the ack with the usual failure shape", async () => {
    const logError = vi.fn();
    const metrics = fakeMetrics();
    const wrap = createSocketHandlerWrapper({ metrics, logError });
    const socket = fakeSocket();
    wrap(socket, "boom", async () => {
      throw new Error('invalid input syntax for type uuid: "not-a-uuid"');
    }, "versus");

    const ack = vi.fn();
    await fire(socket, "boom", { any: "payload" }, ack);

    expect(ack).toHaveBeenCalledWith(INTERNAL_ERROR_ACK);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0][0]).toContain("versus/boom");
    expect(logError.mock.calls[0][0]).toContain("sock-1");
    expect(metrics.socketEvents.add).toHaveBeenCalledWith(1, { event: "boom", flow: "versus" });
    expect(metrics.socketEventDuration.record).toHaveBeenCalledWith(expect.any(Number), {
      event: "boom",
      flow: "versus",
      outcome: "error",
    });
  });

  it("catches a handler that throws synchronously", async () => {
    const logError = vi.fn();
    const wrap = createSocketHandlerWrapper({ logError });
    const socket = fakeSocket();
    wrap(socket, "sync", () => {
      throw new TypeError("cannot read properties of undefined");
    });
    await fire(socket, "sync");
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("keeps handling later events on the same socket after a failure", async () => {
    const wrap = createSocketHandlerWrapper({ logError: () => {} });
    const socket = fakeSocket();
    const seen = [];
    wrap(socket, "maybe", async (n) => {
      if (n === 1) throw new Error("first one fails");
      seen.push(n);
    });
    await fire(socket, "maybe", 1);
    await fire(socket, "maybe", 2);
    expect(seen).toEqual([2]);
  });

  it("does not ack when the last argument is not a callback, and survives an ack that throws", async () => {
    const logError = vi.fn();
    const wrap = createSocketHandlerWrapper({ logError });
    const socket = fakeSocket();
    wrap(socket, "noAck", async () => {
      throw new Error("x");
    });
    await fire(socket, "noAck", { not: "a function" });
    expect(logError).toHaveBeenCalledTimes(1);

    const badAck = vi.fn(() => {
      throw new Error("ack exploded");
    });
    await fire(socket, "noAck", {}, badAck);
    expect(badAck).toHaveBeenCalled();
    expect(logError).toHaveBeenCalledTimes(3);
  });

  it("records a successful event with outcome ok and never acks on success", async () => {
    const metrics = fakeMetrics();
    const wrap = createSocketHandlerWrapper({ metrics, logError: vi.fn() });
    const socket = fakeSocket();
    const ack = vi.fn();
    wrap(socket, "fine", async (_data, cb) => cb({ success: true }));
    await fire(socket, "fine", {}, ack);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledWith({ success: true });
    expect(metrics.socketEventDuration.record.mock.calls[0][1].outcome).toBe("ok");
  });

  it("reads metrics at event time, so tracing can fill them in later", async () => {
    const metrics = {};
    const wrap = createSocketHandlerWrapper({ metrics, logError: vi.fn() });
    const socket = fakeSocket();
    wrap(socket, "late", async () => {});
    Object.assign(metrics, fakeMetrics());
    await fire(socket, "late");
    expect(metrics.socketEvents.add).toHaveBeenCalled();
  });
});

describe("setupRoomHandlers", () => {
  function install({ findByPk = vi.fn().mockResolvedValue({ id: DRAFT_ID }), rooms = new Map() } = {}) {
    const logError = vi.fn();
    const wrap = createSocketHandlerWrapper({ logError });
    const socket = fakeSocket();
    const roomEmit = vi.fn();
    const io = { to: vi.fn(() => ({ emit: roomEmit })), sockets: { adapter: { rooms } } };
    const getRoomSize = vi.fn().mockResolvedValue(2);
    const Draft = { findByPk };
    setupRoomHandlers(io, socket, wrap, { Draft, getRoomSize });
    return { socket, io, roomEmit, getRoomSize, Draft, logError };
  }

  // The audit's crash: an unauthenticated joinRoom with a non-UUID string.
  it.each(["not-a-uuid", "", "'; DROP TABLE", `${DRAFT_ID}x`, 42, null, { id: DRAFT_ID }])(
    "ignores joinRoom(%j) without touching the database",
    async (room) => {
      const { socket, Draft, roomEmit, logError } = install();
      await fire(socket, "joinRoom", room);
      expect(Draft.findByPk).not.toHaveBeenCalled();
      expect(socket.join).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
      expect(logError).not.toHaveBeenCalled();
    },
  );

  it("joins a known draft room and broadcasts the user count", async () => {
    const { socket, io, roomEmit, Draft } = install();
    await fire(socket, "joinRoom", DRAFT_ID);
    expect(Draft.findByPk).toHaveBeenCalledWith(DRAFT_ID);
    expect(socket.join).toHaveBeenCalledWith(DRAFT_ID);
    expect(io.to).toHaveBeenCalledWith(DRAFT_ID);
    expect(roomEmit).toHaveBeenCalledWith("userCountUpdate", 2);
  });

  it("ignores a well-formed id that is not a draft", async () => {
    const { socket } = install({ findByPk: vi.fn().mockResolvedValue(null) });
    await fire(socket, "joinRoom", DRAFT_ID);
    expect(socket.join).not.toHaveBeenCalled();
  });

  it("survives the database rejecting the lookup (logged, socket left alone)", async () => {
    const { socket, logError } = install({
      findByPk: vi.fn().mockRejectedValue(new Error("Connection terminated unexpectedly")),
    });
    await fire(socket, "joinRoom", DRAFT_ID);
    expect(socket.join).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("the next valid join works after a failed one", async () => {
    const findByPk = vi
      .fn()
      .mockRejectedValueOnce(new Error("Connection terminated unexpectedly"))
      .mockResolvedValue({ id: DRAFT_ID });
    const { socket, roomEmit } = install({ findByPk });
    await fire(socket, "joinRoom", DRAFT_ID);
    await fire(socket, "joinRoom", DRAFT_ID);
    expect(socket.join).toHaveBeenCalledTimes(1);
    expect(roomEmit).toHaveBeenCalledWith("userCountUpdate", 2);
  });

  it("leaves only rooms the socket is in, never its own id room", async () => {
    const { socket, roomEmit } = install();
    await fire(socket, "leaveRoom", "never-joined");
    await fire(socket, "leaveRoom", socket.id);
    await fire(socket, "leaveRoom", { room: 1 });
    expect(socket.leave).not.toHaveBeenCalled();

    await fire(socket, "joinRoom", DRAFT_ID);
    await fire(socket, "leaveRoom", DRAFT_ID);
    expect(socket.leave).toHaveBeenCalledWith(DRAFT_ID);
    expect(roomEmit).toHaveBeenLastCalledWith("userCountUpdate", 2);
  });

  it("disconnecting does not throw when the adapter no longer has a room", () => {
    const rooms = new Map([[DRAFT_ID, new Set(["sock-1", "sock-2"])]]);
    const { socket, roomEmit } = install({ rooms });
    socket.rooms.add(DRAFT_ID).add("gone-room");
    expect(() => socket.emit("disconnecting", "transport close")).not.toThrow();
    expect(roomEmit).toHaveBeenCalledWith("userCountUpdate", 1);
    expect(roomEmit).toHaveBeenCalledWith("userCountUpdate", 0);
  });
});

describe("setupRoomHandlers: leaveRoom during a pending join", () => {
  it("cancels the join, so fast navigation doesn't leave the socket subscribed", async () => {
    let release;
    const findByPk = vi.fn(
      () => new Promise((resolve) => (release = () => resolve({ id: DRAFT_ID }))),
    );
    const wrap = createSocketHandlerWrapper({ logError: vi.fn() });
    const socket = fakeSocket();
    const io = { to: vi.fn(() => ({ emit: vi.fn() })), sockets: { adapter: { rooms: new Map() } } };
    setupRoomHandlers(io, socket, wrap, { Draft: { findByPk }, getRoomSize: async () => 1 });

    const joining = fire(socket, "joinRoom", DRAFT_ID);
    await fire(socket, "leaveRoom", DRAFT_ID);
    release();
    await joining;
    expect(socket.join).not.toHaveBeenCalled();
    expect(socket.rooms.has(DRAFT_ID)).toBe(false);

    // A later join (the user came back) works again.
    const again = fire(socket, "joinRoom", DRAFT_ID);
    release();
    await again;
    expect(socket.join).toHaveBeenCalledWith(DRAFT_ID);
  });
});

describe("guardLifecycleListeners", () => {
  it("keeps running later disconnect listeners after one throws, and logs it", () => {
    const socket = fakeSocket();
    const order = [];
    socket.on("disconnecting", () => {
      order.push("presence");
      throw new Error("presence cleanup failed");
    });
    socket.on("disconnecting", function () {
      order.push(this === socket ? "rooms(this ok)" : "rooms(this lost)");
    });
    socket.on("disconnect", (reason) => order.push(`metrics:${reason}`));
    const logError = vi.fn();
    guardLifecycleListeners(socket, { logError });

    expect(() => socket.emit("disconnecting", "transport close")).not.toThrow();
    socket.emit("disconnect", "transport close");
    expect(order).toEqual(["presence", "rooms(this ok)", "metrics:transport close"]);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0][0]).toContain("disconnecting listener failed for sock-1");
  });

  it("catches a rejection returned by an async lifecycle listener", async () => {
    const socket = fakeSocket();
    socket.on("disconnect", async () => {
      throw new Error("versus cleanup failed");
    });
    const logError = vi.fn();
    guardLifecycleListeners(socket, { logError });
    socket.emit("disconnect", "ping timeout");
    await new Promise((resolve) => setImmediate(resolve));
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("keeps the listener count and order", () => {
    const socket = fakeSocket();
    const a = () => {};
    const b = () => {};
    socket.on("disconnecting", a);
    socket.on("disconnecting", b);
    guardLifecycleListeners(socket, { logError: vi.fn() });
    expect(socket.listenerCount("disconnecting")).toBe(2);
    expect(socket.listeners("disconnecting")).not.toContain(a);
  });
});

describe("installProcessErrorHandlers", () => {
  it("logs an unhandled rejection with a label, then exits with code 1 so the platform restarts", () => {
    const proc = new EventEmitter();
    const logError = vi.fn();
    const exit = vi.fn();
    const remove = installProcessErrorHandlers(proc, logError, exit);
    const reason = new Error("route forgot to catch");
    proc.emit("unhandledRejection", reason, Promise.resolve());
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("unhandled promise rejection"), reason);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logError.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0]);
    remove();
    expect(proc.listenerCount("unhandledRejection")).toBe(0);
  });

  it("does not register for uncaught exceptions (Node's own fatal handling stays)", () => {
    const proc = new EventEmitter();
    installProcessErrorHandlers(proc, vi.fn(), vi.fn());
    expect(proc.listenerCount("uncaughtException")).toBe(0);
  });
});

describe("isUuid", () => {
  it("accepts any-case UUIDs and rejects everything else", () => {
    expect(isUuid(DRAFT_ID)).toBe(true);
    expect(isUuid(DRAFT_ID.toUpperCase())).toBe(true);
    expect(isUuid(`{${DRAFT_ID}}`)).toBe(false);
    expect(isUuid(undefined)).toBe(false);
  });
});
