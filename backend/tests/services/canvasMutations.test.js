import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

// Load CJS modules via Node's resolver so we can spy on the models the gate
// captured at require-time (same pattern as navigatorHandlers.test.js).
const require = createRequire(import.meta.url);
const Draft = require("../../models/Draft");
const {
  UserCanvas,
  CanvasDraft,
  CanvasGroup,
  CanvasPoolPlacement,
} = require("../../models/Canvas");
const Pool = require("../../models/Pool");
const sequelize = require("../../config/database");
const {
  createCanvasMutationGate,
  checkCanvasAccess,
  assertCanvasAccess,
  CanvasMutationError,
  NotAuthenticatedError,
  NotAuthorizedError,
  DraftLockedError,
  ChampionRestrictedError,
  InvalidMutationError,
} = require("../../services/canvasMutations");
const {
  MAX_SELECTION_RELAY_ITEMS,
  SelectionMoveSchema,
  SelectionMovedSchema,
} = require("@draft-sim/shared-types");

function buildIo() {
  const emit = vi.fn();
  const exceptEmit = vi.fn();
  const except = vi.fn().mockReturnValue({ emit: exceptEmit });
  const to = vi.fn().mockReturnValue({ emit, except });
  return { io: { to }, to, emit, except, exceptEmit };
}

function buildGate() {
  const fake = buildIo();
  const gate = createCanvasMutationGate({ io: fake.io });
  return { gate, ...fake };
}

const ACTOR = { userId: "user-1", socketId: "sock-1" };
const ANON = { userId: null, socketId: "sock-anon" };

function emptyPicks() {
  return Array(20).fill("");
}

function picksWith(entries) {
  const picks = emptyPicks();
  for (const [index, champ] of Object.entries(entries)) {
    picks[Number(index)] = champ;
  }
  return picks;
}

// UserCanvas responses keyed by canvas_id (findOne for single-canvas access,
// findAll for the any-canvas IN-clause lookup).
function mockPermissions(byCanvasId) {
  vi.spyOn(UserCanvas, "findOne").mockImplementation(async ({ where }) => {
    const permissions = byCanvasId[where.canvas_id];
    return permissions ? { permissions } : null;
  });
  vi.spyOn(UserCanvas, "findAll").mockImplementation(async ({ where }) => {
    const ids = Array.isArray(where.canvas_id)
      ? where.canvas_id
      : [where.canvas_id];
    return ids
      .filter((id) => byCanvasId[id])
      .map((id) => ({ canvas_id: id, permissions: byCanvasId[id] }));
  });
}

// CanvasDraft.findAll is called once with where.draft_id (containing
// canvases) and, on the restriction path, again with where.group_id
// (sibling drafts, Draft included).
function mockCanvasDrafts(containing, siblings = []) {
  vi.spyOn(CanvasDraft, "findAll").mockImplementation(async ({ where }) => {
    if (where && where.draft_id) return containing;
    return siblings;
  });
}

const EMPTY_ROLE_POOL_MAP = {
  top: [],
  jungle: [],
  mid: [],
  adc: [],
  support: [],
};

function poolRow(overrides = {}) {
  return {
    id: "pool-1",
    name: "My Pool",
    champions: { ...EMPTY_ROLE_POOL_MAP },
    version: 0,
    changed: vi.fn(),
    save: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function placementRow(overrides = {}) {
  return {
    id: "pl-1",
    canvas_id: "c-1",
    pool_id: "pool-1",
    ...overrides,
  };
}

// Hands the transaction callback a fake `t` carrying LOCK.UPDATE, matching
// what a real Sequelize transaction object exposes.
function mockTransaction() {
  const t = { LOCK: { UPDATE: "UPDATE" } };
  vi.spyOn(sequelize, "transaction").mockImplementation(async (cb) => cb(t));
  return t;
}

beforeEach(() => {
  vi.spyOn(Draft, "update").mockResolvedValue([1]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("applyDraftPicks — payload validation", () => {
  it("throws InvalidMutation when picks is not a 20-slot array", async () => {
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({ actor: ACTOR, draftId: "d-1", picks: ["Ahri"] }),
    ).rejects.toThrow(InvalidMutationError);
  });

  it("throws InvalidMutation when draftId is missing", async () => {
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({ actor: ACTOR, picks: emptyPicks() }),
    ).rejects.toThrow(InvalidMutationError);
  });
});

describe("applyDraftPicks — canvas draft authorization", () => {
  // Unauthenticated is distinct from forbidden so the REST adapter (slice 2+)
  // can map NOT_AUTHENTICATED -> 401 and NOT_AUTHORIZED -> 403.
  it("rejects an anonymous actor with NotAuthenticated", async () => {
    mockCanvasDrafts([{ canvas_id: "c-1", is_locked: false, group_id: null }]);
    const { gate } = buildGate();
    const err = await gate
      .applyDraftPicks({ actor: ANON, draftId: "d-1", picks: emptyPicks() })
      .then(
        () => null,
        (e) => e,
      );
    expect(err).toBeInstanceOf(NotAuthenticatedError);
    expect(err.code).toBe("NOT_AUTHENTICATED");
  });

  it("rejects an actor with only view permission", async () => {
    mockCanvasDrafts([{ canvas_id: "c-1", is_locked: false, group_id: null }]);
    mockPermissions({ "c-1": "view" });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({ actor: ACTOR, draftId: "d-1", picks: emptyPicks() }),
    ).rejects.toThrow(NotAuthorizedError);
  });

  // Documents the kept any-canvas quirk: edit/admin on ANY canvas containing
  // the draft grants pick permission. Benign today because cross-canvas
  // shared drafts are only versus-linked (read-only) — revisit if that changes.
  it("any-canvas quirk: edit on one of several containing canvases suffices", async () => {
    mockCanvasDrafts([
      { canvas_id: "c-1", is_locked: false, group_id: null },
      { canvas_id: "c-2", is_locked: false, group_id: null },
    ]);
    mockPermissions({ "c-1": "view", "c-2": "edit" });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({ actor: ACTOR, draftId: "d-1", picks: emptyPicks() }),
    ).resolves.toBeUndefined();
    expect(Draft.update).toHaveBeenCalled();
  });

  // The lock side of the quirk: a lock on ANY containing canvas blocks all.
  it("any-canvas quirk: lock on any containing canvas throws DraftLocked", async () => {
    mockCanvasDrafts([
      { canvas_id: "c-1", is_locked: true, group_id: null },
      { canvas_id: "c-2", is_locked: false, group_id: null },
    ]);
    mockPermissions({ "c-1": "edit", "c-2": "edit" });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({ actor: ACTOR, draftId: "d-1", picks: emptyPicks() }),
    ).rejects.toThrow(DraftLockedError);
    expect(Draft.update).not.toHaveBeenCalled();
  });
});

