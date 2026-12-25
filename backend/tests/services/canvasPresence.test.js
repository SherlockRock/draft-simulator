import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createPresenceStore } = require("../../services/canvasPresence");

const ALICE = { userId: "u-alice", displayName: "Alice", picture: "a.png" };
const BOB = { userId: "u-bob", displayName: "Bob", picture: null };

// Snapshot entries carry the last-known viewport (null until the user's
// client first broadcasts one).
const ALICE_SNAP = { ...ALICE, viewport: null };
const BOB_SNAP = { ...BOB, viewport: null };

let store;

beforeEach(() => {
  store = createPresenceStore();
});

describe("selection presence", () => {
  const items = [{ kind: "annotation", id: "a-1" }, { kind: "pool", id: "pl-1" }];

  it("stores one last-tab selection per user per canvas and omits socket ownership from snapshots", () => {
    store.join("c-1", ALICE, "s-1");
    store.join("c-1", ALICE, "s-2");
    store.join("c-1", BOB, "s-bob");
    store.join("c-2", ALICE, "s-1");
    expect(store.setSelection("c-1", ALICE.userId, "s-1", items)).toBe(true);
    expect(store.setSelection("c-1", ALICE.userId, "s-2", [items[1]])).toBe(true);
    store.setSelection("c-1", BOB.userId, "s-bob", [items[0]]);
    expect(store.selectionsSnapshot("c-1")).toEqual([
      { userId: ALICE.userId, items: [items[1]] },
      { userId: BOB.userId, items: [items[0]] },
    ]);
    expect(store.selectionsSnapshot("c-2")).toEqual([]);
    expect(store.selectionsSnapshot("missing")).toEqual([]);
  });

  it("ignores unknown users/sockets and copies stored and returned items", () => {
    expect(store.setSelection("missing", ALICE.userId, "s-1", items)).toBe(false);
    store.join("c-1", ALICE, "s-1");
    expect(store.setSelection("c-1", BOB.userId, "s-1", items)).toBe(false);
    expect(store.setSelection("c-1", ALICE.userId, "unknown", items)).toBe(false);
    const input = items.map((item) => ({ ...item }));
    store.setSelection("c-1", ALICE.userId, "s-1", input);
    input[0].id = "changed";
    store.selectionsSnapshot("c-1")[0].items[0].id = "also changed";
    expect(store.selectionsSnapshot("c-1")).toEqual([{ userId: ALICE.userId, items }]);
  });

  it("clears on explicit empty selection, including from another tab", () => {
    store.join("c-1", ALICE, "s-1");
    store.join("c-1", ALICE, "s-2");
    store.setSelection("c-1", ALICE.userId, "s-1", items);
    expect(store.setSelection("c-1", ALICE.userId, "s-2", [])).toBe(true);
    expect(store.selectionsSnapshot("c-1")).toEqual([]);
  });

  it("leave clears only the owning socket's selection while another tab remains", () => {
    store.join("c-1", ALICE, "s-1");
    store.join("c-1", ALICE, "s-2");
    store.setSelection("c-1", ALICE.userId, "s-2", items);
    store.leave("c-1", ALICE.userId, "s-1");
    expect(store.selectionsSnapshot("c-1")).toHaveLength(1);
    store.join("c-1", ALICE, "s-1");
    store.leave("c-1", ALICE.userId, "s-2");
    expect(store.selectionsSnapshot("c-1")).toEqual([]);
  });

  it("view leave clears only the owner while both sockets stay present", () => {
    store.join("c-1", ALICE, "s-1");
    store.join("c-1", ALICE, "s-2");
    store.setSelection("c-1", ALICE.userId, "s-1", [items[0]]);
    store.setSelection("c-1", ALICE.userId, "s-2", items);
    expect(store.clearSelection("c-1", ALICE.userId, "s-1")).toBe(false);
    expect(store.selectionsSnapshot("c-1")).toEqual([{ userId: ALICE.userId, items }]);
    expect(store.clearSelection("c-1", ALICE.userId, "s-2")).toBe(true);
    expect(store.clearSelection("c-1", ALICE.userId, "s-2")).toBe(false);
    expect(store.selectionsSnapshot("c-1")).toEqual([]);
    expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);
    expect(store.setSelection("c-1", ALICE.userId, "s-1", items)).toBe(true);
    expect(store.setSelection("c-1", ALICE.userId, "s-2", items)).toBe(true);
  });

  it("disconnect cleanup reports only owned selections across canvases", () => {
    store.join("c-1", ALICE, "s-1");
    store.join("c-2", ALICE, "s-1");
    store.join("c-2", ALICE, "s-2");
    store.setSelection("c-1", ALICE.userId, "s-1", items);
    store.setSelection("c-2", ALICE.userId, "s-2", items);
    expect(store.clearSelectionsOf("s-1")).toEqual([{ canvasId: "c-1", userId: ALICE.userId }]);
    expect(store.clearSelectionsOf("s-1")).toEqual([]);
    expect(store.selectionsSnapshot("c-2")).toHaveLength(1);
    store.leaveAll("s-2");
    expect(store.selectionsSnapshot("c-2")).toEqual([]);
  });
});

