import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const transport = require("../../services/navigatorTransport");

// A broadcast double backed by real room membership, so the compressed /
// plain split is exercised the way socket.io's in-memory adapter sees it.
function buildRoomIo(members) {
  const rooms = new Map();
  for (const [room, ids] of Object.entries(members)) rooms.set(room, new Set(ids));
  const sent = [];
  const to = vi.fn((room) => {
    const target = {
      except: (excluded) => ({
        emit: (event, payload) => sent.push({ room, except: excluded, event, payload }),
      }),
      emit: (event, payload) => sent.push({ room, except: null, event, payload }),
    };
    return target;
  });
  return { io: { to, sockets: { adapter: { rooms } } }, sent };
}

function bigTree(n) {
  return {
    championIds: [],
    children: Array.from({ length: n }, (_, i) => ({
      championIds: [`Champ${i}`],
      scores: { composite: i / n, compStrength: 0.5, informationValue: 0.25 },
      children: [],
    })),
  };
}

function snapshotOf(source, tree, extra = {}) {
  return {
    source,
    id: source === "partial" ? null : "snap-1",
    navigator_draft_id: "draft-1",
    after_event_id: "ev-1",
    tree,
    scenarios: [{ name: "Robust" }],
    meta: { depthReached: 3, inProgress: source === "partial" },
    createdAt: source === "partial" ? null : new Date("2026-12-25T00:00:00Z"),
    updatedAt: source === "partial" ? null : new Date("2026-12-25T00:00:00Z"),
    ...extra,
  };
}

const draft = { id: "draft-1", session_id: "sess-1" };
const events = [{ id: "ev-1", champion_id: "Aatrox" }];

describe("serializeUpdate", () => {
  it("produces exactly the JSON socket.io would send, plus the content hash", () => {
    const payload = { draft, events, snapshot: snapshotOf("partial", bigTree(3)) };
    const { json, contentHash, snapshot } = transport.serializeUpdate(payload);
    expect(JSON.parse(json)).toEqual(
      JSON.parse(JSON.stringify({ ...payload, snapshot: { ...payload.snapshot, content_hash: contentHash } })),
    );
    expect(snapshot.content_hash).toBe(contentHash);
    // The hash covers tree + scenarios only: meta and identity do not move it.
    const final = transport.serializeUpdate({
      draft,
      events,
      snapshot: snapshotOf("persisted", bigTree(3), { meta: { depthReached: 3, inProgress: false } }),
    });
    expect(final.contentHash).toBe(contentHash);
    const deeper = transport.serializeUpdate({ draft, events, snapshot: snapshotOf("persisted", bigTree(4)) });
    expect(deeper.contentHash).not.toBe(contentHash);
  });

  it("leaves a snapshot-less payload alone", () => {
    const { json, contentHash } = transport.serializeUpdate({ draft, events, snapshot: null });
    expect(contentHash).toBeNull();
    expect(JSON.parse(json)).toEqual(JSON.parse(JSON.stringify({ draft, events, snapshot: null })));
  });
});