describe("applyDraftPicks — non-canvas draft authorization", () => {
  it("allows the draft owner", async () => {
    mockCanvasDrafts([]);
    vi.spyOn(Draft, "findByPk").mockResolvedValue({ owner_id: "user-1" });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({ actor: ACTOR, draftId: "d-1", picks: emptyPicks() }),
    ).resolves.toBeUndefined();
    expect(Draft.update).toHaveBeenCalled();
  });

  it("rejects a non-owner with NotAuthorized", async () => {
    mockCanvasDrafts([]);
    vi.spyOn(Draft, "findByPk").mockResolvedValue({ owner_id: "someone-else" });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({ actor: ACTOR, draftId: "d-1", picks: emptyPicks() }),
    ).rejects.toThrow(NotAuthorizedError);
  });

  it("rejects when the draft does not exist", async () => {
    mockCanvasDrafts([]);
    vi.spyOn(Draft, "findByPk").mockResolvedValue(null);
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({ actor: ACTOR, draftId: "d-1", picks: emptyPicks() }),
    ).rejects.toThrow(NotAuthorizedError);
  });
});

describe("applyDraftPicks — group restrictions", () => {
  function mockGroup(group) {
    vi.spyOn(CanvasGroup, "findByPk").mockResolvedValue(group);
  }

  function sibling(id, picks, seriesIndex = 0) {
    return { Draft: { id, picks, seriesIndex } };
  }

  function setupGroupDraft({ group, siblings, currentPicks = emptyPicks() }) {
    mockCanvasDrafts(
      [{ canvas_id: "c-1", is_locked: false, group_id: "g-1" }],
      siblings,
    );
    mockPermissions({ "c-1": "edit" });
    mockGroup(group);
    vi.spyOn(Draft, "findByPk").mockResolvedValue({ picks: currentPicks });
  }

  it("rejects a newly placed disabled champion with ChampionRestricted", async () => {
    setupGroupDraft({
      group: { type: "custom", metadata: { disabledChampions: ["Ahri"] } },
      siblings: [],
    });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({
        actor: ACTOR,
        draftId: "d-1",
        picks: picksWith({ 10: "Ahri" }),
      }),
    ).rejects.toThrow(ChampionRestrictedError);
    expect(Draft.update).not.toHaveBeenCalled();
  });

  it("allows saving when a disabled champion was already present (changed-index detection)", async () => {
    setupGroupDraft({
      group: { type: "custom", metadata: { disabledChampions: ["Ahri"] } },
      siblings: [],
      currentPicks: picksWith({ 10: "Ahri" }),
    });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({
        actor: ACTOR,
        draftId: "d-1",
        picks: picksWith({ 10: "Ahri", 11: "Zed" }),
      }),
    ).resolves.toBeUndefined();
    expect(Draft.update).toHaveBeenCalled();
  });

  it("fearless (custom group): champion picked elsewhere is rejected in a pick slot", async () => {
    setupGroupDraft({
      group: { type: "custom", metadata: { draftMode: "fearless" } },
      siblings: [sibling("d-2", picksWith({ 10: "Ahri" }))],
    });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({
        actor: ACTOR,
        draftId: "d-1",
        picks: picksWith({ 15: "Ahri" }),
      }),
    ).rejects.toThrow(ChampionRestrictedError);
  });

  it("fearless (custom group): restricted champion is still allowed as a ban (index < 10)", async () => {
    setupGroupDraft({
      group: { type: "custom", metadata: { draftMode: "fearless" } },
      siblings: [sibling("d-2", picksWith({ 10: "Ahri" }))],
    });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({
        actor: ACTOR,
        draftId: "d-1",
        picks: picksWith({ 0: "Ahri" }),
      }),
    ).resolves.toBeUndefined();
  });

  it("ironman (custom group): restricted champion is rejected even in ban slots", async () => {
    setupGroupDraft({
      group: { type: "custom", metadata: { draftMode: "ironman" } },
      siblings: [sibling("d-2", picksWith({ 0: "Ahri" }))],
    });
    const { gate } = buildGate();
    await expect(
      gate.applyDraftPicks({
        actor: ACTOR,
        draftId: "d-1",
        picks: picksWith({ 3: "Ahri" }),
      }),
    ).rejects.toThrow(ChampionRestrictedError);
  });

  it("series group: mode comes from metadata.seriesType and only earlier games restrict", async () => {
    setupGroupDraft({
      group: { type: "series", metadata: { seriesType: "fearless" } },
      siblings: [
        sibling("d-1", emptyPicks(), 1),
        sibling("d-0", picksWith({ 10: "Ahri" }), 0),
        sibling("d-2", picksWith({ 10: "Zed" }), 2),
      ],
    });
    const { gate } = buildGate();
    // "Ahri" comes from game 1 (earlier) — restricted.
    await expect(
      gate.applyDraftPicks({
        actor: ACTOR,
        draftId: "d-1",
        picks: picksWith({ 15: "Ahri" }),
      }),
    ).rejects.toThrow(ChampionRestrictedError);
    // "Zed" comes from game 3 (later) — editing game 2 is not blocked by it.
    await expect(
      gate.applyDraftPicks({
        actor: ACTOR,
        draftId: "d-1",
        picks: picksWith({ 15: "Zed" }),
      }),
    ).resolves.toBeUndefined();
  });
});

