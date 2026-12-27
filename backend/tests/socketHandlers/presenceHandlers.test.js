import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { UserCanvas } = require("../../models/Canvas");
const { setupPresenceHandlers } = require("../../socketHandlers/presenceHandlers");
const { createPresenceStore } = require("../../services/canvasPresence");
const {
  SelectionItemSchema,
  SelectionPresenceSchema,
  SelectionPresenceEventSchema,
  MAX_SELECTION_PRESENCE_ITEMS,
  InputFocusPresenceSchema,
  InputFocusPresenceEventSchema,
} = require("@draft-sim/shared-types");

const ALICE_ROW = {
  id: "u-alice",
  name: "Alice",
  display_name: "Ace",
  picture: "alice.png",
  email: "alice@example.com",
};

function buildFakeSocket(overrides = {}) {
  const handlers = new Map();
  const roomEmit = vi.fn();
  const socket = {
    id: overrides.id || "sock-1",
    user: "user" in overrides ? overrides.user : { dataValues: ALICE_ROW },
    rooms: new Set([overrides.id || "sock-1"]),
    emit: vi.fn(),
    to: vi.fn().mockReturnValue({ emit: roomEmit }),
    on: vi.fn((event, fn) => {
      handlers.set(event, fn);
    }),
  };
  socket.join = vi.fn((room) => {
    socket.rooms.add(room);
  });
  socket.leave = vi.fn((room) => {
    socket.rooms.delete(room);
  });
  return { socket, handlers, roomEmit };
}

function wrapSocketHandler(socket, eventName, handler) {
  socket.on(eventName, handler);
}

function installHandlers(overrides = {}, store = createPresenceStore()) {
  const { socket, handlers, roomEmit } = buildFakeSocket(overrides);
  setupPresenceHandlers(socket, store, wrapSocketHandler);
  return { socket, handlers, roomEmit, store };
}

// Presence payload derived from ALICE_ROW: display_name wins, email excluded.
const ALICE_PRESENCE = {
  userId: "u-alice",
  displayName: "Ace",
  picture: "alice.png",
};

// Snapshot entries additionally carry the last-known viewport (slice 4).
const ALICE_SNAPSHOT = { ...ALICE_PRESENCE, viewport: null };

function mockAccess(permissions) {
  vi.spyOn(UserCanvas, "findOne").mockResolvedValue(
    permissions ? { permissions } : null,
  );
}