describe("broadcastDraftUpdate", () => {
  const members = {
    "navigator:sess-1": ["a", "b", "old"],
    "navigator:sess-1:z": ["a", "b"],
  };

  it("deflates a large payload once for compressing watchers and keeps plain JSON for the rest", () => {
    const { io, sent } = buildRoomIo(members);
    const payload = { draft, events, snapshot: snapshotOf("partial", bigTree(2000)) };
    const hash = transport.broadcastDraftUpdate(io, "sess-1", payload);

    expect(sent).toHaveLength(2);
    const z = sent.find((s) => s.room === "navigator:sess-1:z");
    expect(z.event).toBe("navigatorDraftUpdateZ");
    expect(Buffer.isBuffer(z.payload)).toBe(true);
    const json = JSON.stringify({ ...payload, snapshot: { ...payload.snapshot, content_hash: hash } });
    expect(z.payload.length).toBeLessThan(json.length / 5);
    // Compression round trip: inflating gives back the payload.
    expect(JSON.parse(transport.inflate(z.payload))).toEqual(JSON.parse(json));

    const plain = sent.find((s) => s.room === "navigator:sess-1");
    expect(plain.except).toBe("navigator:sess-1:z");
    expect(plain.event).toBe("navigatorDraftUpdate");
    expect(plain.payload.snapshot.content_hash).toBe(hash);
  });

  it("keeps small payloads as plain JSON for everyone", () => {
    const { io, sent } = buildRoomIo(members);
    transport.broadcastDraftUpdate(io, "sess-1", { draft, events, snapshot: snapshotOf("partial", bigTree(2)) });
    expect(sent.map((s) => s.event)).toEqual(["navigatorDraftUpdate", "navigatorDraftUpdate"]);
  });

  it("sends a final equal to the last partial as a marker to compressing watchers only", () => {
    const { io, sent } = buildRoomIo(members);
    const tree = bigTree(2000);
    const partialHash = transport.broadcastDraftUpdate(io, "sess-1", {
      draft,
      events,
      snapshot: snapshotOf("partial", tree),
    });
    sent.length = 0;

    const finalSnapshot = snapshotOf("persisted", tree, { meta: { depthReached: 3, inProgress: false } });
    transport.broadcastDraftUpdate(io, "sess-1", { draft, events, snapshot: finalSnapshot }, {
      previousContentHash: partialHash,
    });

    const marker = sent.find((s) => s.room === "navigator:sess-1:z");
    expect(marker.event).toBe("navigatorSnapshotFinal");
    expect(marker.payload.snapshot).toEqual({
      source: "persisted",
      id: "snap-1",
      navigator_draft_id: "draft-1",
      after_event_id: "ev-1",
      meta: { depthReached: 3, inProgress: false },
      createdAt: finalSnapshot.createdAt,
      updatedAt: finalSnapshot.updatedAt,
      content_hash: partialHash,
    });
    expect(JSON.stringify(marker.payload).length).toBeLessThan(1024);
    // Watchers without compression still get the whole final.
    const plain = sent.find((s) => s.room === "navigator:sess-1");
    expect(plain.payload.snapshot.tree).toBe(tree);
  });

  it("sends the full final when it differs from the last partial", () => {
    const { io, sent } = buildRoomIo(members);
    const partialHash = transport.broadcastDraftUpdate(io, "sess-1", {
      draft,
      events,
      snapshot: snapshotOf("partial", bigTree(2000)),
    });
    sent.length = 0;
    transport.broadcastDraftUpdate(io, "sess-1", { draft, events, snapshot: snapshotOf("persisted", bigTree(2001)) }, {
      previousContentHash: partialHash,
    });
    const z = sent.find((s) => s.room === "navigator:sess-1:z");
    expect(z.event).toBe("navigatorDraftUpdateZ");
    expect(JSON.parse(transport.inflate(z.payload)).snapshot.tree.children).toHaveLength(2001);
  });

  it("skips serialization work for a room with no plain watchers", () => {
    const { io, sent } = buildRoomIo({
      "navigator:sess-1": ["a"],
      "navigator:sess-1:z": ["a"],
    });
    transport.broadcastDraftUpdate(io, "sess-1", { draft, events, snapshot: snapshotOf("partial", bigTree(2000)) });
    expect(sent.map((s) => s.event)).toEqual(["navigatorDraftUpdateZ"]);
  });
});

describe("emitToSocket", () => {
  it("compresses a large payload only for a socket that asked for it", () => {
    const payload = { success: true, snapshot: snapshotOf("persisted", bigTree(2000)) };
    const capable = { data: { navigatorCompression: true }, emit: vi.fn() };
    const legacy = { data: {}, emit: vi.fn() };
    transport.emitToSocket(capable, "navigatorJoinResponse", payload);
    transport.emitToSocket(legacy, "navigatorJoinResponse", payload);

    const [event, buf] = capable.emit.mock.calls[0];
    expect(event).toBe("navigatorJoinResponseZ");
    expect(JSON.parse(transport.inflate(buf))).toEqual(JSON.parse(JSON.stringify(payload)));
    expect(legacy.emit).toHaveBeenCalledWith("navigatorJoinResponse", payload);
  });
});