describe("applyDraftPicks — persistence and broadcast", () => {
  it("persists picks and broadcasts draftUpdate to the draft room and every canvas room", async () => {
    mockCanvasDrafts([
      { canvas_id: "c-1", is_locked: false, group_id: null },
      { canvas_id: "c-2", is_locked: false, group_id: null },
    ]);
    mockPermissions({ "c-1": "edit", "c-2": "view" });
    const { gate, to, emit } = buildGate();
    const picks = picksWith({ 10: "Ahri" });
    Draft.update.mockResolvedValue([1, [{ picksVersion: 5 }]]);

    await gate.applyDraftPicks({ actor: ACTOR, draftId: "d-1", picks });

    expect(Draft.update).toHaveBeenCalledWith(
      {
        picks,
        picksVersion: sequelize.literal('"picksVersion" + 1'),
        lastPickMutationId: null,
        // "Changed since your last visit": the writer is the last editor.
        last_edited_at: expect.any(Date),
        last_edited_by: ACTOR.userId,
      },
      { where: { id: "d-1" }, returning: true },
    );
    expect(to).toHaveBeenCalledWith("d-1");
    expect(to).toHaveBeenCalledWith("c-1");
    expect(to).toHaveBeenCalledWith("c-2");
    expect(emit).toHaveBeenCalledWith("draftUpdate", { id: "d-1", picks, picksVersion: 5 }, "d-1");
  });
});

