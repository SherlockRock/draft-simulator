const express = require("express");
const cookieParser = require("cookie-parser");
const compression = require("compression");
const sequelize = require("./config/database");
const { metrics } = require("@opentelemetry/api");
const { registerDbPoolMetrics } = require("./observability/dbPoolMetrics");
// No-op when OTel is disabled: the API returns a no-op meter.
registerDbPoolMetrics(sequelize, metrics.getMeter("sequelize"));
const jwt = require("jsonwebtoken");
const https = require("https");
const http = require("http");
const { readFile } = require("node:fs/promises");
const { existsSync } = require("node:fs");
const path = require("path");
const os = require("os");
const { Server } = require("socket.io");
const cors = require("cors");
const draftRoutes = require("./routes/drafts");
const userRoutes = require("./routes/users");
const shareRoutes = require("./routes/shares");
const authRoutes = require("./routes/auth");
const canvasRoutes = require("./routes/canvas");
const canvasLeagueRoutes = require("./routes/canvasLeague");
const activityRoutes = require("./routes/activity");
const versusRoutes = require("./routes/versus");
const navigatorRoutes = require("./routes/navigator");
const savedPoolsRoutes = require("./routes/savedPools");
const teamsRoutes = require("./routes/teams");
const esclubRoutes = require("./routes/esclub");
const { router: scoutingRouter } = require("./routes/scouting");
const User = require("./models/User");
const Draft = require("./models/Draft");
const setupAssociations = require("./models/associations");
const { ensureIndexesInBackground } = require("./utils/foreignKeyIndexes");
const socketService = require("./middleware/socketService");
const { setupVersusHandlers } = require("./socketHandlers/versusHandlers");
const { setupNavigatorHandlers } = require("./socketHandlers/navigatorHandlers");
const { setupCanvasHandlers } = require("./socketHandlers/canvasHandlers");
const { setupPresenceHandlers } = require("./socketHandlers/presenceHandlers");
const { createCanvasMutationGate } = require("./services/canvasMutations");
const { createPresenceStore } = require("./services/canvasPresence");
const presenceEjection = require("./services/presenceEjection");
const { initializeTimerService } = require("./services/versusTimerService");
const VersusSessionManager = require("./services/versusSessionManager");
const log = require("./utils/logger");
require("dotenv").config();
const otelMetrics = require("./tracing");

function wrapSocketHandler(socket, eventName, handler, flow = "canvas") {
  socket.on(eventName, async (...args) => {
    if (otelMetrics.socketEvents) {
      otelMetrics.socketEvents.add(1, { event: eventName, flow });
    }
    const start = Date.now();
    try {
      await handler(...args);
    } finally {
      if (otelMetrics.socketEventDuration) {
        otelMetrics.socketEventDuration.record(Date.now() - start, {
          event: eventName,
          flow,
        });
      }
    }
  });
}

function findCertPath() {
  const localPath = ".";
  const sharedPath = path.join(os.homedir(), ".config/local-certs");

  if (existsSync(path.join(localPath, "localhost+2.pem"))) {
    return localPath;
  }
  if (existsSync(path.join(sharedPath, "localhost+2.pem"))) {
    return sharedPath;
  }
  return null;
}