describe("createPresenceStore", () => {
  it("join reports a newly present user and snapshot lists them", () => {
    const joined = store.join("c-1", ALICE, "sock-1");

    expect(joined).toBe(true);
    expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);
  });

  it("a second socket for the same user does not re-join presence", () => {
    store.join("c-1", ALICE, "sock-1");
    const joined = store.join("c-1", ALICE, "sock-2");

    expect(joined).toBe(false);
    expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);
  });

  it("re-joining with the same socket is idempotent", () => {
    store.join("c-1", ALICE, "sock-1");
    const joined = store.join("c-1", ALICE, "sock-1");

    expect(joined).toBe(false);
    expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);
  });

  it("re-joining refreshes the stored user payload", () => {
    store.join("c-1", ALICE, "sock-1");
    const renamed = { ...ALICE, displayName: "Alice Prime" };
    store.join("c-1", renamed, "sock-2");

    expect(store.snapshot("c-1")).toEqual([{ ...renamed, viewport: null }]);
  });

  it("leave reports departure only when the last socket leaves", () => {
    store.join("c-1", ALICE, "sock-1");
    store.join("c-1", ALICE, "sock-2");

    expect(store.leave("c-1", ALICE.userId, "sock-1")).toBe(false);
    expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);

    expect(store.leave("c-1", ALICE.userId, "sock-2")).toBe(true);
    expect(store.snapshot("c-1")).toEqual([]);
  });

  it("leave of an unknown user or canvas is a no-op", () => {
    expect(store.leave("c-none", "u-none", "sock-1")).toBe(false);
    store.join("c-1", ALICE, "sock-1");
    expect(store.leave("c-1", BOB.userId, "sock-1")).toBe(false);
  });

  it("users are scoped per canvas", () => {
    store.join("c-1", ALICE, "sock-1");
    store.join("c-2", BOB, "sock-2");

    expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);
    expect(store.snapshot("c-2")).toEqual([BOB_SNAP]);
  });

  it("leaveAll removes a socket from every canvas and reports departures", () => {
    store.join("c-1", ALICE, "sock-1");
    store.join("c-2", ALICE, "sock-1");
    store.join("c-1", ALICE, "sock-other");

    const departures = store.leaveAll("sock-1");

    expect(departures).toEqual([
      { canvasId: "c-1", userId: ALICE.userId, departed: false },
      { canvasId: "c-2", userId: ALICE.userId, departed: true },
    ]);
    expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);
    expect(store.snapshot("c-2")).toEqual([]);
  });

  it("leaveAll for an untracked socket returns no departures", () => {
    expect(store.leaveAll("sock-ghost")).toEqual([]);
  });

  it("snapshot of an empty canvas is an empty array", () => {
    expect(store.snapshot("c-none")).toEqual([]);
  });

  describe("annotation edit locks", () => {
    it("grants a free lock and refuses it to another user", () => {
      expect(
        store.acquireAnnotationLock("c-1", "note-1", ALICE.userId, "sock-1", 0),
      ).toBe(true);
      expect(
        store.acquireAnnotationLock("c-1", "note-1", BOB.userId, "sock-2", 1),
      ).toBe(false);
    });

    it("lets the holder refresh its own lock", () => {
      store.acquireAnnotationLock("c-1", "note-1", ALICE.userId, "sock-1", 0);

      expect(
        store.acquireAnnotationLock(
          "c-1",
          "note-1",
          ALICE.userId,
          "sock-1",
          59_000,
        ),
      ).toBe(true);
      expect(
        store.acquireAnnotationLock("c-1", "note-1", BOB.userId, "sock-2", 61_000),
      ).toBe(false);
    });

    it("allows another user to acquire a stale lock", () => {
      store.acquireAnnotationLock("c-1", "note-1", ALICE.userId, "sock-1", 0);

      expect(
        store.acquireAnnotationLock("c-1", "note-1", BOB.userId, "sock-2", 61_000),
      ).toBe(true);
    });

    it("reports held locks in a snapshot", () => {
      store.acquireAnnotationLock("c-1", "note-1", ALICE.userId, "sock-1", 0);

      expect(store.annotationLocksSnapshot("c-1", 59_000)).toEqual([
        { annotationId: "note-1", userId: ALICE.userId },
      ]);
    });

    it("releases only the holder's lock", () => {
      store.acquireAnnotationLock("c-1", "note-1", ALICE.userId, "sock-1", 0);

      expect(store.releaseAnnotationLock("c-1", "note-1", BOB.userId)).toBe(false);
      expect(store.annotationLocksSnapshot("c-1", 1)).toHaveLength(1);
      expect(store.releaseAnnotationLock("c-1", "note-1", ALICE.userId)).toBe(true);
      expect(store.annotationLocksSnapshot("c-1", 1)).toEqual([]);
    });

    it("releases every lock held by a socket across canvases", () => {
      store.acquireAnnotationLock("c-1", "note-1", ALICE.userId, "sock-1", 0);
      store.acquireAnnotationLock("c-2", "note-2", ALICE.userId, "sock-1", 0);
      store.acquireAnnotationLock("c-1", "note-3", BOB.userId, "sock-2", 0);

      expect(store.releaseLocksOf("sock-1")).toEqual([
        { canvasId: "c-1", annotationId: "note-1" },
        { canvasId: "c-2", annotationId: "note-2" },
      ]);
      expect(store.annotationLocksSnapshot("c-1", 1)).toEqual([
        { annotationId: "note-3", userId: BOB.userId },
      ]);
    });

    it("expires locks after the timeout but not before", () => {
      store.acquireAnnotationLock("c-1", "note-1", ALICE.userId, "sock-1", 0);

      expect(store.expireStaleAnnotationLocks("c-1", 59_000)).toEqual([]);
      expect(store.expireStaleAnnotationLocks("c-1", 61_000)).toEqual([
        { canvasId: "c-1", annotationId: "note-1" },
      ]);
    });

    it("omits a timed-out lock from the snapshot without a sweep", () => {
      store.acquireAnnotationLock("c-1", "note-1", ALICE.userId, "sock-1", 0);

      expect(store.annotationLocksSnapshot("c-1", 61_000)).toEqual([]);
    });
  });

  describe("last-known viewport", () => {
    const VIEWPORT = { x: 120.5, y: -40, zoom: 1.5 };

    it("setViewport stores the viewport and snapshot carries it", () => {
      store.join("c-1", ALICE, "sock-1");

      expect(store.setViewport("c-1", ALICE.userId, VIEWPORT)).toBe(true);
      expect(store.snapshot("c-1")).toEqual([{ ...ALICE, viewport: VIEWPORT }]);
    });

    it("setViewport for an unknown user or canvas is a no-op", () => {
      expect(store.setViewport("c-none", ALICE.userId, VIEWPORT)).toBe(false);
      store.join("c-1", ALICE, "sock-1");
      expect(store.setViewport("c-1", BOB.userId, VIEWPORT)).toBe(false);
      expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);
    });

    it("clearViewport resets the viewport to null", () => {
      store.join("c-1", ALICE, "sock-1");
      store.setViewport("c-1", ALICE.userId, VIEWPORT);

      store.clearViewport("c-1", ALICE.userId);

      expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);
    });

    it("clearViewport for an unknown user or canvas is a no-op", () => {
      expect(() => store.clearViewport("c-none", ALICE.userId)).not.toThrow();
    });

    it("a second socket joining preserves the stored viewport", () => {
      store.join("c-1", ALICE, "sock-1");
      store.setViewport("c-1", ALICE.userId, VIEWPORT);

      store.join("c-1", ALICE, "sock-2");

      expect(store.snapshot("c-1")).toEqual([{ ...ALICE, viewport: VIEWPORT }]);
    });

    it("the viewport does not survive a full departure and re-join", () => {
      store.join("c-1", ALICE, "sock-1");
      store.setViewport("c-1", ALICE.userId, VIEWPORT);
      store.leave("c-1", ALICE.userId, "sock-1");

      store.join("c-1", ALICE, "sock-1");

      expect(store.snapshot("c-1")).toEqual([ALICE_SNAP]);
    });

    it("viewports are scoped per canvas", () => {
      store.join("c-1", ALICE, "sock-1");
      store.join("c-2", ALICE, "sock-1");
      store.setViewport("c-1", ALICE.userId, VIEWPORT);

      expect(store.snapshot("c-1")).toEqual([{ ...ALICE, viewport: VIEWPORT }]);
      expect(store.snapshot("c-2")).toEqual([ALICE_SNAP]);
    });
  });
});