describe("ephemeral relays — authorize → broadcast only", () => {
  it("relayObjectMove broadcasts to the whole canvas room, sender included", async () => {
    mockPermissions({ "c-1": "edit" });
    const { gate, to, emit, except } = buildGate();

    await gate.relayObjectMove({
      actor: ACTOR,
      canvasId: "c-1",
      draftId: "d-1",
      positionX: 10,
      positionY: 20,
    });

    expect(to).toHaveBeenCalledWith("c-1");
    expect(emit).toHaveBeenCalledWith(
      "canvasObjectMoved",
      { draftId: "d-1", positionX: 10, positionY: 20 },
      "c-1",
    );
    expect(except).not.toHaveBeenCalled();
  });

  it("relayObjectMove rejects an anonymous actor without emitting", async () => {
    const { gate, emit, exceptEmit } = buildGate();
    await expect(
      gate.relayObjectMove({
        actor: ANON,
        canvasId: "c-1",
        draftId: "d-1",
        positionX: 0,
        positionY: 0,
      }),
    ).rejects.toThrow(NotAuthenticatedError);
    expect(emit).not.toHaveBeenCalled();
    expect(exceptEmit).not.toHaveBeenCalled();
  });

  it("relayObjectMove rejects a view-only actor", async () => {
    mockPermissions({ "c-1": "view" });
    const { gate } = buildGate();
    await expect(
      gate.relayObjectMove({
        actor: ACTOR,
        canvasId: "c-1",
        draftId: "d-1",
        positionX: 0,
        positionY: 0,
      }),
    ).rejects.toThrow(NotAuthorizedError);
  });

  it("relayAnnotationMove refuses a view-only actor without broadcasting", async () => {
    mockPermissions({ "c-1": "view" });
    const { gate, to, emit, exceptEmit } = buildGate();

    await expect(
      gate.relayAnnotationMove({
        actor: ACTOR,
        canvasId: "c-1",
        annotationId: "a-1",
        positionX: 1,
        positionY: 2,
      }),
    ).rejects.toThrow(NotAuthorizedError);

    expect(to).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(exceptEmit).not.toHaveBeenCalled();
  });

  it("relayAnnotationMove broadcasts to the whole canvas room, sender included", async () => {
    mockPermissions({ "c-1": "edit" });
    const { gate, to, emit, except } = buildGate();

    await gate.relayAnnotationMove({
      actor: ACTOR,
      canvasId: "c-1",
      annotationId: "a-1",
      positionX: 10,
      positionY: 20,
    });

    expect(to).toHaveBeenCalledWith("c-1");
    expect(emit).toHaveBeenCalledWith(
      "annotationMoved",
      { annotationId: "a-1", positionX: 10, positionY: 20 },
      "c-1",
    );
    expect(except).not.toHaveBeenCalled();
  });

  it("relayAnnotationResize refuses a view-only actor without broadcasting", async () => {
    mockPermissions({ "c-1": "view" });
    const { gate, to, emit, exceptEmit } = buildGate();

    await expect(
      gate.relayAnnotationResize({
        actor: ACTOR,
        canvasId: "c-1",
        annotationId: "a-1",
        positionX: 16,
        width: 700,
        height: 384,
      }),
    ).rejects.toThrow(NotAuthorizedError);

    expect(to).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(exceptEmit).not.toHaveBeenCalled();
  });

  // The DELIBERATE asymmetry with `relayAnnotationMove` two tests up, which
  // broadcasts to the whole room INCLUDING the sender. A resize follows the
  // GROUP resize shape instead, because the client has no "am I resizing this
  // one" signal to discard its own echo with — `annotationMoved`'s receiver
  // guards on `draggedAnnotationId()`, and there is no resize equivalent. A
  // 25ms-debounced echo carrying a stale size would land on top of the live
  // optimistic store write and rubber-band the note under the cursor.
  it("relayAnnotationResize excludes the sender's socket from the broadcast", async () => {
    mockPermissions({ "c-1": "edit" });
    const { gate, to, emit, except, exceptEmit } = buildGate();

    await gate.relayAnnotationResize({
      actor: ACTOR,
      canvasId: "c-1",
      annotationId: "a-1",
      positionX: 16,
      width: 700,
      height: 384,
    });

    expect(to).toHaveBeenCalledWith("c-1");
    expect(except).toHaveBeenCalledWith("sock-1");
    expect(exceptEmit).toHaveBeenCalledWith("annotationResized", {
      annotationId: "a-1",
      positionX: 16,
      width: 700,
      height: 384,
    });
    // Both halves matter: dropping `.except` would route the broadcast through
    // the plain `emit` spy, and this is what says that is not allowed.
    expect(emit).not.toHaveBeenCalled();
  });

  it("relayVertexMove broadcasts vertexMoved to the canvas room", async () => {
    mockPermissions({ "c-1": "edit" });
    const { gate, to, emit } = buildGate();

    await gate.relayVertexMove({
      actor: ACTOR,
      canvasId: "c-1",
      connectionId: "conn-1",
      vertexId: "v-1",
      x: 5,
      y: 6,
    });

    expect(to).toHaveBeenCalledWith("c-1");
    expect(emit).toHaveBeenCalledWith("vertexMoved", {
      connectionId: "conn-1",
      vertexId: "v-1",
      x: 5,
      y: 6,
    });
  });

  it("relayGroupMove excludes the sender's socket from the broadcast", async () => {
    mockPermissions({ "c-1": "edit" });
    const { gate, to, emit, except, exceptEmit } = buildGate();

    await gate.relayGroupMove({
      actor: ACTOR,
      canvasId: "c-1",
      groupId: "g-1",
      positionX: 1,
      positionY: 2,
    });

    expect(to).toHaveBeenCalledWith("c-1");
    expect(except).toHaveBeenCalledWith("sock-1");
    // `subtree: true` marks this as the LIVE channel: receivers derive their own
    // delta and move the whole subtree. No other producer of `groupMoved` sets
    // it — a commit broadcast is a set of complete absolute row-setters.
    expect(exceptEmit).toHaveBeenCalledWith("groupMoved", {
      subtree: true,
      groupId: "g-1",
      positionX: 1,
      positionY: 2,
    });
    expect(emit).not.toHaveBeenCalled();
  });

  it("relayGroupResize excludes the sender's socket from the broadcast", async () => {
    mockPermissions({ "c-1": "edit" });
    const { gate, except, exceptEmit } = buildGate();

    await gate.relayGroupResize({
      actor: ACTOR,
      canvasId: "c-1",
      groupId: "g-1",
      width: 100,
      height: 200,
      positionX: 3,
    });

    expect(except).toHaveBeenCalledWith("sock-1");
    expect(exceptEmit).toHaveBeenCalledWith("groupResized", {
      groupId: "g-1",
      width: 100,
      height: 200,
      positionX: 3,
    });
  });
});

