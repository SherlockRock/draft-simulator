// Navigator payload transport: how large engine snapshots reach the room.
//
// A navigator compute broadcasts every partial plus the final, and with a deep
// search each one is megabytes of JSON. Three rules keep that cheap:
//
// 1. Compress once per broadcast, not once per socket. Watchers that joined
//    with `compression: "deflate-raw"` sit in a second room; a payload over
//    COMPRESS_THRESHOLD_BYTES is serialized once, deflated once (level 1) and
//    emitted to that room as one binary attachment (`navigatorDraftUpdateZ`).
//    socket.io encodes a broadcast once and writes the same buffer to every
//    socket, so there is no per-socket zlib context (global perMessageDeflate
//    stays off on purpose: it costs CPU and ~256 KB of zlib memory per socket
//    on every canvas broadcast). Watchers that did not ask for compression
//    (an older bundle still open across a deploy) get the plain event as before.
// 2. Every snapshot carries `content_hash`, a hash of its tree + scenarios.
//    A final whose content equals the last partial goes to compressing
//    watchers as a small `navigatorSnapshotFinal` marker (the final's id,
//    timestamps and meta, plus the hash). A client that holds that partial
//    promotes it; any other client asks for the full snapshot
//    (`navigatorSnapshotRequest`).
// 3. Small payloads stay plain JSON: deflate only pays off on large ones.

const crypto = require("crypto");
const zlib = require("zlib");

const COMPRESS_THRESHOLD_BYTES = 32 * 1024;
const DEFLATE_OPTIONS = { level: 1 };
const COMPRESSION_FORMAT = "deflate-raw";

function getRoomName(sessionId) {
  return `navigator:${sessionId}`;
}

function getCompressedRoomName(sessionId) {
  return `navigator:${sessionId}:z`;
}

function wantsCompression(data) {
  return Boolean(data) && data.compression === COMPRESSION_FORMAT;
}

function deflate(json) {
  return zlib.deflateRawSync(json, DEFLATE_OPTIONS);
}

function inflate(buffer) {
  return zlib.inflateRawSync(buffer).toString("utf8");
}

function hashContent(contentJson) {
  return crypto.createHash("sha1").update(contentJson).digest("base64");
}

// Serializes `payload` to the exact JSON socket.io would send, with the
// snapshot's tree + scenarios stringified only once: that one string is hashed
// and spliced into the payload JSON. Returns the hash so the caller can tell a
// final apart from the last partial without a second stringify.
function serializeUpdate(payload) {
  const { snapshot, ...rest } = payload;
  if (!snapshot) {
    return { json: JSON.stringify(payload), contentHash: null, snapshot };
  }
  const { tree, scenarios, ...snapshotRest } = snapshot;
  const contentJson = JSON.stringify({ tree, scenarios });
  const contentHash = hashContent(contentJson);
  const snapshotWithHash = { ...snapshot, content_hash: contentHash };
  // `head` ends with the snapshot object's `}` then the payload's `}`; the
  // snapshot is the last key and never empty, so the splice is well-formed.
  const head = JSON.stringify({
    ...rest,
    snapshot: { ...snapshotRest, content_hash: contentHash },
  });
  const json = `${head.slice(0, -2)},${contentJson.slice(1)}}`;
  return { json, contentHash, snapshot: snapshotWithHash };
}

// Socket ids in the session room split by whether they asked for compression.
// Without an inspectable in-memory adapter (unit-test doubles) every watcher
// counts as plain, which is exactly the pre-compression behaviour.
function watcherCounts(io, sessionId) {
  const rooms = io && io.sockets && io.sockets.adapter && io.sockets.adapter.rooms;
  if (!rooms || typeof rooms.get !== "function") {
    return { compressed: 0, plain: 1 };
  }
  const all = rooms.get(getRoomName(sessionId));
  const zRoom = rooms.get(getCompressedRoomName(sessionId));
  let compressed = 0;
  let plain = 0;
  if (all) {
    for (const id of all) {
      if (zRoom && zRoom.has(id)) compressed += 1;
      else plain += 1;
    }
  }
  return { compressed, plain };
}

function plainTarget(io, sessionId, compressed) {
  const target = io.to(getRoomName(sessionId));
  return compressed > 0 ? target.except(getCompressedRoomName(sessionId)) : target;
}

// Everything of a final snapshot except the tree and scenarios the client
// already holds from the identical last partial.
function finalMarker(snapshot) {
  return {
    source: snapshot.source,
    id: snapshot.id,
    navigator_draft_id: snapshot.navigator_draft_id,
    after_event_id: snapshot.after_event_id,
    meta: snapshot.meta,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    content_hash: snapshot.content_hash,
  };
}

function emitEncoded(target, eventName, encoded, payload) {
  if (encoded.json.length >= COMPRESS_THRESHOLD_BYTES) {
    target.emit(`${eventName}Z`, deflate(encoded.json));
  } else {
    target.emit(eventName, payload);
  }
}

// Broadcasts a navigatorDraftUpdate. Payloads without a snapshot are emitted
// unchanged to everyone. With a snapshot, `previousContentHash` (the last
// partial's hash for this compute, if any) turns an identical final into the
// small marker for compressing watchers. Returns the snapshot's content hash.
function broadcastDraftUpdate(io, sessionId, payload, options = {}) {
  if (!payload.snapshot) {
    io.to(getRoomName(sessionId)).emit("navigatorDraftUpdate", payload);
    return null;
  }
  const encoded = serializeUpdate(payload);
  const wirePayload = { ...payload, snapshot: encoded.snapshot };
  const { compressed, plain } = watcherCounts(io, sessionId);

  if (compressed > 0) {
    const target = io.to(getCompressedRoomName(sessionId));
    const sameAsPartial =
      encoded.snapshot.source !== "partial" &&
      options.previousContentHash &&
      options.previousContentHash === encoded.contentHash;
    if (sameAsPartial) {
      target.emit("navigatorSnapshotFinal", { snapshot: finalMarker(encoded.snapshot) });
    } else {
      emitEncoded(target, "navigatorDraftUpdate", encoded, wirePayload);
    }
  }
  if (plain > 0) {
    plainTarget(io, sessionId, compressed).emit("navigatorDraftUpdate", wirePayload);
  }
  return encoded.contentHash;
}

// Emits a navigator payload to one socket, compressed when that socket asked
// for it and the payload is large (join response, snapshot re-request).
function emitToSocket(socket, eventName, payload) {
  if (!socket.data || socket.data.navigatorCompression !== true) {
    socket.emit(eventName, payload);
    return;
  }
  const json = JSON.stringify(payload);
  if (json.length >= COMPRESS_THRESHOLD_BYTES) {
    socket.emit(`${eventName}Z`, deflate(json));
  } else {
    socket.emit(eventName, payload);
  }
}

module.exports = {
  COMPRESS_THRESHOLD_BYTES,
  COMPRESSION_FORMAT,
  getRoomName,
  getCompressedRoomName,
  wantsCompression,
  serializeUpdate,
  broadcastDraftUpdate,
  emitToSocket,
  deflate,
  inflate,
  hashContent,
};
