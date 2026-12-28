// Options for the Socket.IO server in index.js.
//
// perMessageDeflate compresses WebSocket frames. Socket.IO turns it off by
// default, so until now every frame went out raw: a canvas snapshot is about
// 0.5 MB of JSON sent to each viewer on every edit, and a navigator compute
// streams up to a couple of MB. JSON like that deflates roughly 8x or more.
// Frames under the threshold (presence, cursors, pings, acks) are sent as is,
// so small realtime traffic pays no compression cost. (Long-polling responses
// are already compressed by engine.io's httpCompression, on by default.)
const COMPRESSION_THRESHOLD_BYTES = 1024;

function socketServerOptions({ frontendOrigin } = {}) {
  return {
    connectionStateRecovery: {},
    cors: {
      origin: frontendOrigin,
      methods: ["GET", "POST"],
      credentials: true,
    },
    pingInterval: 25000, // Send a ping every 25 seconds
    pingTimeout: 5000, // If no pong received within 5 seconds, consider the connection dead
    perMessageDeflate: { threshold: COMPRESSION_THRESHOLD_BYTES },
  };
}

module.exports = { socketServerOptions, COMPRESSION_THRESHOLD_BYTES };