describe("relaySelectionMove — authorized, validated batch relay", () => {
  const draft = { draftId: "d-1", positionX: -12.5, positionY: 0 };
  const group = { groupId: "g-1", positionX: 100, positionY: 200.25 };
  const annotation = { annotationId: "a-1", positionX: 1, positionY: -2 };
  const pool = { placementId: "pl-1", positionX: 3, positionY: 4 };
  const payload = { drafts: [draft], groups: [group], annotations: [annotation], pools: [pool] };

  it.each(["edit", "admin"])("broadcasts one batch to the canvas except the sender for %s access", async (permission) => {
    mockPermissions({ "c-1": permission });
    const { gate, to, emit, except, exceptEmit } = buildGate();

    await gate.relaySelectionMove({ actor: ACTOR, canvasId: "c-1", ...payload });

    expect(UserCanvas.findOne).toHaveBeenCalledWith({
      where: { canvas_id: "c-1", user_id: "user-1" },
    });
    expect(to).toHaveBeenCalledExactlyOnceWith("c-1");
    expect(except).toHaveBeenCalledExactlyOnceWith("sock-1");
    expect(exceptEmit).toHaveBeenCalledExactlyOnceWith("selectionMoved", payload);
    expect(emit).not.toHaveBeenCalled();
    expect(Draft.update).not.toHaveBeenCalled();
  });

  it.each([
    ["anonymous", ANON, {}, NotAuthenticatedError],
    ["view-only", ACTOR, { "c-1": "view" }, NotAuthorizedError],
    ["no access", ACTOR, {}, NotAuthorizedError],
  ])("rejects %s actors before validating or broadcasting", async (_label, actor, permissions, ErrorClass) => {
    mockPermissions(permissions);
    const { gate, to, emit, exceptEmit } = buildGate();

    // Invalid content must not bypass authorization or leak a validation error.
    await expect(gate.relaySelectionMove({
      actor, canvasId: "c-1", drafts: null, groups: null,
    })).rejects.toThrow(ErrorClass);

    expect(to).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(exceptEmit).not.toHaveBeenCalled();
  });

  it.each([
    ["one draft", { drafts: [draft], groups: [] }],
    ["one group", { drafts: [], groups: [group] }],
    ["one annotation", { drafts: [], groups: [], annotations: [annotation] }],
    ["one pool", { drafts: [], groups: [], pools: [pool] }],
    ["500 items across all four arrays", {
      drafts: Array(125).fill(draft), groups: Array(125).fill(group),
      annotations: Array(125).fill(annotation), pools: Array(125).fill(pool),
    }],
    ["500 mixed items", {
      drafts: Array.from({ length: 250 }, (_, i) => ({ ...draft, draftId: `d-${i}` })),
      groups: Array.from({ length: 250 }, (_, i) => ({ ...group, groupId: `g-${i}` })),
    }],
  ])("accepts %s", async (_label, batch) => {
    mockPermissions({ "c-1": "edit" });
    const { gate, exceptEmit } = buildGate();

    await gate.relaySelectionMove({ actor: ACTOR, canvasId: "c-1", ...batch });

    expect(exceptEmit).toHaveBeenCalledExactlyOnceWith("selectionMoved", {
      annotations: [], pools: [], ...batch,
    });
    expect(SelectionMoveSchema.safeParse({ canvasId: "c-1", ...batch }).success).toBe(true);
    expect(SelectionMovedSchema.safeParse(batch).success).toBe(true);
  });

  const invalidBatches = [
    ["missing drafts", { groups: [group] }],
    ["missing groups", { drafts: [draft] }],
    ["non-array drafts", { drafts: {}, groups: [] }],
    ["non-array groups", { drafts: [], groups: "groups" }],
    ["null arrays", { drafts: null, groups: null }],
    ["empty batch", { drafts: [], groups: [] }],
    ["non-array annotations", { drafts: [], groups: [], annotations: {} }],
    ["null pools", { drafts: [], groups: [], pools: null }],
    ["missing annotation id", { drafts: [], groups: [], annotations: [{ positionX: 1, positionY: 2 }] }],
    ["non-string pool id", { drafts: [], groups: [], pools: [{ ...pool, placementId: 1 }] }],
    ["501 items across all four arrays", {
      drafts: Array(125).fill(draft), groups: Array(125).fill(group),
      annotations: Array(125).fill(annotation), pools: Array(126).fill(pool),
    }],
    ["null draft", { drafts: [null], groups: [] }],
    ["null group", { drafts: [], groups: [null] }],
    ["non-string draft id", { drafts: [{ ...draft, draftId: 1 }], groups: [] }],
    ["missing group id", { drafts: [], groups: [{ positionX: 1, positionY: 2 }] }],
    ["501 drafts", {
      drafts: Array.from({ length: 501 }, (_, i) => ({ ...draft, draftId: `d-${i}` })),
      groups: [],
    }],
    ["501 combined items", {
      drafts: Array.from({ length: 250 }, (_, i) => ({ ...draft, draftId: `d-${i}` })),
      groups: Array.from({ length: 251 }, (_, i) => ({ ...group, groupId: `g-${i}` })),
    }],
  ];
  for (const [arrayKey, entry] of [["drafts", draft], ["groups", group], ["annotations", annotation], ["pools", pool]]) {
    for (const coordinate of ["positionX", "positionY"]) {
      for (const value of [NaN, Infinity, -Infinity, "10", null, undefined]) {
        invalidBatches.push([
          `${arrayKey} ${coordinate}=${String(value)}`,
          { drafts: [], groups: [], [arrayKey]: [{ ...entry, [coordinate]: value }] },
        ]);
      }
    }
  }

  it.each(invalidBatches)("rejects %s with the gate's existing validation code", async (_label, batch) => {
    mockPermissions({ "c-1": "edit" });
    const { gate, to, emit, exceptEmit } = buildGate();

    await expect(gate.relaySelectionMove({
      actor: ACTOR, canvasId: "c-1", ...batch,
    })).rejects.toMatchObject({
      name: "InvalidMutationError",
      code: "INVALID_MUTATION",
    });
    expect(SelectionMoveSchema.safeParse({ canvasId: "c-1", ...batch }).success).toBe(false);
    expect(SelectionMovedSchema.safeParse(batch).success).toBe(false);
    expect(to).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(exceptEmit).not.toHaveBeenCalled();
  });

  it("exports the 500-item limit and requires canvasId only on the client schema", () => {
    expect(MAX_SELECTION_RELAY_ITEMS).toBe(500);
    expect(SelectionMoveSchema.safeParse(payload).success).toBe(false);
    expect(SelectionMoveSchema.safeParse({ canvasId: 1, ...payload }).success).toBe(false);
    expect(SelectionMovedSchema.parse(payload)).toEqual(payload);
  });
});