describe("disconnect across multiple canvases", () => {
  it("clears only joined rooms still owned by the departing tab", () => {
    const items = [{ kind: "draft", id: "d" }];
    const target = { draftId: "d", index: 0 };
    for (const canvasId of ["left", "owned", "other-tab", "shared"]) {
      store.join(canvasId, ALICE, "s1");
      store.join(canvasId, ALICE, "s2");
      store.join(canvasId, BOB, "bob");
      for (const [userId, socketId] of [[ALICE.userId, "s1"], [BOB.userId, "bob"]]) {
        store.setInputFocus(canvasId, userId, socketId, target);
        store.setSelection(canvasId, userId, socketId, items);
      }
    }
    store.leave("left", ALICE.userId, "s1");
    store.setInputFocus("other-tab", ALICE.userId, "s2", target);
    store.setSelection("other-tab", ALICE.userId, "s2", items);
    store.setSelection("shared", ALICE.userId, "s2", items);

    const owned = { canvasId: "owned", userId: ALICE.userId };
    expect(store.clearInputFocusesOf("s1")).toEqual([
      owned, { canvasId: "shared", userId: ALICE.userId },
    ]);
    expect(store.clearSelectionsOf("s1")).toEqual([owned]);
    store.leaveAll("s1");
    expect(store.clearSelectionsOf("s1")).toEqual([]);
    expect(store.clearInputFocusesOf("s1")).toEqual([]);
    expect(store.selectionsSnapshot("shared")).toHaveLength(2);
    expect(store.inputFocusesSnapshot("other-tab")).toHaveLength(2);
    expect(store.inputFocusesSnapshot("owned")).toEqual([{ userId: BOB.userId, target }]);
  });
});
