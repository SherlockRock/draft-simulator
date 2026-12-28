import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";

// Races between role selection, release, reclaim and disconnect while a DB
// round trip is pending (Codex review of PR #37). Drives the real versus
// handlers and session manager; VersusDraft is faked and VersusParticipant is
// an in-memory table whose writes and reads can be held mid-flight.
const require = createRequire(import.meta.url);
const { Op } = require("sequelize");
const VersusSessionManager = require("../../services/versusSessionManager");
const VersusDraft = require("../../models/VersusDraft");
const VersusParticipant = require("../../models/VersusParticipant");
const { setupVersusHandlers } = require("../../socketHandlers/versusHandlers");

const SERIES = "series-1";

let io, sessions, rows, holds;

function fakeIo() {
  const emits = [];
  return {
    emits,
    to: vi.fn((room) => ({
      emit: (event, payload) => emits.push({ room, event, payload }),
    })),
  };
}

function fakeSocket(id) {
  const handlers = new Map();
  return {
    id,
    user: undefined,
    connected: true,
    handlers,
    emit: vi.fn(),
    join: vi.fn(),
    leave: vi.fn(),
    on: (event, fn) => handlers.set(event, fn),
  };
}

const wrapSocketHandler = (socket, event, handler) => socket.on(event, handler);
const send = (socket, event, payload) => socket.handlers.get(event)(payload);
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function matches(row, where) {
  return Object.entries(where).every(([k, v]) =>
    v && typeof v === "object" && Op.ne in v
      ? row[k] !== v[Op.ne]
      : row[k] === v,
  );
}

// Holds the next call of `kind` ("update", "findOne" or "series") until
// released. A held findOne has already read the table: it models a lookup
// that saw the old state and resumes late.
function holdNext(kind) {
  let release, reached;
  const promise = new Promise((r) => (release = r));
  const arrived = new Promise((r) => (reached = r));
  holds[kind].push({ promise, reached });
  return { release, arrived };
}
async function maybeHold(kind) {
  const hold = holds[kind].shift();
  if (hold) {
    hold.reached();
    await hold.promise;
  }
}

function connect(id) {
  const socket = fakeSocket(id);
  setupVersusHandlers(io, socket, sessions, wrapSocketHandler);
  return socket;
}

function disconnect(socket) {
  socket.connected = false;
  return socket.handlers.get("disconnect")();
}

const selectRole = (socket, role) =>
  send(socket, "versusSelectRole", { versusDraftId: SERIES, role });
const joinWithToken = (socket, reclaimToken) =>
  send(socket, "versusJoin", {
    versusDraftId: SERIES,
    storedRole: { reclaimToken },
  });
const syncWithToken = (socket, reclaimToken) =>
  send(socket, "versusRequestSync", {
    versusDraftId: SERIES,
    storedRole: { reclaimToken },
  });
const releaseRole = (socket) =>
  send(socket, "versusReleaseRole", { versusDraftId: SERIES });

const lastEmit = (socket, event) =>
  socket.emit.mock.calls.filter(([e]) => e === event).at(-1)?.[1];
const lastResponse = (socket) => lastEmit(socket, "versusRoleSelectResponse");
const seatOf = (socket) => sessions.getParticipantBySocket(SERIES, socket.id);
const liveRows = (role) =>
  [...rows.values()].filter((r) => r.reclaimToken && r.role === role);