describe("assertCanvasAccess — required level", () => {
  it("module-scope export is the same function exposed by a gate instance", () => {
    const { gate } = buildGate();
    expect(gate.assertCanvasAccess).toBe(assertCanvasAccess);
  });

  it("checkCanvasAccess returns the row when edit permission meets edit level", async () => {
    const row = { canvas_id: "c-1", user_id: "user-1", permissions: "edit" };
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue(row);

    await expect(
      checkCanvasAccess({ userId: "user-1", canvasId: "c-1" }),
    ).resolves.toBe(row);
  });

  it("checkCanvasAccess returns the row when admin permission meets edit level", async () => {
    const row = { canvas_id: "c-1", user_id: "user-1", permissions: "admin" };
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue(row);

    await expect(
      checkCanvasAccess({ userId: "user-1", canvasId: "c-1", level: "edit" }),
    ).resolves.toBe(row);
  });

  it("checkCanvasAccess returns the row when admin permission meets admin level", async () => {
    const row = { canvas_id: "c-1", user_id: "user-1", permissions: "admin" };
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue(row);

    await expect(
      checkCanvasAccess({ userId: "user-1", canvasId: "c-1", level: "admin" }),
    ).resolves.toBe(row);
  });

  it("checkCanvasAccess returns null when the row is missing", async () => {
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue(null);

    await expect(
      checkCanvasAccess({ userId: "user-1", canvasId: "c-1" }),
    ).resolves.toBeNull();
  });

  it("checkCanvasAccess returns null when the level is not met", async () => {
    const row = { canvas_id: "c-1", user_id: "user-1", permissions: "edit" };
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue(row);

    await expect(
      checkCanvasAccess({ userId: "user-1", canvasId: "c-1", level: "admin" }),
    ).resolves.toBeNull();
  });

  it("checkCanvasAccess returns null when userId is missing", async () => {
    const findOne = vi.spyOn(UserCanvas, "findOne");

    await expect(
      checkCanvasAccess({ userId: null, canvasId: "c-1" }),
    ).resolves.toBeNull();
    expect(findOne).not.toHaveBeenCalled();
  });

  it("assertCanvasAccess returns the row on success", async () => {
    const row = { canvas_id: "c-1", user_id: "user-1", permissions: "edit" };
    vi.spyOn(UserCanvas, "findOne").mockResolvedValue(row);

    await expect(
      assertCanvasAccess({ userId: "user-1", canvasId: "c-1" }),
    ).resolves.toBe(row);
  });

  it("assertCanvasAccess throws NotAuthenticated when userId is missing", async () => {
    await expect(
      assertCanvasAccess({ userId: null, canvasId: "c-1" }),
    ).rejects.toThrow(NotAuthenticatedError);
  });

  it("admin level rejects an actor with only edit permission", async () => {
    mockPermissions({ "c-1": "edit" });
    const { gate } = buildGate();
    await expect(
      gate.assertCanvasAccess({ userId: "user-1", canvasId: "c-1", level: "admin" }),
    ).rejects.toThrow(NotAuthorizedError);
  });

  it("edit level accepts an admin actor", async () => {
    mockPermissions({ "c-1": "admin" });
    const { gate } = buildGate();
    await expect(
      gate.assertCanvasAccess({ userId: "user-1", canvasId: "c-1", level: "edit" }),
    ).resolves.toEqual({ permissions: "admin" });
  });

  it("typed errors are CanvasMutationError instances with stable codes", async () => {
    mockPermissions({});
    const { gate } = buildGate();
    const err = await gate
      .assertCanvasAccess({ userId: "user-1", canvasId: "c-1", level: "edit" })
      .then(
        () => null,
        (e) => e,
      );
    expect(err).toBeInstanceOf(CanvasMutationError);
    expect(err).toBeInstanceOf(NotAuthorizedError);
    expect(err.code).toBe("NOT_AUTHORIZED");
  });
});

