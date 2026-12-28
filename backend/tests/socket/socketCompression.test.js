import { describe, it, expect, afterEach } from "vitest";
import { createRequire } from "node:module";
import http from "node:http";

// A real Socket.IO server and client over a real WebSocket, counting the
// bytes the server actually writes to the TCP socket.
const require = createRequire(import.meta.url);
const { Server } = require("socket.io");
const { io: connect } = require("socket.io-client");
const {
  socketServerOptions,
  COMPRESSION_THRESHOLD_BYTES,
} = require("../../socketServerOptions");

// Shaped like a canvas snapshot: many similar rows of JSON.
const snapshot = {
  drafts: Array.from({ length: 400 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name: `Draft ${i}`,
    picks: ["Ahri", "Lee Sin", "Jinx", "Thresh", "Gnar", "", "", "", "", ""],
    positionX: i * 37,
    positionY: i * 11,
    last_edited_at: "2026-12-27T12:00:00.000Z",
  })),
};

let cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function bytesForEmit(options, payload) {
  const server = http.createServer();
  const tcp = new Set();
  server.on("connection", (s) => tcp.add(s));
  const io = new Server(server, options);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise((r) => io.close(() => r())));

  const client = connect(`http://127.0.0.1:${server.address().port}`, {
    transports: ["websocket"],
    reconnection: false,
  });
  cleanup.push(() => client.close());
  const serverSocket = await new Promise((r) => io.once("connection", r));
  await new Promise((r) =>
    client.connected ? r() : client.once("connect", r),
  );

  const written = () => [...tcp].reduce((n, s) => n + s.bytesWritten, 0);
  const before = written();
  const received = new Promise((r) => client.once("snapshot", r));
  serverSocket.emit("snapshot", payload);
  const got = await received;
  expect(got).toEqual(payload);
  return written() - before;
}

describe("Socket.IO WebSocket compression", () => {
  it("compresses a large frame well below its raw size", async () => {
    const raw = Buffer.byteLength(JSON.stringify(snapshot));
    const off = await bytesForEmit({}, snapshot);
    const on = await bytesForEmit(socketServerOptions(), snapshot);
    expect(off).toBeGreaterThan(raw);
    expect(on).toBeLessThan(off / 5);
    if (process.env.REPORT_SIZES) console.log({ raw, off, on });
  });

  it("leaves frames under the threshold uncompressed", async () => {
    const small = { x: 1, y: 2, user: "someone" };
    expect(JSON.stringify(small).length).toBeLessThan(
      COMPRESSION_THRESHOLD_BYTES,
    );
    // A compressed frame would be smaller than its own JSON.
    const on = await bytesForEmit(socketServerOptions(), small);
    expect(on).toBeGreaterThanOrEqual(JSON.stringify(small).length);
  });

  it("keeps the existing server options", () => {
    const options = socketServerOptions({ frontendOrigin: "https://app" });
    expect(options.cors).toEqual({
      origin: "https://app",
      methods: ["GET", "POST"],
      credentials: true,
    });
    expect(options.pingInterval).toBe(25000);
    expect(options.pingTimeout).toBe(5000);
    expect(options.connectionStateRecovery).toEqual({});
  });
});