beforeEach(() => {
  vi.restoreAllMocks();
  io = fakeIo();
  sessions = new VersusSessionManager();
  rows = new Map();
  holds = { update: [], findOne: [], series: [] };
  const series = {
    id: SERIES,
    competitive: true,
    type: "standard",
    Drafts: [{ id: "d0", seriesIndex: 0, completed: false, completedAt: null }],
    toJSON: () => ({ id: SERIES }),
  };
  vi.spyOn(VersusDraft, "findByPk").mockImplementation(async (id) => {
    await maybeHold("series");
    return id === SERIES ? series : null;
  });
  vi.spyOn(VersusParticipant, "upsert").mockImplementation(async (row) => {
    const stored = rows.get(row.id) ?? {
      async update(values) {
        Object.assign(this, values);
      },
    };
    rows.set(row.id, Object.assign(stored, row));
  });
  vi.spyOn(VersusParticipant, "update").mockImplementation(
    async (values, { where }) => {
      await maybeHold("update");
      let count = 0;
      for (const row of rows.values()) {
        if (matches(row, where)) {
          Object.assign(row, values);
          count++;
        }
      }
      return [count];
    },
  );
  vi.spyOn(VersusParticipant, "findOne").mockImplementation(
    async ({ where }) => {
      const found = [...rows.values()].find((r) => matches(r, where)) ?? null;
      await maybeHold("findOne");
      return found;
    },
  );
});

describe("a delayed role switch cannot invalidate another captain's token", () => {
  it("switcher disconnects mid-write, another captain takes the seat", async () => {
    const alice = connect("s-alice");
    const bob = connect("s-bob");
    await selectRole(alice, "spectator");

    // Alice's spend of her spectator token stalls.
    const stall = holdNext("update");
    const aliceSwitch = selectRole(alice, "team1_captain");
    await stall.arrived;
    await disconnect(alice);
    const bobSelect = selectRole(bob, "team1_captain");
    await flush();
    stall.release();
    await Promise.all([aliceSwitch, bobSelect]);

    expect(lastResponse(bob)).toMatchObject({ success: true });
    expect(seatOf(bob)?.role).toBe("team1_captain");
    const bobToken = lastResponse(bob).reclaimToken;
    // Bob's token is the one live team1 token.
    expect(liveRows("team1_captain").map((r) => r.reclaimToken)).toEqual([
      bobToken,
    ]);
  });
});

describe("an in-flight reclaim cannot restore a seat its owner gave up", () => {
  async function captainThenStalledSwitch() {
    const alice = connect("s-alice");
    await selectRole(alice, "team1_captain");
    const oldToken = lastResponse(alice).reclaimToken;
    const stall = holdNext("update");
    const aliceSwitch = selectRole(alice, "spectator");
    await stall.arrived;
    return { alice, oldToken, stall, aliceSwitch };
  }

  it("through versusJoin", async () => {
    const { oldToken, stall, aliceSwitch } = await captainThenStalledSwitch();
    const tab = connect("s-alice-tab2");
    const join = joinWithToken(tab, oldToken);
    await flush();
    stall.release();
    await Promise.all([aliceSwitch, join]);

    expect(seatOf(tab)).toBeNull();
    expect(sessions.isRoleAvailable(SERIES, "team1_captain")).toBe(true);
    expect(liveRows("team1_captain")).toEqual([]);
  });

  it("through versusRequestSync", async () => {
    const { oldToken, stall, aliceSwitch } = await captainThenStalledSwitch();
    const tab = connect("s-alice-tab2");
    const sync = syncWithToken(tab, oldToken);
    await flush();
    stall.release();
    await Promise.all([aliceSwitch, sync]);

    expect(seatOf(tab)).toBeNull();
    expect(sessions.isRoleAvailable(SERIES, "team1_captain")).toBe(true);
    expect(liveRows("team1_captain")).toEqual([]);
  });

  it("after a release whose token spend is still pending", async () => {
    const alice = connect("s-alice");
    await selectRole(alice, "team1_captain");
    const oldToken = lastResponse(alice).reclaimToken;
    const stall = holdNext("update");
    const release = releaseRole(alice);
    await stall.arrived;
    const tab = connect("s-alice-tab2");
    const sync = syncWithToken(tab, oldToken);
    await flush();
    stall.release();
    await Promise.all([release, sync]);

    expect(seatOf(tab)).toBeNull();
    expect(sessions.isRoleAvailable(SERIES, "team1_captain")).toBe(true);
    expect(liveRows("team1_captain")).toEqual([]);
  });

  it("only grants the seat if the token is still the row's at write time", async () => {
    const alice = connect("s-alice");
    await selectRole(alice, "team1_captain");
    const oldToken = lastResponse(alice).reclaimToken;
    await disconnect(alice);

    // The lookup reads the live token, then the row's token changes before
    // the reclaim writes (a spend this process did not serialize).
    const stall = holdNext("findOne");
    const tab = connect("s-alice-tab2");
    const sync = syncWithToken(tab, oldToken);
    await stall.arrived;
    for (const row of rows.values()) row.reclaimToken = null;
    stall.release();
    await sync;

    expect(seatOf(tab)).toBeNull();
    expect(sessions.isRoleAvailable(SERIES, "team1_captain")).toBe(true);
  });

  it("a valid reclaim still rotates the token and seats the socket", async () => {
    const alice = connect("s-alice");
    await selectRole(alice, "team1_captain");
    const oldToken = lastResponse(alice).reclaimToken;
    await disconnect(alice);

    const fresh = connect("s-alice-new");
    await joinWithToken(fresh, oldToken);

    expect(seatOf(fresh)?.role).toBe("team1_captain");
    const newToken = lastEmit(fresh, "versusJoinResponse").myParticipant
      .reclaimToken;
    expect(newToken).not.toBe(oldToken);
    expect(liveRows("team1_captain").map((r) => r.reclaimToken)).toEqual([
      newToken,
    ]);
  });
});