describe("pool champion ops — applyPoolAddChampion / applyPoolRemoveChampion", () => {
  it("adding the same champion twice (two separate calls) leaves one entry — idempotency at the call site", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    const pool = poolRow();
    vi.spyOn(Pool, "findByPk").mockResolvedValue(pool);
    const { gate } = buildGate();

    await gate.applyPoolAddChampion({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      role: "top",
      championId: "Ahri",
    });
    await gate.applyPoolAddChampion({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      role: "top",
      championId: "Ahri",
    });

    expect(pool.champions.top).toEqual(["Ahri"]);
    expect(pool.version).toBe(2);
  });

  it("rejects an actor without edit permission with NotAuthorizedError, no write, no emit", async () => {
    mockPermissions({ "c-1": "view" });
    const findOne = vi.spyOn(CanvasPoolPlacement, "findOne");
    const findByPk = vi.spyOn(Pool, "findByPk");
    const { gate, emit, exceptEmit } = buildGate();

    await expect(
      gate.applyPoolAddChampion({
        actor: ACTOR,
        canvasId: "c-1",
        placementId: "pl-1",
        role: "top",
        championId: "Ahri",
      }),
    ).rejects.toThrow(NotAuthorizedError);

    expect(findOne).not.toHaveBeenCalled();
    expect(findByPk).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(exceptEmit).not.toHaveBeenCalled();
  });

  it("a placementId scoped to a different canvas (findOne returns null) throws InvalidMutationError", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    // The lookup is scoped to { id, canvas_id }: a placement that exists but
    // belongs to another canvas simply doesn't match and resolves null.
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(null);
    const { gate } = buildGate();

    await expect(
      gate.applyPoolAddChampion({
        actor: ACTOR,
        canvasId: "c-1",
        placementId: "pl-from-other-canvas",
        role: "top",
        championId: "Ahri",
      }),
    ).rejects.toThrow(InvalidMutationError);
  });

  it("removing a champion that isn't present leaves the map unchanged but still broadcasts the canonical state", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    const pool = poolRow({
      champions: { ...EMPTY_ROLE_POOL_MAP, top: ["Zed"] },
    });
    vi.spyOn(Pool, "findByPk").mockResolvedValue(pool);
    const { gate, to, except, exceptEmit, emit } = buildGate();

    await gate.applyPoolRemoveChampion({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      role: "top",
      championId: "Ahri", // not present
    });

    expect(pool.champions.top).toEqual(["Zed"]);
    expect(to).toHaveBeenCalledWith("c-1");
    expect(except).toHaveBeenCalledWith("sock-1");
    expect(exceptEmit).toHaveBeenCalledWith("poolUpdate", {
      placementId: "pl-1",
      pool: {
        id: pool.id,
        name: pool.name,
        champions: pool.champions,
        version: pool.version,
      },
    });
    expect(emit).not.toHaveBeenCalled();
  });

  it("throws InvalidMutationError, not a bare TypeError, when the pool row is deleted between the two lookups", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    vi.spyOn(Pool, "findByPk").mockResolvedValue(null);
    const { gate } = buildGate();

    const err = await gate
      .applyPoolAddChampion({
        actor: ACTOR,
        canvasId: "c-1",
        placementId: "pl-1",
        role: "top",
        championId: "Ahri",
      })
      .then(
        () => null,
        (e) => e,
      );

    expect(err).toBeInstanceOf(InvalidMutationError);
    expect(err).not.toBeInstanceOf(TypeError);
  });

  it("locks the pool row for update inside the transaction", async () => {
    mockPermissions({ "c-1": "edit" });
    const t = mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    const pool = poolRow();
    const findByPk = vi.spyOn(Pool, "findByPk").mockResolvedValue(pool);
    const { gate } = buildGate();

    await gate.applyPoolAddChampion({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      role: "top",
      championId: "Ahri",
    });

    expect(findByPk).toHaveBeenCalledWith(
      "pool-1",
      expect.objectContaining({ lock: t.LOCK.UPDATE, transaction: t }),
    );
  });

  it("broadcasts poolUpdate EXCLUDING the sender, with the version bumped by exactly 1", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    const pool = poolRow({ version: 3 });
    vi.spyOn(Pool, "findByPk").mockResolvedValue(pool);
    const { gate, to, except, exceptEmit, emit } = buildGate();

    await gate.applyPoolAddChampion({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      role: "top",
      championId: "Ahri",
    });

    expect(pool.version).toBe(4);
    expect(to).toHaveBeenCalledWith("c-1");
    expect(except).toHaveBeenCalledWith("sock-1");
    expect(exceptEmit).toHaveBeenCalledWith("poolUpdate", {
      placementId: "pl-1",
      pool: {
        id: pool.id,
        name: pool.name,
        champions: pool.champions,
        version: 4,
      },
    });
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("pool champion ops — applyPoolReorderRole", () => {
  it("permutes the bucket, bumps version, and excludes the sender from the broadcast", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    const pool = poolRow({
      champions: { ...EMPTY_ROLE_POOL_MAP, top: ["Ahri", "Gnar", "Sett"] },
    });
    vi.spyOn(Pool, "findByPk").mockResolvedValue(pool);
    const { gate, emit, exceptEmit } = buildGate();

    await gate.applyPoolReorderRole({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      role: "top",
      championIds: ["Sett", "Ahri", "Gnar"],
    });

    expect(pool.champions.top).toEqual(["Sett", "Ahri", "Gnar"]);
    expect(pool.version).toBe(1);
    expect(exceptEmit).toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  // The reason the op carries an ORDER rather than an index move: it is
  // resolved against whatever the bucket holds AT COMMIT TIME, so a champion
  // another editor added while this was in flight is not erased by it.
  it("appends a champion the payload never mentioned instead of dropping it", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    const pool = poolRow({
      // Kaisa landed between the client reading the bucket and this commit.
      champions: { ...EMPTY_ROLE_POOL_MAP, top: ["Ahri", "Gnar", "Kaisa"] },
    });
    vi.spyOn(Pool, "findByPk").mockResolvedValue(pool);
    const { gate } = buildGate();

    await gate.applyPoolReorderRole({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      role: "top",
      championIds: ["Gnar", "Ahri"],
    });

    expect(pool.champions.top).toEqual(["Gnar", "Ahri", "Kaisa"]);
  });

  it("drops payload ids the bucket no longer holds (a concurrent remove stays removed)", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    const pool = poolRow({ champions: { ...EMPTY_ROLE_POOL_MAP, top: ["Gnar"] } });
    vi.spyOn(Pool, "findByPk").mockResolvedValue(pool);
    const { gate } = buildGate();

    await gate.applyPoolReorderRole({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      role: "top",
      championIds: ["Ahri", "Gnar"],
    });

    expect(pool.champions.top).toEqual(["Gnar"]);
  });

  it("rejects a bad role and a non-array payload before touching the DB", async () => {
    mockPermissions({ "c-1": "edit" });
    const findOne = vi.spyOn(CanvasPoolPlacement, "findOne");
    const { gate } = buildGate();

    await expect(
      gate.applyPoolReorderRole({
        actor: ACTOR,
        canvasId: "c-1",
        placementId: "pl-1",
        role: "botlane",
        championIds: ["Ahri"],
      }),
    ).rejects.toThrow(InvalidMutationError);

    await expect(
      gate.applyPoolReorderRole({
        actor: ACTOR,
        canvasId: "c-1",
        placementId: "pl-1",
        role: "top",
        championIds: "Ahri",
      }),
    ).rejects.toThrow(InvalidMutationError);

    await expect(
      gate.applyPoolReorderRole({
        actor: ACTOR,
        canvasId: "c-1",
        placementId: "pl-1",
        role: "top",
        championIds: ["Ahri", ""],
      }),
    ).rejects.toThrow(InvalidMutationError);

    expect(findOne).not.toHaveBeenCalled();
  });

  it("rejects an actor without edit permission with NotAuthorizedError, no write", async () => {
    mockPermissions({ "c-1": "view" });
    const findByPk = vi.spyOn(Pool, "findByPk");
    const { gate, emit, exceptEmit } = buildGate();

    await expect(
      gate.applyPoolReorderRole({
        actor: ACTOR,
        canvasId: "c-1",
        placementId: "pl-1",
        role: "top",
        championIds: ["Ahri"],
      }),
    ).rejects.toThrow(NotAuthorizedError);

    expect(findByPk).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(exceptEmit).not.toHaveBeenCalled();
  });
});