beforeEach(() => {
  mockAccess("view");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("selectionPresence", () => {
  const items = ["draft", "group", "annotation", "pool"].map((kind) => ({ kind, id: `${kind}-1` }));
  const event = { canvasId: "c-1", userId: "u-alice", items };

  async function joined(overrides = {}, store = createPresenceStore()) {
    const installed = installHandlers(overrides, store);
    await installed.handlers.get("joinCanvas")({ canvasId: "c-1" });
    installed.socket.emit.mockClear();
    installed.socket.to.mockClear();
    installed.roomEmit.mockClear();
    return installed;
  }

  it("exports canonical schemas and the 500-item presence limit", () => {
    expect(MAX_SELECTION_PRESENCE_ITEMS).toBe(500);
    expect(SelectionItemSchema.parse(items[0])).toEqual(items[0]);
    expect(SelectionPresenceSchema.parse(event)).toEqual({ canvasId: "c-1", items });
    expect(SelectionPresenceSchema.parse({ canvasId: "c-1", items: [], reason: "leave" }))
      .toEqual({ canvasId: "c-1", items: [], reason: "leave" });
    expect(SelectionPresenceSchema.safeParse({ ...event, reason: "other" }).success).toBe(false);
    expect(SelectionPresenceEventSchema.parse(event)).toEqual(event);
    expect(SelectionPresenceEventSchema.safeParse({ canvasId: "c-1", items }).success).toBe(false);
  });

  it("broadcasts to the room except sender with server-stamped userId, without a new ACL lookup", async () => {
    const { socket, handlers, roomEmit, store } = await joined();
    UserCanvas.findOne.mockClear();
    await handlers.get("selectionPresence")({ ...event, userId: "spoofed" });
    expect(socket.to).toHaveBeenCalledExactlyOnceWith("c-1");
    expect(roomEmit).toHaveBeenCalledExactlyOnceWith("selectionPresence", event);
    expect(socket.emit).not.toHaveBeenCalled();
    expect(UserCanvas.findOne).not.toHaveBeenCalled();
    expect(store.selectionsSnapshot("c-1")).toEqual([{ userId: "u-alice", items }]);
  });

  it("ignores non-members and unauthenticated sockets", async () => {
    for (const overrides of [{}, { user: null }]) {
      const { socket, handlers, roomEmit, store } = installHandlers(overrides);
      if (overrides.user === null) socket.rooms.add("c-1");
      await handlers.get("selectionPresence")(event);
      expect(roomEmit).not.toHaveBeenCalled();
      expect(store.selectionsSnapshot("c-1")).toEqual([]);
    }
  });

  it.each([
    ["missing", undefined], ["null", null], ["non-array", {}],
    ["null item", [null]], ["invalid kind", [{ kind: "connection", id: "x" }]],
    ["empty id", [{ kind: "draft", id: "" }]],
    ["non-string id", [{ kind: "pool", id: 1 }]], ["missing kind", [{ id: "x" }]],
    ["mixed valid/invalid", [items[0], { kind: "draft", id: "" }]],
    ["501 items", Array(501).fill(items[0])],
  ])("drops %s without changing stored selection", async (_label, invalid) => {
    const { socket, handlers, roomEmit, store } = await joined();
    await handlers.get("selectionPresence")(event);
    roomEmit.mockClear();
    await handlers.get("selectionPresence")({ canvasId: "c-1", items: invalid });
    expect(roomEmit).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalled();
    expect(store.selectionsSnapshot("c-1")).toEqual([{ userId: "u-alice", items }]);
  });

  it("accepts exactly 500 and broadcasts an explicit empty clear", async () => {
    const { handlers, roomEmit, store } = await joined();
    await handlers.get("selectionPresence")({ canvasId: "c-1", items: Array(500).fill(items[0]) });
    expect(store.selectionsSnapshot("c-1")[0].items).toHaveLength(500);
    await handlers.get("selectionPresence")({ canvasId: "c-1", items: [] });
    expect(roomEmit).toHaveBeenLastCalledWith("selectionPresence", { ...event, items: [] });
    expect(store.selectionsSnapshot("c-1")).toEqual([]);
  });

  it("carries current selections in a late joiner's snapshot", async () => {
    const first = await joined();
    await first.handlers.get("selectionPresence")(event);
    const second = installHandlers({ id: "s-2" }, first.store);
    await second.handlers.get("joinCanvas")({ canvasId: "c-1" });
    expect(second.socket.emit).toHaveBeenCalledWith("presenceSnapshot", {
      canvasId: "c-1", users: [ALICE_SNAPSHOT], annotationLocks: [],
      selections: [{ userId: "u-alice", items }], inputFocuses: [],
    });
  });

  it("view leave clears and broadcasts only from the owning tab, while plain deselect is user-scoped", async () => {
    const first = await joined({ id: "s-1" });
    const second = await joined({ id: "s-2" }, first.store);
    await first.handlers.get("selectionPresence")(event);
    await second.handlers.get("selectionPresence")(event);
    first.roomEmit.mockClear();
    second.roomEmit.mockClear();
    const leave = { canvasId: "c-1", items: [], reason: "leave" };
    await first.handlers.get("selectionPresence")(leave);
    expect(first.roomEmit).not.toHaveBeenCalled();
    expect(first.store.selectionsSnapshot("c-1")).toEqual([{ userId: "u-alice", items }]);
    await second.handlers.get("selectionPresence")(leave);
    expect(second.roomEmit).toHaveBeenCalledExactlyOnceWith("selectionPresence", { ...event, items: [] });
    expect(first.store.selectionsSnapshot("c-1")).toEqual([]);
    second.roomEmit.mockClear();
    await second.handlers.get("selectionPresence")(leave);
    expect(second.roomEmit).not.toHaveBeenCalled();
    await second.handlers.get("selectionPresence")(event);
    first.roomEmit.mockClear();
    await first.handlers.get("selectionPresence")({ canvasId: "c-1", items: [] });
    expect(first.roomEmit).toHaveBeenCalledExactlyOnceWith("selectionPresence", { ...event, items: [] });
    expect(first.store.selectionsSnapshot("c-1")).toEqual([]);
  });

  it("drops a leave reason carrying non-empty items", async () => {
    const { handlers, roomEmit, store } = await joined();
    await handlers.get("selectionPresence")(event);
    roomEmit.mockClear();
    await handlers.get("selectionPresence")({ ...event, reason: "leave" });
    expect(roomEmit).not.toHaveBeenCalled();
    expect(store.selectionsSnapshot("c-1")).toEqual([{ userId: "u-alice", items }]);
  });

  it.each(["leaveCanvas", "disconnecting"])("%s clears only the socket owning the last selection", async (departure) => {
    const store = createPresenceStore();
    const first = await joined({ id: "s-1" }, store);
    const second = await joined({ id: "s-2" }, store);
    await first.handlers.get("selectionPresence")(event);
    await second.handlers.get("selectionPresence")(event);
    first.roomEmit.mockClear();
    second.roomEmit.mockClear();
    await first.handlers.get(departure)({ canvasId: "c-1" });
    expect(first.roomEmit).not.toHaveBeenCalledWith("selectionPresence", expect.anything());
    expect(store.selectionsSnapshot("c-1")).toHaveLength(1);
    // Keep a third tab present: owner departure must clear even without presenceLeave.
    await joined({ id: "s-3" }, store);
    await second.handlers.get(departure)({ canvasId: "c-1" });
    expect(second.roomEmit).toHaveBeenCalledExactlyOnceWith("selectionPresence", { ...event, items: [] });
    expect(store.selectionsSnapshot("c-1")).toEqual([]);
  });

  it("disconnect clears owned selections in every canvas", async () => {
    const { handlers, roomEmit, store } = await joined();
    await handlers.get("joinCanvas")({ canvasId: "c-2" });
    await handlers.get("selectionPresence")(event);
    await handlers.get("selectionPresence")({ ...event, canvasId: "c-2" });
    roomEmit.mockClear();
    handlers.get("disconnecting")();
    expect(roomEmit).toHaveBeenCalledWith("selectionPresence", { ...event, items: [] });
    expect(roomEmit).toHaveBeenCalledWith("selectionPresence", { ...event, canvasId: "c-2", items: [] });
    expect(store.selectionsSnapshot("c-1")).toEqual([]);
    expect(store.selectionsSnapshot("c-2")).toEqual([]);
  });
});

describe("inputFocusPresence", () => {
  const target = { kind: "draftSlot", draftId: "d-1", pickIndex: 7 };
  const event = { canvasId: "c-1", userId: "u-alice", target };
  const cleared = { ...event, target: null };

  async function joined(overrides = {}, store = createPresenceStore()) {
    const installed = installHandlers(overrides, store);
    await installed.handlers.get("joinCanvas")({ canvasId: "c-1" });
    installed.socket.emit.mockClear();
    installed.socket.to.mockClear();
    installed.roomEmit.mockClear();
    return installed;
  }

  it("exports the schemas", () => {
    expect(InputFocusPresenceSchema.parse({ canvasId: "c-1", target })).toEqual({ canvasId: "c-1", target });
    expect(InputFocusPresenceSchema.parse({ canvasId: "c-1", target: null, reason: "leave" }))
      .toEqual({ canvasId: "c-1", target: null, reason: "leave" });
    expect(InputFocusPresenceEventSchema.parse(event)).toEqual(event);
    expect(InputFocusPresenceEventSchema.safeParse({ canvasId: "c-1", target }).success).toBe(false);
  });

  it("relays to the room except the sender with a server-stamped userId and no ACL lookup", async () => {
    const { socket, handlers, roomEmit, store } = await joined();
    UserCanvas.findOne.mockClear();
    await handlers.get("inputFocusPresence")({ canvasId: "c-1", target, userId: "spoofed" });
    expect(socket.to).toHaveBeenCalledExactlyOnceWith("c-1");
    expect(roomEmit).toHaveBeenCalledExactlyOnceWith("inputFocusPresence", event);
    expect(socket.emit).not.toHaveBeenCalled();
    expect(UserCanvas.findOne).not.toHaveBeenCalled();
    expect(store.inputFocusesSnapshot("c-1")).toEqual([{ userId: "u-alice", target }]);
  });

  it("ignores non-members and unauthenticated sockets", async () => {
    for (const overrides of [{}, { user: null }]) {
      const { socket, handlers, roomEmit, store } = installHandlers(overrides);
      if (overrides.user === null) socket.rooms.add("c-1");
      await handlers.get("inputFocusPresence")({ canvasId: "c-1", target });
      expect(roomEmit).not.toHaveBeenCalled();
      expect(store.inputFocusesSnapshot("c-1")).toEqual([]);
    }
  });

  it("relays a pool role picker focus", async () => {
    const { handlers, roomEmit, store } = await joined();
    const poolTarget = { kind: "poolRole", placementId: "p-1", role: "mid" };
    await handlers.get("inputFocusPresence")({ canvasId: "c-1", target: poolTarget });
    expect(roomEmit).toHaveBeenCalledExactlyOnceWith("inputFocusPresence", {
      ...event,
      target: poolTarget,
    });
    expect(store.inputFocusesSnapshot("c-1")).toEqual([{ userId: "u-alice", target: poolTarget }]);
  });

  it.each([
    ["missing", undefined],
    ["unknown kind", { kind: "note", draftId: "d-1", pickIndex: 0 }],
    ["poolRole with slot fields", { kind: "poolRole", draftId: "d-1", pickIndex: 0 }],
    ["poolRole with an unknown role", { kind: "poolRole", placementId: "p-1", role: "bot" }],
    ["poolRole with empty placementId", { kind: "poolRole", placementId: "", role: "mid" }],
    ["empty draftId", { ...target, draftId: "" }],
    ["negative index", { ...target, pickIndex: -1 }],
    ["index 20", { ...target, pickIndex: 20 }],
    ["fractional index", { ...target, pickIndex: 1.5 }],
  ])("drops %s without changing the stored focus", async (_label, invalid) => {
    const { handlers, roomEmit, store } = await joined();
    await handlers.get("inputFocusPresence")({ canvasId: "c-1", target });
    roomEmit.mockClear();
    await handlers.get("inputFocusPresence")({ canvasId: "c-1", target: invalid });
    expect(roomEmit).not.toHaveBeenCalled();
    expect(store.inputFocusesSnapshot("c-1")).toEqual([{ userId: "u-alice", target }]);
  });

  it("broadcasts a null target as a clear", async () => {
    const { handlers, roomEmit, store } = await joined();
    await handlers.get("inputFocusPresence")({ canvasId: "c-1", target });
    await handlers.get("inputFocusPresence")({ canvasId: "c-1", target: null });
    expect(roomEmit).toHaveBeenLastCalledWith("inputFocusPresence", cleared);
    expect(store.inputFocusesSnapshot("c-1")).toEqual([]);
  });

  it("carries current focuses in a late joiner's snapshot", async () => {
    const first = await joined();
    await first.handlers.get("inputFocusPresence")({ canvasId: "c-1", target });
    const second = installHandlers({ id: "s-2" }, first.store);
    await second.handlers.get("joinCanvas")({ canvasId: "c-1" });
    expect(second.socket.emit).toHaveBeenCalledWith("presenceSnapshot", expect.objectContaining({
      canvasId: "c-1", inputFocuses: [{ userId: "u-alice", target }],
    }));
  });

  it("a view leave clears only from the owning tab, and never with a target", async () => {
    const first = await joined({ id: "s-1" });
    const second = await joined({ id: "s-2" }, first.store);
    await first.handlers.get("inputFocusPresence")({ canvasId: "c-1", target });
    await second.handlers.get("inputFocusPresence")({ canvasId: "c-1", target });
    first.roomEmit.mockClear();
    second.roomEmit.mockClear();
    const leave = { canvasId: "c-1", target: null, reason: "leave" };
    await first.handlers.get("inputFocusPresence")(leave);
    expect(first.roomEmit).not.toHaveBeenCalled();
    await second.handlers.get("inputFocusPresence")({ canvasId: "c-1", target, reason: "leave" });
    expect(second.roomEmit).not.toHaveBeenCalled();
    expect(first.store.inputFocusesSnapshot("c-1")).toEqual([{ userId: "u-alice", target }]);
    await second.handlers.get("inputFocusPresence")(leave);
    expect(second.roomEmit).toHaveBeenCalledExactlyOnceWith("inputFocusPresence", cleared);
    expect(first.store.inputFocusesSnapshot("c-1")).toEqual([]);
  });

  it.each(["leaveCanvas", "disconnecting"])("%s clears only the socket owning the focus", async (departure) => {
    const store = createPresenceStore();
    const first = await joined({ id: "s-1" }, store);
    const second = await joined({ id: "s-2" }, store);
    await first.handlers.get("inputFocusPresence")({ canvasId: "c-1", target });
    await second.handlers.get("inputFocusPresence")({ canvasId: "c-1", target });
    first.roomEmit.mockClear();
    await first.handlers.get(departure)({ canvasId: "c-1" });
    expect(first.roomEmit).not.toHaveBeenCalledWith("inputFocusPresence", expect.anything());
    expect(store.inputFocusesSnapshot("c-1")).toHaveLength(1);
    await joined({ id: "s-3" }, store);
    await second.handlers.get(departure)({ canvasId: "c-1" });
    expect(second.roomEmit).toHaveBeenCalledWith("inputFocusPresence", cleared);
    expect(store.inputFocusesSnapshot("c-1")).toEqual([]);
  });
});

describe("setupPresenceHandlers", () => {
  it("registers joinCanvas, leaveCanvas and disconnecting", () => {
    const { handlers } = installHandlers();
    expect([...handlers.keys()].sort()).toEqual([
      "annotationEditEnd",
      "annotationEditStart",
      "cursorLeave",
      "cursorMove",
      "disconnecting",
      "inputFocusPresence",
      "joinCanvas",
      "laserEnd",
      "laserPoint",
      "leaveCanvas",
      "selectionPresence",
      "viewportLeave",
      "viewportMove",
    ]);
  });

  it("joinCanvas with view access joins the room, broadcasts presenceJoin and returns a snapshot", async () => {
    const { socket, handlers, roomEmit } = installHandlers();

    await handlers.get("joinCanvas")({ canvasId: "c-1" });

    expect(socket.join).toHaveBeenCalledWith("c-1");
    expect(socket.to).toHaveBeenCalledWith("c-1");
    expect(roomEmit).toHaveBeenCalledWith("presenceJoin", {
      canvasId: "c-1",
      user: ALICE_PRESENCE,
    });
    expect(socket.emit).toHaveBeenCalledWith("presenceSnapshot", {
      canvasId: "c-1",
      selections: [], inputFocuses: [],
      annotationLocks: [],
      users: [ALICE_SNAPSHOT],
    });
  });

  it("presence payload never contains the email", async () => {
    const { socket, handlers } = installHandlers();

    await handlers.get("joinCanvas")({ canvasId: "c-1" });

    const [, snapshot] = socket.emit.mock.calls.find(
      ([event]) => event === "presenceSnapshot",
    );
    for (const user of snapshot.users) {
      expect(user).not.toHaveProperty("email");
    }
  });

  it("falls back to name when display_name is null", async () => {
    const { socket, handlers } = installHandlers({
      user: { dataValues: { ...ALICE_ROW, display_name: null } },
    });

    await handlers.get("joinCanvas")({ canvasId: "c-1" });

    expect(socket.emit).toHaveBeenCalledWith("presenceSnapshot", {
      canvasId: "c-1",
      selections: [], inputFocuses: [],
      annotationLocks: [],
      users: [{ ...ALICE_SNAPSHOT, displayName: "Alice" }],
    });
  });

  it("an anonymous socket gets NOT_AUTHENTICATED and does not join", async () => {
    const { socket, handlers } = installHandlers({ user: undefined });

    await handlers.get("joinCanvas")({ canvasId: "c-1" });

    expect(socket.join).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith("canvasMutationError", {
      event: "joinCanvas",
      code: "NOT_AUTHENTICATED",
      message: "Authentication required",
    });
  });

  it("a user without access gets NOT_AUTHORIZED and does not join", async () => {
    mockAccess(null);
    const { socket, handlers, roomEmit } = installHandlers();

    await handlers.get("joinCanvas")({ canvasId: "c-1" });

    expect(socket.join).not.toHaveBeenCalled();
    expect(roomEmit).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith("canvasMutationError", {
      event: "joinCanvas",
      code: "NOT_AUTHORIZED",
      message: "Not authorized",
    });
  });

  it("joinCanvas without a canvasId is an INVALID_MUTATION", async () => {
    const { socket, handlers } = installHandlers();

    await handlers.get("joinCanvas")({});

    expect(socket.join).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith(
      "canvasMutationError",
      expect.objectContaining({ event: "joinCanvas", code: "INVALID_MUTATION" }),
    );
  });

  it("joinCanvas with a non-string canvasId is an INVALID_MUTATION", async () => {
    const { socket, handlers } = installHandlers();

    await handlers.get("joinCanvas")({ canvasId: { nested: true } });

    expect(socket.join).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith(
      "canvasMutationError",
      expect.objectContaining({ event: "joinCanvas", code: "INVALID_MUTATION" }),
    );
  });

  it("displayName falls back to 'Unknown' when display_name and name are blank", async () => {
    const { socket, handlers } = installHandlers({
      user: { dataValues: { ...ALICE_ROW, display_name: null, name: "" } },
    });

    await handlers.get("joinCanvas")({ canvasId: "c-1" });

    expect(socket.emit).toHaveBeenCalledWith("presenceSnapshot", {
      canvasId: "c-1",
      selections: [], inputFocuses: [],
      annotationLocks: [],
      users: [{ ...ALICE_SNAPSHOT, displayName: "Unknown" }],
    });
  });

  it("a revocation processed during the pending access check cancels the join", async () => {
    let releaseAccessCheck;
    vi.spyOn(UserCanvas, "findOne").mockReturnValue(
      new Promise((resolve) => {
        releaseAccessCheck = () => resolve({ permissions: "view" });
      }),
    );
    const { socket, handlers, roomEmit, store } = installHandlers();

    const pendingJoin = handlers.get("joinCanvas")({ canvasId: "c-1" });
    // Revocation lands while the ACL lookup is in flight: the lookup read
    // the pre-delete row, so its stale success must not grant room entry.
    store.markRevoked("c-1", "u-alice");
    releaseAccessCheck();
    await pendingJoin;

    expect(socket.join).not.toHaveBeenCalled();
    expect(roomEmit).not.toHaveBeenCalled();
    expect(store.snapshot("c-1")).toEqual([]);
    expect(socket.emit).toHaveBeenCalledWith(
      "canvasMutationError",
      expect.objectContaining({ event: "joinCanvas", code: "NOT_AUTHORIZED" }),
    );
  });

  it("a revocation on a different canvas does not cancel the join", async () => {
    let releaseAccessCheck;
    vi.spyOn(UserCanvas, "findOne").mockReturnValue(
      new Promise((resolve) => {
        releaseAccessCheck = () => resolve({ permissions: "view" });
      }),
    );
    const { socket, handlers, store } = installHandlers();

    const pendingJoin = handlers.get("joinCanvas")({ canvasId: "c-1" });
    store.markRevoked("c-2", "u-alice");
    releaseAccessCheck();
    await pendingJoin;

    expect(socket.join).toHaveBeenCalledWith("c-1");
  });

  it("a leaveCanvas processed during the pending access check cancels the join", async () => {
    let releaseAccessCheck;
    vi.spyOn(UserCanvas, "findOne").mockReturnValue(
      new Promise((resolve) => {
        releaseAccessCheck = () => resolve({ permissions: "view" });
      }),
    );
    const { socket, handlers, roomEmit, store } = installHandlers();

    const pendingJoin = handlers.get("joinCanvas")({ canvasId: "c-1" });
    await handlers.get("leaveCanvas")({ canvasId: "c-1" });
    releaseAccessCheck();
    await pendingJoin;

    expect(socket.join).not.toHaveBeenCalled();
    expect(roomEmit).not.toHaveBeenCalled();
    expect(store.snapshot("c-1")).toEqual([]);
  });

  it("a disconnect during the pending access check leaves no ghost, and a reconnect joins cleanly", async () => {
    let releaseAccessCheck;
    vi.spyOn(UserCanvas, "findOne").mockReturnValueOnce(
      new Promise((resolve) => {
        releaseAccessCheck = () => resolve({ permissions: "view" });
      }),
    );
    const store = createPresenceStore();
    const dropped = installHandlers({ id: "sock-dropped" }, store);

    const pendingJoin = dropped.handlers.get("joinCanvas")({ canvasId: "c-1" });
    // The connection drops while the ACL lookup is in flight: the disconnect
    // cleanup runs first and finds nothing to remove.
    dropped.handlers.get("disconnecting")();
    releaseAccessCheck();
    await pendingJoin;

    expect(dropped.socket.join).not.toHaveBeenCalled();
    expect(dropped.roomEmit).not.toHaveBeenCalled();
    expect(dropped.socket.emit).not.toHaveBeenCalledWith("presenceSnapshot", expect.anything());
    expect(store.snapshot("c-1")).toEqual([]);

    // The client reconnects on a new socket and joins again.
    const reconnected = installHandlers({ id: "sock-reconnected" }, store);
    await reconnected.handlers.get("joinCanvas")({ canvasId: "c-1" });
    expect(reconnected.socket.join).toHaveBeenCalledWith("c-1");
    expect(store.snapshot("c-1")).toEqual([ALICE_SNAPSHOT]);

    reconnected.handlers.get("disconnecting")();
    expect(store.snapshot("c-1")).toEqual([]);
  });

  it("a join that finishes on an already-closed socket is dropped", async () => {
    const { socket, handlers, store } = installHandlers();
    socket.connected = false;

    await handlers.get("joinCanvas")({ canvasId: "c-1" });

    expect(socket.join).not.toHaveBeenCalled();
    expect(store.snapshot("c-1")).toEqual([]);
  });

  it("1000 joins dropped mid-check leave no ghosts", async () => {
    const store = createPresenceStore();
    const releases = [];
    vi.spyOn(UserCanvas, "findOne").mockImplementation(
      () => new Promise((resolve) => releases.push(() => resolve({ permissions: "view" }))),
    );
    const pending = [];
    for (let i = 0; i < 1000; i++) {
      const { handlers } = installHandlers(
        { id: `sock-${i}`, user: { dataValues: { ...ALICE_ROW, id: `u-${i}` } } },
        store,
      );
      pending.push(handlers.get("joinCanvas")({ canvasId: "c-1" }));
      handlers.get("disconnecting")();
    }
    releases.forEach((release) => release());
    await Promise.all(pending);

    expect(store.snapshot("c-1")).toEqual([]);
  });

  it("a second socket of the same user joins the room without re-broadcasting presenceJoin", async () => {
    const store = createPresenceStore();
    const first = installHandlers({ id: "sock-1" }, store);
    const second = installHandlers({ id: "sock-2" }, store);

    await first.handlers.get("joinCanvas")({ canvasId: "c-1" });
    await second.handlers.get("joinCanvas")({ canvasId: "c-1" });

    expect(second.socket.join).toHaveBeenCalledWith("c-1");
    expect(second.roomEmit).not.toHaveBeenCalled();
    expect(second.socket.emit).toHaveBeenCalledWith("presenceSnapshot", {
      canvasId: "c-1",
      selections: [], inputFocuses: [],
      annotationLocks: [],
      users: [ALICE_SNAPSHOT],
    });
  });

  it("leaveCanvas leaves the room and broadcasts presenceLeave when the last socket departs", async () => {
    const { socket, handlers, roomEmit } = installHandlers();
    await handlers.get("joinCanvas")({ canvasId: "c-1" });
    roomEmit.mockClear();

    await handlers.get("leaveCanvas")({ canvasId: "c-1" });

    expect(socket.leave).toHaveBeenCalledWith("c-1");
    expect(roomEmit).toHaveBeenCalledWith("presenceLeave", {
      canvasId: "c-1",
      userId: "u-alice",
    });
  });

  it("leaveCanvas does not broadcast while another socket of the user remains", async () => {
    const store = createPresenceStore();
    const first = installHandlers({ id: "sock-1" }, store);
    const second = installHandlers({ id: "sock-2" }, store);
    await first.handlers.get("joinCanvas")({ canvasId: "c-1" });
    await second.handlers.get("joinCanvas")({ canvasId: "c-1" });

    await first.handlers.get("leaveCanvas")({ canvasId: "c-1" });

    expect(first.socket.leave).toHaveBeenCalledWith("c-1");
    const leaveEvents = first.roomEmit.mock.calls.filter(
      ([event]) => event === "presenceLeave",
    );
    expect(leaveEvents).toEqual([]);
  });

  it("disconnecting broadcasts presenceLeave for every canvas the socket departed", async () => {
    const { handlers, roomEmit } = installHandlers();
    await handlers.get("joinCanvas")({ canvasId: "c-1" });
    await handlers.get("joinCanvas")({ canvasId: "c-2" });
    roomEmit.mockClear();

    handlers.get("disconnecting")();

    expect(roomEmit).toHaveBeenCalledWith("presenceLeave", {
      canvasId: "c-1",
      userId: "u-alice",
    });
    expect(roomEmit).toHaveBeenCalledWith("presenceLeave", {
      canvasId: "c-2",
      userId: "u-alice",
    });
  });

  describe("annotation edit locks", () => {
    async function joinedSocket(overrides = {}, store = createPresenceStore()) {
      const installed = installHandlers(overrides, store);
      await installed.handlers.get("joinCanvas")({ canvasId: "c-1" });
      installed.socket.to.mockClear();
      installed.socket.emit.mockClear();
      installed.roomEmit.mockClear();
      return installed;
    }

    it("broadcasts the server-stamped holder on start", async () => {
      const { handlers, roomEmit } = await joinedSocket();

      await handlers.get("annotationEditStart")({
        canvasId: "c-1",
        annotationId: "note-1",
        userId: "u-spoofed",
      });

      expect(roomEmit).toHaveBeenCalledWith("annotationLockChanged", {
        canvasId: "c-1",
        annotationId: "note-1",
        userId: "u-alice",
      });
    });

    it("ignores a start from a socket not in the room", async () => {
      const { socket, handlers, roomEmit } = installHandlers();

      await handlers.get("annotationEditStart")({
        canvasId: "c-1",
        annotationId: "note-1",
      });

      expect(socket.emit).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("clears the holder on end even after the socket leaves the room", async () => {
      const { socket, handlers, roomEmit } = await joinedSocket();
      await handlers.get("annotationEditStart")({
        canvasId: "c-1",
        annotationId: "note-1",
      });
      socket.rooms.delete("c-1");
      roomEmit.mockClear();

      await handlers.get("annotationEditEnd")({
        canvasId: "c-1",
        annotationId: "note-1",
      });

      expect(roomEmit).toHaveBeenCalledWith("annotationLockChanged", {
        canvasId: "c-1",
        annotationId: "note-1",
        userId: null,
      });
    });

    it("emits nothing when a non-holder ends an edit", async () => {
      const store = createPresenceStore();
      store.acquireAnnotationLock("c-1", "note-1", "u-bob", "sock-bob");
      const { socket, handlers, roomEmit } = installHandlers({}, store);

      await handlers.get("annotationEditEnd")({
        canvasId: "c-1",
        annotationId: "note-1",
      });

      expect(socket.emit).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("carries a held lock in a second socket's join snapshot", async () => {
      const store = createPresenceStore();
      const first = await joinedSocket({ id: "sock-1" }, store);
      await first.handlers.get("annotationEditStart")({
        canvasId: "c-1",
        annotationId: "note-1",
      });
      const second = installHandlers({ id: "sock-2" }, store);

      await second.handlers.get("joinCanvas")({ canvasId: "c-1" });

      expect(second.socket.emit).toHaveBeenCalledWith("presenceSnapshot", {
        canvasId: "c-1",
        selections: [], inputFocuses: [],
        annotationLocks: [{ annotationId: "note-1", userId: "u-alice" }],
        users: [ALICE_SNAPSHOT],
      });
    });

    it("releases and broadcasts locks on disconnect", async () => {
      const { handlers, roomEmit, store } = await joinedSocket();
      await handlers.get("annotationEditStart")({
        canvasId: "c-1",
        annotationId: "note-1",
      });
      roomEmit.mockClear();

      handlers.get("disconnecting")();

      expect(roomEmit).toHaveBeenCalledWith("annotationLockChanged", {
        canvasId: "c-1",
        annotationId: "note-1",
        userId: null,
      });
      expect(store.annotationLocksSnapshot("c-1")).toEqual([]);
    });

    // There is no server-side timer by design: the sweep rides the next
    // start, which is the only moment anyone needs the answer. Without the
    // broadcast half, the expiring holder's peers would keep painting a lock
    // that no longer exists and no later event would ever correct them.
    it("sweeps an expired lock, broadcasting its release before acquiring", async () => {
      const store = createPresenceStore();
      store.acquireAnnotationLock(
        "c-1",
        "note-stale",
        "u-bob",
        "sock-bob",
        Date.now() - 61_000,
      );
      const { handlers, roomEmit } = await joinedSocket({}, store);

      await handlers.get("annotationEditStart")({
        canvasId: "c-1",
        annotationId: "note-1",
      });

      expect(roomEmit).toHaveBeenCalledWith("annotationLockChanged", {
        canvasId: "c-1",
        annotationId: "note-stale",
        userId: null,
      });
      expect(roomEmit).toHaveBeenLastCalledWith("annotationLockChanged", {
        canvasId: "c-1",
        annotationId: "note-1",
        userId: "u-alice",
      });
    });

    // The sweep must not block the acquire it precedes: Bob's stale hold on
    // this very note is the case the sweep exists for.
    it("grants the note a sweep just freed", async () => {
      const store = createPresenceStore();
      store.acquireAnnotationLock(
        "c-1",
        "note-1",
        "u-bob",
        "sock-bob",
        Date.now() - 61_000,
      );
      const { socket, handlers, roomEmit } = await joinedSocket({}, store);

      await handlers.get("annotationEditStart")({
        canvasId: "c-1",
        annotationId: "note-1",
      });

      expect(socket.emit).not.toHaveBeenCalledWith(
        "annotationLockDenied",
        expect.anything(),
      );
      expect(roomEmit).toHaveBeenLastCalledWith("annotationLockChanged", {
        canvasId: "c-1",
        annotationId: "note-1",
        userId: "u-alice",
      });
    });

    it("denies a refused acquire without broadcasting a lock change", async () => {
      const store = createPresenceStore();
      store.acquireAnnotationLock("c-1", "note-1", "u-bob", "sock-bob");
      const { socket, handlers, roomEmit } = await joinedSocket({}, store);

      await handlers.get("annotationEditStart")({
        canvasId: "c-1",
        annotationId: "note-1",
      });

      expect(socket.emit).toHaveBeenCalledWith("annotationLockDenied", {
        canvasId: "c-1",
        annotationId: "note-1",
      });
      expect(roomEmit).not.toHaveBeenCalled();
    });
  });

  describe("cursorMove relay", () => {
    async function joinedSocket(overrides = {}) {
      const installed = installHandlers(overrides);
      await installed.handlers.get("joinCanvas")({ canvasId: "c-1" });
      installed.socket.to.mockClear();
      installed.roomEmit.mockClear();
      vi.mocked(UserCanvas.findOne).mockClear();
      return installed;
    }

    it("relays cursorMove to the room excluding the sender", async () => {
      const { socket, handlers, roomEmit } = await joinedSocket();

      await handlers.get("cursorMove")({ canvasId: "c-1", x: 120.5, y: -40 });

      expect(socket.to).toHaveBeenCalledWith("c-1");
      expect(roomEmit).toHaveBeenCalledWith("cursorMove", {
        canvasId: "c-1",
        userId: "u-alice",
        x: 120.5,
        y: -40,
      });
    });

    it("does not hit the database", async () => {
      const { handlers } = await joinedSocket();

      await handlers.get("cursorMove")({ canvasId: "c-1", x: 1, y: 2 });

      expect(UserCanvas.findOne).not.toHaveBeenCalled();
    });

    it("stamps the sender's userId, ignoring one supplied by the client", async () => {
      const { handlers, roomEmit } = await joinedSocket();

      await handlers.get("cursorMove")({
        canvasId: "c-1",
        userId: "u-spoofed",
        x: 1,
        y: 2,
      });

      expect(roomEmit).toHaveBeenCalledWith("cursorMove", {
        canvasId: "c-1",
        userId: "u-alice",
        x: 1,
        y: 2,
      });
    });

    it("drops the event when the socket is not in the room", async () => {
      const { socket, handlers, roomEmit } = installHandlers();

      await handlers.get("cursorMove")({ canvasId: "c-1", x: 1, y: 2 });

      expect(socket.to).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("stops relaying after leaveCanvas", async () => {
      const { handlers, roomEmit } = await joinedSocket();
      await handlers.get("leaveCanvas")({ canvasId: "c-1" });
      roomEmit.mockClear();

      await handlers.get("cursorMove")({ canvasId: "c-1", x: 1, y: 2 });

      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("drops events with a missing or non-string canvasId", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("cursorMove")({ x: 1, y: 2 });
      await handlers.get("cursorMove")({ canvasId: { nested: true }, x: 1, y: 2 });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events with non-finite coordinates", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("cursorMove")({ canvasId: "c-1", x: "12", y: 2 });
      await handlers.get("cursorMove")({ canvasId: "c-1", x: 1 });
      await handlers.get("cursorMove")({ canvasId: "c-1", x: Infinity, y: 2 });
      await handlers.get("cursorMove")({ canvasId: "c-1", x: NaN, y: 2 });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events from a socket without a user", async () => {
      const { socket, handlers } = installHandlers({ user: undefined });
      socket.rooms.add("c-1");

      await handlers.get("cursorMove")({ canvasId: "c-1", x: 1, y: 2 });

      expect(socket.to).not.toHaveBeenCalled();
    });
  });

  describe("cursorLeave relay", () => {
    async function joinedSocket(overrides = {}) {
      const installed = installHandlers(overrides);
      await installed.handlers.get("joinCanvas")({ canvasId: "c-1" });
      installed.socket.to.mockClear();
      installed.roomEmit.mockClear();
      vi.mocked(UserCanvas.findOne).mockClear();
      return installed;
    }

    it("relays cursorLeave to the room with the sender's userId stamped", async () => {
      const { socket, handlers, roomEmit } = await joinedSocket();

      await handlers.get("cursorLeave")({ canvasId: "c-1", userId: "u-spoofed" });

      expect(socket.to).toHaveBeenCalledWith("c-1");
      expect(roomEmit).toHaveBeenCalledWith("cursorLeave", {
        canvasId: "c-1",
        userId: "u-alice",
      });
      expect(UserCanvas.findOne).not.toHaveBeenCalled();
    });

    it("drops the event when the socket is not in the room", async () => {
      const { socket, handlers, roomEmit } = installHandlers();

      await handlers.get("cursorLeave")({ canvasId: "c-1" });

      expect(socket.to).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("drops events with a missing or non-string canvasId", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("cursorLeave")({});
      await handlers.get("cursorLeave")({ canvasId: { nested: true } });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events from a socket without a user", async () => {
      const { socket, handlers } = installHandlers({ user: undefined });
      socket.rooms.add("c-1");

      await handlers.get("cursorLeave")({ canvasId: "c-1" });

      expect(socket.to).not.toHaveBeenCalled();
    });
  });

  describe("viewportMove relay", () => {
    async function joinedSocket(overrides = {}, store = createPresenceStore()) {
      const installed = installHandlers(overrides, store);
      await installed.handlers.get("joinCanvas")({ canvasId: "c-1" });
      installed.socket.to.mockClear();
      installed.roomEmit.mockClear();
      vi.mocked(UserCanvas.findOne).mockClear();
      return installed;
    }

    it("relays viewportMove to the room with the sender's userId stamped", async () => {
      const { socket, handlers, roomEmit } = await joinedSocket();

      await handlers.get("viewportMove")({
        canvasId: "c-1",
        userId: "u-spoofed",
        x: 120.5,
        y: -40,
        zoom: 1.5,
      });

      expect(socket.to).toHaveBeenCalledWith("c-1");
      expect(roomEmit).toHaveBeenCalledWith("viewportMove", {
        canvasId: "c-1",
        userId: "u-alice",
        x: 120.5,
        y: -40,
        zoom: 1.5,
      });
      expect(UserCanvas.findOne).not.toHaveBeenCalled();
    });

    it("stores the last-known viewport so later snapshots carry it", async () => {
      const store = createPresenceStore();
      const { handlers } = await joinedSocket({}, store);

      await handlers.get("viewportMove")({ canvasId: "c-1", x: 1, y: 2, zoom: 0.5 });

      expect(store.snapshot("c-1")).toEqual([
        { ...ALICE_PRESENCE, viewport: { x: 1, y: 2, zoom: 0.5 } },
      ]);
    });

    it("drops the event when the socket is not in the room", async () => {
      const { socket, handlers, roomEmit } = installHandlers();

      await handlers.get("viewportMove")({ canvasId: "c-1", x: 1, y: 2, zoom: 1 });

      expect(socket.to).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("drops events with a missing or non-string canvasId", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("viewportMove")({ x: 1, y: 2, zoom: 1 });
      await handlers.get("viewportMove")({
        canvasId: { nested: true },
        x: 1,
        y: 2,
        zoom: 1,
      });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events with non-finite or missing coordinates", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("viewportMove")({ canvasId: "c-1", x: "12", y: 2, zoom: 1 });
      await handlers.get("viewportMove")({ canvasId: "c-1", x: 1, y: 2 });
      await handlers.get("viewportMove")({
        canvasId: "c-1",
        x: Infinity,
        y: 2,
        zoom: 1,
      });
      await handlers.get("viewportMove")({ canvasId: "c-1", x: 1, y: NaN, zoom: 1 });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events with a non-positive zoom", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("viewportMove")({ canvasId: "c-1", x: 1, y: 2, zoom: 0 });
      await handlers.get("viewportMove")({ canvasId: "c-1", x: 1, y: 2, zoom: -1 });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events from a socket without a user", async () => {
      const { socket, handlers } = installHandlers({ user: undefined });
      socket.rooms.add("c-1");

      await handlers.get("viewportMove")({ canvasId: "c-1", x: 1, y: 2, zoom: 1 });

      expect(socket.to).not.toHaveBeenCalled();
    });
  });

  describe("viewportLeave relay", () => {
    async function joinedSocket(overrides = {}, store = createPresenceStore()) {
      const installed = installHandlers(overrides, store);
      await installed.handlers.get("joinCanvas")({ canvasId: "c-1" });
      installed.socket.to.mockClear();
      installed.roomEmit.mockClear();
      vi.mocked(UserCanvas.findOne).mockClear();
      return installed;
    }

    it("relays viewportLeave with the sender's userId stamped and clears the stored viewport", async () => {
      const store = createPresenceStore();
      const { socket, handlers, roomEmit } = await joinedSocket({}, store);
      await handlers.get("viewportMove")({ canvasId: "c-1", x: 1, y: 2, zoom: 1 });
      roomEmit.mockClear();

      await handlers.get("viewportLeave")({ canvasId: "c-1", userId: "u-spoofed" });

      expect(socket.to).toHaveBeenCalledWith("c-1");
      expect(roomEmit).toHaveBeenCalledWith("viewportLeave", {
        canvasId: "c-1",
        userId: "u-alice",
      });
      expect(store.snapshot("c-1")).toEqual([ALICE_SNAPSHOT]);
      expect(UserCanvas.findOne).not.toHaveBeenCalled();
    });

    it("drops the event when the socket is not in the room", async () => {
      const { socket, handlers, roomEmit } = installHandlers();

      await handlers.get("viewportLeave")({ canvasId: "c-1" });

      expect(socket.to).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("drops events with a missing or non-string canvasId", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("viewportLeave")({});
      await handlers.get("viewportLeave")({ canvasId: { nested: true } });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events from a socket without a user", async () => {
      const { socket, handlers } = installHandlers({ user: undefined });
      socket.rooms.add("c-1");

      await handlers.get("viewportLeave")({ canvasId: "c-1" });

      expect(socket.to).not.toHaveBeenCalled();
    });
  });

  describe("laserPoint relay", () => {
    async function joinedSocket(overrides = {}) {
      const installed = installHandlers(overrides);
      await installed.handlers.get("joinCanvas")({ canvasId: "c-1" });
      installed.socket.to.mockClear();
      installed.roomEmit.mockClear();
      vi.mocked(UserCanvas.findOne).mockClear();
      return installed;
    }

    it("relays laserPoint to the room excluding the sender", async () => {
      const { socket, handlers, roomEmit } = await joinedSocket();

      await handlers.get("laserPoint")({ canvasId: "c-1", x: 120.5, y: -40 });

      expect(socket.to).toHaveBeenCalledWith("c-1");
      expect(roomEmit).toHaveBeenCalledWith("laserPoint", {
        canvasId: "c-1",
        userId: "u-alice",
        x: 120.5,
        y: -40,
      });
    });

    it("does not hit the database", async () => {
      const { handlers } = await joinedSocket();

      await handlers.get("laserPoint")({ canvasId: "c-1", x: 1, y: 2 });

      expect(UserCanvas.findOne).not.toHaveBeenCalled();
    });

    it("stamps the sender's userId, ignoring one supplied by the client", async () => {
      const { handlers, roomEmit } = await joinedSocket();

      await handlers.get("laserPoint")({
        canvasId: "c-1",
        userId: "u-spoofed",
        x: 1,
        y: 2,
      });

      expect(roomEmit).toHaveBeenCalledWith("laserPoint", {
        canvasId: "c-1",
        userId: "u-alice",
        x: 1,
        y: 2,
      });
    });

    it("drops the event when the socket is not in the room", async () => {
      const { socket, handlers, roomEmit } = installHandlers();

      await handlers.get("laserPoint")({ canvasId: "c-1", x: 1, y: 2 });

      expect(socket.to).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("stops relaying after leaveCanvas", async () => {
      const { handlers, roomEmit } = await joinedSocket();
      await handlers.get("leaveCanvas")({ canvasId: "c-1" });
      roomEmit.mockClear();

      await handlers.get("laserPoint")({ canvasId: "c-1", x: 1, y: 2 });

      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("drops events with a missing or non-string canvasId", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("laserPoint")({ x: 1, y: 2 });
      await handlers.get("laserPoint")({ canvasId: { nested: true }, x: 1, y: 2 });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events with non-finite coordinates", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("laserPoint")({ canvasId: "c-1", x: "12", y: 2 });
      await handlers.get("laserPoint")({ canvasId: "c-1", x: 1 });
      await handlers.get("laserPoint")({ canvasId: "c-1", x: Infinity, y: 2 });
      await handlers.get("laserPoint")({ canvasId: "c-1", x: NaN, y: 2 });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events from a socket without a user", async () => {
      const { socket, handlers } = installHandlers({ user: undefined });
      socket.rooms.add("c-1");

      await handlers.get("laserPoint")({ canvasId: "c-1", x: 1, y: 2 });

      expect(socket.to).not.toHaveBeenCalled();
    });
  });

  describe("laserEnd relay", () => {
    async function joinedSocket(overrides = {}) {
      const installed = installHandlers(overrides);
      await installed.handlers.get("joinCanvas")({ canvasId: "c-1" });
      installed.socket.to.mockClear();
      installed.roomEmit.mockClear();
      vi.mocked(UserCanvas.findOne).mockClear();
      return installed;
    }

    it("relays laserEnd to the room with the sender's userId stamped", async () => {
      const { socket, handlers, roomEmit } = await joinedSocket();

      await handlers.get("laserEnd")({ canvasId: "c-1", userId: "u-spoofed" });

      expect(socket.to).toHaveBeenCalledWith("c-1");
      expect(roomEmit).toHaveBeenCalledWith("laserEnd", {
        canvasId: "c-1",
        userId: "u-alice",
      });
      expect(UserCanvas.findOne).not.toHaveBeenCalled();
    });

    it("drops the event when the socket is not in the room", async () => {
      const { socket, handlers, roomEmit } = installHandlers();

      await handlers.get("laserEnd")({ canvasId: "c-1" });

      expect(socket.to).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

    it("drops events with a missing or non-string canvasId", async () => {
      const { socket, handlers } = await joinedSocket();

      await handlers.get("laserEnd")({});
      await handlers.get("laserEnd")({ canvasId: { nested: true } });

      expect(socket.to).not.toHaveBeenCalled();
    });

    it("drops events from a socket without a user", async () => {
      const { socket, handlers } = installHandlers({ user: undefined });
      socket.rooms.add("c-1");

      await handlers.get("laserEnd")({ canvasId: "c-1" });

      expect(socket.to).not.toHaveBeenCalled();
    });
  });

  it("unexpected errors are logged, not emitted", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(UserCanvas, "findOne").mockRejectedValue(new Error("db exploded"));
    const { socket, handlers } = installHandlers();

    await handlers.get("joinCanvas")({ canvasId: "c-1" });

    expect(socket.emit).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });
});