describe("a disconnect during the captain lookup leaves no ghost", () => {
  it("versusSelectRole does not seat a socket that is gone", async () => {
    const alice = connect("s-alice");
    const stall = holdNext("series");
    const select = selectRole(alice, "team1_captain");
    await stall.arrived;
    await disconnect(alice);
    stall.release();
    await select;

    expect(seatOf(alice)).toBeNull();
    expect(sessions.isRoleAvailable(SERIES, "team1_captain")).toBe(true);
    expect(liveRows("team1_captain")).toEqual([]);
    expect(lastResponse(alice)).toMatchObject({ success: false });
  });

  it("versusJoin does not seat a socket that is gone", async () => {
    const alice = connect("s-alice");
    const stall = holdNext("series");
    const join = send(alice, "versusJoin", {
      versusDraftId: SERIES,
      defaultToSpectator: true,
    });
    await stall.arrived;
    await disconnect(alice);
    stall.release();
    await join;

    expect(seatOf(alice)).toBeNull();
    expect(sessions.getParticipants(SERIES)).toEqual([]);
  });
});

describe("a repeated versusJoin keeps the socket's seat", () => {
  it("a captain joining again with defaultToSpectator stays captain", async () => {
    const alice = connect("s-alice");
    await selectRole(alice, "team1_captain");
    const token = lastResponse(alice).reclaimToken;

    await send(alice, "versusJoin", {
      versusDraftId: SERIES,
      defaultToSpectator: true,
    });

    expect(sessions.getParticipants(SERIES).map((p) => p.role)).toEqual([
      "team1_captain",
    ]);
    expect(sessions.isRoleAvailable(SERIES, "team1_captain")).toBe(false);
    const response = lastEmit(alice, "versusJoinResponse");
    expect(response.myParticipant).toMatchObject({
      role: "team1_captain",
      reclaimToken: token,
    });
    expect(liveRows("team1_captain").map((r) => r.reclaimToken)).toEqual([
      token,
    ]);
  });
});

describe("a failed role write does not wedge the series", () => {
  it("the next selection runs after an upsert throws", async () => {
    const alice = connect("s-alice");
    const bob = connect("s-bob");
    VersusParticipant.upsert.mockRejectedValueOnce(new Error("db down"));
    await selectRole(alice, "team1_captain");
    expect(lastResponse(alice)).toMatchObject({ success: false });

    await selectRole(bob, "team2_captain");
    expect(lastResponse(bob)).toMatchObject({ success: true });
  });
});