describe("pool champion ops — applyPoolReplace", () => {
  it("swaps the whole champions map", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    const pool = poolRow({
      champions: { ...EMPTY_ROLE_POOL_MAP, top: ["Zed"] },
    });
    vi.spyOn(Pool, "findByPk").mockResolvedValue(pool);
    const { gate } = buildGate();
    const newMap = { ...EMPTY_ROLE_POOL_MAP, jungle: ["LeeSin"] };

    await gate.applyPoolReplace({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      champions: newMap,
    });

    expect(pool.champions).toEqual(newMap);
  });

  it("rejects an invalid map (missing a role key) with InvalidMutationError", async () => {
    const { gate } = buildGate();

    await expect(
      gate.applyPoolReplace({
        actor: ACTOR,
        canvasId: "c-1",
        placementId: "pl-1",
        champions: { top: [], jungle: [], mid: [], adc: [] }, // missing support
      }),
    ).rejects.toThrow(InvalidMutationError);
  });

  it("broadcasts poolUpdate INCLUDING the sender (unlike add/remove)", async () => {
    mockPermissions({ "c-1": "edit" });
    mockTransaction();
    vi.spyOn(CanvasPoolPlacement, "findOne").mockResolvedValue(placementRow());
    const pool = poolRow({ version: 1 });
    vi.spyOn(Pool, "findByPk").mockResolvedValue(pool);
    const { gate, to, except, emit } = buildGate();
    const newMap = { ...EMPTY_ROLE_POOL_MAP, support: ["Braum"] };

    await gate.applyPoolReplace({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      champions: newMap,
    });

    expect(to).toHaveBeenCalledWith("c-1");
    expect(except).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith("poolUpdate", {
      placementId: "pl-1",
      pool: {
        id: pool.id,
        name: pool.name,
        champions: newMap,
        version: 2,
      },
    });
  });
});

describe("relayPoolMove — ephemeral drag relay", () => {
  it("authorizes then broadcasts poolMoved to the whole room, sender included, with NO persistence", async () => {
    mockPermissions({ "c-1": "edit" });
    const findOne = vi.spyOn(CanvasPoolPlacement, "findOne");
    const findByPk = vi.spyOn(Pool, "findByPk");
    const { gate, to, emit, except } = buildGate();

    await gate.relayPoolMove({
      actor: ACTOR,
      canvasId: "c-1",
      placementId: "pl-1",
      positionX: 5,
      positionY: 9,
    });

    expect(to).toHaveBeenCalledWith("c-1");
    expect(emit).toHaveBeenCalledWith(
      "poolMoved",
      { placementId: "pl-1", positionX: 5, positionY: 9 },
      "c-1",
    );
    expect(except).not.toHaveBeenCalled();
    expect(findOne).not.toHaveBeenCalled();
    expect(findByPk).not.toHaveBeenCalled();
  });

  it("rejects a view-only actor without broadcasting", async () => {
    mockPermissions({ "c-1": "view" });
    const { gate, emit, exceptEmit } = buildGate();

    await expect(
      gate.relayPoolMove({
        actor: ACTOR,
        canvasId: "c-1",
        placementId: "pl-1",
        positionX: 5,
        positionY: 9,
      }),
    ).rejects.toThrow(NotAuthorizedError);
    expect(emit).not.toHaveBeenCalled();
    expect(exceptEmit).not.toHaveBeenCalled();
  });
});