async function main() {
  (async () => {
    try {
      await sequelize.authenticate();
      setupAssociations(sequelize);
    } catch (error) {
      console.error("Unable to connect to the database:", error);
    }
  })();

  const app = express();
  app.use(
    cors({
      origin: process.env.FRONTEND_ORIGIN,
      credentials: true,
    }),
  );

  /**
   * To use OAuth2 authentication, we need access to a CLIENT_ID, CLIENT_SECRET, AND REDIRECT_URI
   * from the client_secret.json file. To get these credentials for your application, visit
   * https://console.cloud.google.com/apis/credentials.
   */
  const JWT_SECRET = process.env.JWT_SECRET;

  app.set("trust proxy", 1);

  // gzip/brotli for JSON responses >= 1 KB (canvas snapshots compress ~6-8x).
  // No route streams (no res.write/flush/SSE), and socket.io handles its own
  // requests before Express, so buffering here is safe.
  app.use(compression({ threshold: 1024 }));
  app.use(cookieParser());
  app.use(express.json());

  app.get("/", (req, res) => res.send("OK"));

  app.use("/api/auth", authRoutes);
  app.use("/api/drafts", draftRoutes);
  app.use("/api/users", userRoutes);
  app.use("/api/shares", shareRoutes);
  app.use("/api/canvas", canvasRoutes);
  app.use("/api/canvas", canvasLeagueRoutes);
  app.use("/api/activity", activityRoutes);
  app.use("/api/versus-drafts", versusRoutes);
  app.use("/api/navigator", navigatorRoutes);
  app.use("/api/saved-pools", savedPoolsRoutes);
  app.use("/api/teams", teamsRoutes);
  app.use("/api/esclub", esclubRoutes);
  app.use("/api/scouting", scoutingRouter);

  let server;
  const certPath =
    process.env.ENVIRONMENT === "development" ? findCertPath() : null;
  if (certPath) {
    const key = await readFile(path.join(certPath, "localhost+2-key.pem"));
    const cert = await readFile(path.join(certPath, "localhost+2.pem"));
    server = https.createServer({ key, cert }, app);
  } else {
    server = http.createServer(app);
  }
  const io = new Server(server, {
    connectionStateRecovery: {},
    cors: {
      origin: process.env.FRONTEND_ORIGIN,
      methods: ["GET", "POST"],
      credentials: true,
    },
    pingInterval: 25000, // Send a ping every 25 seconds
    pingTimeout: 5000, // If no pong received within 5 seconds, consider the connection dead
  });

  socketService.init(io);

  const canvasMutationGate = createCanvasMutationGate({ io });
  const presenceStore = createPresenceStore();
  presenceEjection.init({ io, store: presenceStore });

  // Initialize versus timer service
  initializeTimerService(io);
  const versusSessionManager = new VersusSessionManager();

  io.use(async (socket, next) => {
    const handshake = socket.handshake;
    const cookieHeader = handshake.headers.cookie;

    if (cookieHeader) {
      try {
        const token = cookieHeader
          .split("; ")
          .find((c) => c.startsWith("accessToken="));
        if (token) {
          const decoded = jwt.verify(
            token.replace(/^accessToken=/, ""),
            JWT_SECRET,
          );
          const loggedInUser = await User.findOne({
            where: { id: decoded.id },
          });

          if (loggedInUser) {
            socket.user = loggedInUser;
            return next();
          }
        }
      } catch (err) {
        console.error("Error authenticating Socket.IO connection:", err);
        return next(new Error("Authentication error"));
      }
    }
    log.debug("No valid token found in cookies");
    next();
  });

  io.on("connection", (socket) => {
    console.log(`New client connected: ${socket.id}`);
    if (otelMetrics.socketConnections) {
      otelMetrics.socketConnections.add(1);
    }

    // Set up versus-specific handlers
    setupVersusHandlers(io, socket, versusSessionManager, wrapSocketHandler);
    setupNavigatorHandlers(io, socket, wrapSocketHandler);

    setupCanvasHandlers(socket, canvasMutationGate, wrapSocketHandler);
    setupPresenceHandlers(socket, presenceStore, wrapSocketHandler);

    wrapSocketHandler(socket, "joinRoom", async (room) => {
      // Legacy unauthenticated join is for draft rooms only. Canvas rooms
      // (named by canvasId) are ACL-gated behind joinCanvas and carry
      // presence identities, so refuse anything that isn't a known draft.
      if (typeof room !== "string" || !(await Draft.findByPk(room))) {
        return;
      }
      socket.join(room);
      log.debug(`${socket.id} joined room: ${room}`);
      const roomSize = await socketService.getRoomSize(room);
      io.to(room).emit("userCountUpdate", roomSize);
    });

    wrapSocketHandler(socket, "leaveRoom", async (room) => {
      socket.leave(room);
      log.debug(`${socket.id} left room: ${room}`);
      const roomSize = await socketService.getRoomSize(room);
      io.to(room).emit("userCountUpdate", roomSize);
    });

    socket.on("disconnecting", () => {
      for (const room of socket.rooms) {
        if (room !== socket.id) {
          const roomSize = io.sockets.adapter.rooms.get(room).size;
          io.to(room).emit("userCountUpdate", roomSize - 1);
        }
      }
    });

    // `reason` distinguishes a client that navigated away ("transport close")
    // from one that gave up on our keepalive ("ping timeout") — without it a
    // disconnect storm is unattributable. Keep it out of the debug gate.
    socket.on("disconnect", (reason) => {
      if (otelMetrics.socketConnections) {
        otelMetrics.socketConnections.add(-1);
      }
      console.log(`Client disconnected: ${socket.id} (${reason})`);
    });
  });

  const PORT = process.env.PORT || 5000;
  server.listen(PORT, () => {
    console.log(`server running on PORT ${PORT}`);
    // Builds any index the deploy-time migration skipped (it gives up rather
    // than wait behind open transactions). Never throws; no-op once built.
    ensureIndexesInBackground(sequelize);
  });
}

main().catch(console.error);
