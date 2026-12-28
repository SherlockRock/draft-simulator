import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";

// A socket that already holds a role and selects another one. Drives the real
// versus handlers and session manager; VersusDraft and VersusParticipant are
// faked, the latter by a small in-memory table.
const require = createRequire(import.meta.url);
const VersusSessionManager = require("../../services/versusSessionManager");
const VersusDraft = require("../../models/VersusDraft");
const VersusParticipant = require("../../models/VersusParticipant");
const { setupVersusHandlers } = require("../../socketHandlers/versusHandlers");

const SERIES = "series-1";

let io, sessions, rows;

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
    handlers,
    emit: vi.fn(),
    join: vi.fn(),
    leave: vi.fn(),
    on: (event, fn) => handlers.set(event, fn),
  };
}

const wrapSocketHandler = (socket, event, handler) => socket.on(event, handler);
const send = (socket, event, payload) => socket.handlers.get(event)(payload);
const matches = (row, where) =>
  Object.entries(where).every(([k, v]) => row[k] === v);

function connect(id) {
  const socket = fakeSocket(id);
  setupVersusHandlers(io, socket, sessions, wrapSocketHandler);
  return socket;
}

const selectRole = (socket, role) =>
  send(socket, "versusSelectRole", { versusDraftId: SERIES, role });

const lastResponse = (socket) =>
  socket.emit.mock.calls.filter(([e]) => e === "versusRoleSelectResponse").at(-1)?.[1];

const lastParticipantsBroadcast = () =>
  io.emits.filter((e) => e.event === "versusParticipantsUpdate").at(-1)?.payload;

beforeEach(() => {
  vi.restoreAllMocks();
  io = fakeIo();
  sessions = new VersusSessionManager();
  rows = new Map();
  const series = {
    id: SERIES,
    competitive: true,
    type: "standard",
    Drafts: [{ id: "d0", seriesIndex: 0, completed: false, completedAt: null }],
    toJSON: () => ({ id: SERIES }),
  };
  vi.spyOn(VersusDraft, "findByPk").mockImplementation(async (id) =>
    id === SERIES ? series : null,
  );
  vi.spyOn(VersusParticipant, "upsert").mockImplementation(async (row) => {
    rows.set(row.id, { ...rows.get(row.id), ...row });
  });
  vi.spyOn(VersusParticipant, "update").mockImplementation(
    async (values, { where }) => {
      for (const row of rows.values()) {
        if (matches(row, where)) Object.assign(row, values);
      }
    },
  );
  vi.spyOn(VersusParticipant, "findOne").mockImplementation(
    async ({ where }) => [...rows.values()].find((r) => matches(r, where)) ?? null,
  );
});

describe("selecting a second role releases the first", () => {
  it("captain to the other captain frees the first seat", async () => {
    const alice = connect("s-alice");
    await selectRole(alice, "team1_captain");
    const firstToken = lastResponse(alice).reclaimToken;

    await selectRole(alice, "team2_captain");

    expect(lastResponse(alice)).toMatchObject({ success: true });
    expect(sessions.isRoleAvailable(SERIES, "team1_captain")).toBe(true);
    expect(sessions.isRoleAvailable(SERIES, "team2_captain")).toBe(false);
    expect(sessions.getParticipants(SERIES).map((p) => p.role)).toEqual([
      "team2_captain",
    ]);
    expect(lastParticipantsBroadcast().participants.map((p) => p.role)).toEqual([
      "team2_captain",
    ]);

    // Only the new seat keeps a live reclaim token; the old one is spent.
    const live = [...rows.values()].filter((r) => r.reclaimToken);
    expect(live.map((r) => r.role)).toEqual(["team2_captain"]);
    expect(
      await VersusParticipant.findOne({
        where: { versus_draft_id: SERIES, reclaimToken: firstToken },
      }),
    ).toBeNull();

    // Someone else can now take the freed seat.
    const bob = connect("s-bob");
    await selectRole(bob, "team1_captain");
    expect(lastResponse(bob)).toMatchObject({ success: true });
  });

  it("captain to spectator frees the seat", async () => {
    const alice = connect("s-alice");
    await selectRole(alice, "team1_captain");
    const firstToken = lastResponse(alice).reclaimToken;

    await selectRole(alice, "spectator");

    expect(lastResponse(alice)).toMatchObject({ success: true });
    expect(sessions.isRoleAvailable(SERIES, "team1_captain")).toBe(true);
    expect(sessions.getParticipants(SERIES).map((p) => p.role)).toEqual([
      "spectator",
    ]);
    expect(lastParticipantsBroadcast().participants.map((p) => p.role)).toEqual([
      "spectator",
    ]);
    const live = [...rows.values()].filter((r) => r.reclaimToken);
    expect(live.map((r) => r.role)).toEqual(["spectator"]);
    expect(
      await VersusParticipant.findOne({
        where: { versus_draft_id: SERIES, reclaimToken: firstToken },
      }),
    ).toBeNull();

    // A reconnect with the old captain token reclaims nothing.
    const fresh = connect("s-alice-new");
    await send(fresh, "versusJoin", {
      versusDraftId: SERIES,
      storedRole: { reclaimToken: firstToken },
    });
    expect(sessions.getParticipantBySocket(SERIES, fresh.id)).toBeNull();
  });

  it("a refused second selection keeps the first role", async () => {
    const alice = connect("s-alice");
    const bob = connect("s-bob");
    await selectRole(bob, "team2_captain");
    await selectRole(alice, "team1_captain");

    await selectRole(alice, "team2_captain");

    expect(lastResponse(alice)).toMatchObject({
      success: false,
      error: "Role is already taken",
    });
    expect(sessions.getParticipantBySocket(SERIES, alice.id)?.role).toBe(
      "team1_captain",
    );
    expect(sessions.isRoleAvailable(SERIES, "team1_captain")).toBe(false);
    const live = [...rows.values()].filter((r) => r.reclaimToken);
    expect(live.map((r) => r.role).sort()).toEqual([
      "team1_captain",
      "team2_captain",
    ]);
  });
});
