const log = require("../utils/logger");
const Draft = require("../models/Draft");
const VersusDraft = require("../models/VersusDraft");
const VersusParticipant = require("../models/VersusParticipant");
const {
  initializeState,
  getState,
  removeState,
  PICK_COUNT,
} = require("../services/versusStateManager");
const { enqueue } = require("../services/versusDraftQueue");
const {
  getEffectivePickOrder,
  getPicksArrayIndex,
} = require("../utils/versusPickOrder");
const { getRestrictedChampions } = require("../utils/seriesRestrictions");
const {
  getCaptainRoleLockState,
  getDraftEditLockState,
  getWinnerReportingLockState,
} = require("../utils/versusCompletionWindow");
const { getEffectiveSide } = require("@draft-sim/shared-types");
const crypto = require("crypto");
const { contentEditStamp } = require("../services/draftEdits");
const { canonicalDraftId } = require("../utils/draftId");

// "Changed since your last visit" on canvases showing this game: a signed-in
// player's edit is stamped with their id. Anonymous players and the timer do
// not stamp; an unknown editor would otherwise read as a league sync.
function versusEditStamp(socket) {
  const userId = socket.user?.id;
  return userId ? contentEditStamp(userId) : {};
}

function uuidv4() {
  return crypto.randomUUID();
}

// Sent for a draft id that is not a UUID in canonical form (see utils/draftId).
const INVALID_DRAFT_ID = "Invalid draft id";

// The chat input's maxLength.
const MAX_CHAT_LENGTH = 500;

// No pick is left to time: pausing or resuming would install a timer at the
// terminal index that nothing ever clears.
function isDraftOver(draft, state) {
  return draft.completed || state.currentPickIndex >= PICK_COUNT;
}

function isCaptainRole(role) {
  return role === "team1_captain" || role === "team2_captain";
}

function setupVersusHandlers(io, socket, versusSessionManager, wrapSocketHandler) {
  const wrap = (eventName, handler) =>
    wrapSocketHandler(socket, eventName, handler, "versus");

  // The caller's captain seat in this draft's series, from the server's own
  // session (filled by versusJoin, versusSelectRole and versusRequestSync).
  // Never from the payload: a client-sent role let any socket act for either
  // side. Returns { draft, role, team } or { error }.
  async function loadCaptain(draftId) {
    const draft = await Draft.findByPk(draftId);
    if (!draft) return { error: "Draft not found" };
    const participant = draft.versus_draft_id
      ? versusSessionManager.getParticipantBySocket(
          draft.versus_draft_id,
          socket.id,
        )
      : null;
    if (!isCaptainRole(participant?.role)) {
      return { draft, error: "Only a captain of this series can do that" };
    }
    return {
      draft,
      role: participant.role,
      team: getEffectiveSide(participant.role, draft.blueSideTeam),
    };
  }
  // Join versus session (initial handshake)
  wrap("versusJoin", async (data) => {
    try {
      const { linkToken, versusDraftId, storedRole, defaultToSpectator } = data;

      let versusDraft;

      // Find versus draft by linkToken or versusDraftId
      if (linkToken) {
        versusDraft = await VersusDraft.findOne({
          where: { shareLink: linkToken },
          include: [
            {
              model: Draft,
              as: "Drafts",
            },
          ],
          order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
        });
      } else if (versusDraftId) {
        versusDraft = await VersusDraft.findByPk(versusDraftId, {
          include: [
            {
              model: Draft,
              as: "Drafts",
            },
          ],
          order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
        });
      }

      if (!versusDraft) {
        socket.emit("versusJoinResponse", {
          success: false,
          error: "Versus draft not found",
        });
        return;
      }

      if (versusDraft.origin === "manual") {
        socket.emit("versusJoinResponse", {
          success: false,
          error: "This series does not support live sessions",
        });
        return;
      }

      // Join the versus draft room
      socket.join(`versus:${versusDraft.id}`);
      log.debug(`Socket ${socket.id} joined versus:${versusDraft.id}`);

      // Get current participants from session manager (who's connected now)
      const availableRoles = versusSessionManager.getAvailableRoles(versusDraft.id);
      const captainRoleLock = getCaptainRoleLockState(versusDraft);
      if (captainRoleLock.isLocked) {
        availableRoles.team1_captain = false;
        availableRoles.team2_captain = false;
      }

      // Attempt to auto-join with stored role if provided
      let myParticipant = null;
      let autoJoinedRole = null;

      if (storedRole && storedRole.reclaimToken) {
        // Query DB for the reclaim token
        const dbParticipant = await VersusParticipant.findOne({
          where: {
            versus_draft_id: versusDraft.id,
            reclaimToken: storedRole.reclaimToken,
          },
        });

        if (dbParticipant) {
          const captainClaimBlocked =
            isCaptainRole(dbParticipant.role) && captainRoleLock.isLocked;

          // A reconnect can beat the server noticing the old socket is gone;
          // the current reclaim token proves this client owns the seat.
          if (!captainClaimBlocked) {
            versusSessionManager.releaseStaleHolder(
              versusDraft.id,
              dbParticipant.role,
              dbParticipant.id,
              socket.id,
              storedRole.reclaimToken,
            );
          }

          // Verify role matches and role is available (no one connected with it)
          const roleAvailable = versusSessionManager.isRoleAvailable(
            versusDraft.id,
            dbParticipant.role,
          );

          if (captainClaimBlocked) {
            log.debug(
              `Reclaim blocked for ${dbParticipant.role} in concluded versus:${versusDraft.id} after completion window`,
            );
          } else if (roleAvailable) {
            // Successfully reclaimed role - add to memory session
            const visitorId = socket.user?.id || socket.id;
            myParticipant = versusSessionManager.addParticipant(
              versusDraft.id,
              socket,
              visitorId,
              dbParticipant.role,
              dbParticipant.id,
            );
            autoJoinedRole = dbParticipant.role;

            // Update the DB record with new reclaim token and lastSeenAt
            await dbParticipant.update({
              reclaimToken: myParticipant.reclaimToken,
              lastSeenAt: new Date(),
            });

            log.debug(`User reclaimed role: ${dbParticipant.role}`);

            // Broadcast participant update to all users in the session
            const updatedParticipants = versusSessionManager.getParticipants(
              versusDraft.id,
            );
            io.to(`versus:${versusDraft.id}`).emit("versusParticipantsUpdate", {
              versusDraftId: versusDraft.id,
              participants: updatedParticipants,
            });
          } else {
            log.debug(
              `Role ${dbParticipant.role} no longer available, reclaim failed`,
            );
          }
        }
      }

      // If no stored role but defaultToSpectator is requested, auto-join as spectator
      if (!myParticipant && defaultToSpectator) {
        const visitorId = socket.user?.id || socket.id;

        // Add as spectator to memory session
        myParticipant = versusSessionManager.addParticipant(
          versusDraft.id,
          socket,
          visitorId,
          "spectator",
        );
        autoJoinedRole = "spectator";

        // Save spectator to DB
        await VersusParticipant.upsert({
          id: myParticipant.participantId,
          versus_draft_id: versusDraft.id,
          user_id: socket.user?.id || null,
          role: "spectator",
          reclaimToken: myParticipant.reclaimToken,
          lastSeenAt: new Date(),
        });

        // Broadcast participant update
        const updatedParticipants = versusSessionManager.getParticipants(
          versusDraft.id,
        );
        io.to(`versus:${versusDraft.id}`).emit("versusParticipantsUpdate", {
          versusDraftId: versusDraft.id,
          participants: updatedParticipants,
        });
      }

      const response = {
        success: true,
        versusDraft: versusDraft.toJSON(),
        participants: versusSessionManager.getParticipants(versusDraft.id),
        myParticipant: myParticipant
          ? {
              id: myParticipant.participantId,
              versus_draft_id: versusDraft.id,
              visitorId: myParticipant.visitorId,
              role: myParticipant.role,
              socketId: myParticipant.socketId,
              isConnected: true,
              lastSeenAt: new Date(myParticipant.lastSeenAt).toISOString(),
              reclaimToken: myParticipant.reclaimToken,
            }
          : null,
        availableRoles,
        autoJoinedRole,
      };

      // Send join response
      socket.emit("versusJoinResponse", response);
    } catch (error) {
      console.error("Error in versusJoin:", error);
      socket.emit("versusJoinResponse", {
        success: false,
        error: "Failed to join versus session",
      });
    }
  });

  // Select role in versus session
  wrap("versusSelectRole", async (data) => {
    try {
      const { versusDraftId, role } = data;

      if (!["team1_captain", "team2_captain", "spectator"].includes(role)) {
        socket.emit("versusRoleSelectResponse", {
          success: false,
          error: "Invalid role",
        });
        return;
      }

      if (isCaptainRole(role)) {
        const versusDraft = await VersusDraft.findByPk(versusDraftId, {
          include: [{ model: Draft, as: "Drafts" }],
          order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
        });

        if (!versusDraft) {
          socket.emit("versusRoleSelectResponse", {
            success: false,
            error: "Versus draft not found",
          });
          return;
        }

        if (getCaptainRoleLockState(versusDraft).isLocked) {
          socket.emit("versusError", {
            error: "Captain role selection window has expired",
          });
          socket.emit("versusRoleSelectResponse", {
            success: false,
            error: "Captain role selection window has expired",
          });
          return;
        }
      }

      // Check if role is available (no one currently connected with this role)
      if (!versusSessionManager.isRoleAvailable(versusDraftId, role)) {
        socket.emit("versusRoleSelectResponse", {
          success: false,
          error: "Role is already taken",
        });
        return;
      }

      const visitorId = socket.user?.id || socket.id;

      // A socket that already holds a role gives it up first, as
      // versusReleaseRole does (a spectator auto-joined by versusJoin picks a
      // captain seat without releasing). Same synchronous step as the
      // availability check and the add, so no other select runs in between.
      const previous = versusSessionManager.removeParticipant(
        versusDraftId,
        socket.id,
      );

      // Add participant to memory session
      const participant = versusSessionManager.addParticipant(
        versusDraftId,
        socket,
        visitorId,
        role,
      );

      log.debug(`Visitor ${visitorId} selected role: ${role}`);

      // Spend the old seat's reclaim token so it cannot take that seat back.
      if (previous?.participantId) {
        await VersusParticipant.update(
          { reclaimToken: null },
          { where: { id: previous.participantId } },
        );
      }

      // For captain roles, clear old reclaim tokens before saving new one
      // This invalidates any previous claim to this role
      if (role === "team1_captain" || role === "team2_captain") {
        await VersusParticipant.update(
          { reclaimToken: null },
          { where: { versus_draft_id: versusDraftId, role: role } },
        );
      }

      // Save participant to DB with reclaim token (works for both auth and anonymous users)
      await VersusParticipant.upsert({
        id: participant.participantId,
        versus_draft_id: versusDraftId,
        user_id: socket.user?.id || null, // null for anonymous users
        role: participant.role,
        reclaimToken: participant.reclaimToken,
        lastSeenAt: new Date(),
      });

      // Broadcast participant update to all users in the session
      const updatedParticipants =
        versusSessionManager.getParticipants(versusDraftId);
      io.to(`versus:${versusDraftId}`).emit("versusParticipantsUpdate", {
        versusDraftId: versusDraftId,
        participants: updatedParticipants,
      });

      // Send response to the user who selected the role
      socket.emit("versusRoleSelectResponse", {
        success: true,
        participant: {
          id: participant.participantId,
          versus_draft_id: versusDraftId,
          visitorId: participant.visitorId,
          role: participant.role,
          socketId: participant.socketId,
          isConnected: true,
          lastSeenAt: new Date(participant.lastSeenAt).toISOString(),
        },
        reclaimToken: participant.reclaimToken,
      });
    } catch (error) {
      console.error("Error in versusSelectRole:", error);
      socket.emit("versusRoleSelectResponse", {
        success: false,
        error: "Failed to select role",
      });
    }
  });

  // Leave versus session
  wrap("versusLeave", async (data) => {
    try {
      const { versusDraftId } = data;

      const participant = versusSessionManager.removeParticipant(
        versusDraftId,
        socket.id,
      );

      if (participant) {
        // Broadcast participant update
        const updatedParticipants =
          versusSessionManager.getParticipants(versusDraftId);
        io.to(`versus:${versusDraftId}`).emit("versusParticipantsUpdate", {
          versusDraftId: versusDraftId,
          participants: updatedParticipants,
        });

        log.debug(
          `Visitor ${participant.visitorId} left versus:${versusDraftId}`,
        );
      }

      // Leave the room
      socket.leave(`versus:${versusDraftId}`);
    } catch (error) {
      console.error("Error in versusLeave:", error);
    }
  });

  // Release role (switch role flow) - removes role but stays in session
  wrap("versusReleaseRole", async (data) => {
    try {
      const { versusDraftId } = data;

      const participant = versusSessionManager.removeParticipant(
        versusDraftId,
        socket.id,
      );

      if (participant) {
        // Clear the reclaim token in DB so role can be taken by someone else
        if (participant.participantId) {
          await VersusParticipant.update(
            { reclaimToken: null },
            { where: { id: participant.participantId } },
          );
        }

        // Broadcast participant update
        const updatedParticipants =
          versusSessionManager.getParticipants(versusDraftId);
        io.to(`versus:${versusDraftId}`).emit("versusParticipantsUpdate", {
          versusDraftId: versusDraftId,
          participants: updatedParticipants,
        });

        log.debug(
          `Visitor ${participant.visitorId} released role ${participant.role} in versus:${versusDraftId}`,
        );
      }

      // Send confirmation to the client
      socket.emit("versusRoleReleased", {
        success: true,
        versusDraftId,
      });
    } catch (error) {
      console.error("Error in versusReleaseRole:", error);
      socket.emit("versusRoleReleased", {
        success: false,
        error: "Failed to release role",
      });
    }
  });

  // Handle disconnect - clean up all versus sessions this socket is in
  socket.on("disconnect", async () => {
    try {
      // Find all sessions this socket is part of
      const sessions = versusSessionManager.sessions;
      for (const [versusDraftId, session] of sessions.entries()) {
        const participant = session.participants.get(socket.id);
        if (participant) {
          versusSessionManager.removeParticipant(versusDraftId, socket.id);
          // Broadcast participant update
          const updatedParticipants =
            versusSessionManager.getParticipants(versusDraftId);
          io.to(`versus:${versusDraftId}`).emit("versusParticipantsUpdate", {
            versusDraftId: versusDraftId,
            participants: updatedParticipants,
          });

          log.debug(
            `Visitor ${participant.visitorId} disconnected from versus:${versusDraftId}`,
          );
        }
      }
    } catch (error) {
      console.error("Error handling disconnect in versus:", error);
    }
  });

  // Request sync after reconnection
  wrap("versusRequestSync", async (data) => {
    try {
      const { versusDraftId, storedRole } = data;

      const versusDraft = await VersusDraft.findByPk(versusDraftId, {
        include: [{ model: Draft, as: "Drafts" }],
        order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
      });

      if (!versusDraft) {
        return socket.emit("versusError", { error: "Versus draft not found" });
      }

      // Rejoin the versus room (lost on disconnect)
      socket.join(`versus:${versusDraftId}`);

      let myParticipant = null;

      // Attempt to re-register participant with stored role
      if (storedRole && storedRole.reclaimToken) {
        const dbParticipant = await VersusParticipant.findOne({
          where: {
            versus_draft_id: versusDraftId,
            reclaimToken: storedRole.reclaimToken,
          },
        });

        const captainRoleLock = getCaptainRoleLockState(versusDraft);

        if (dbParticipant) {
          const captainClaimBlocked =
            isCaptainRole(dbParticipant.role) && captainRoleLock.isLocked;

          if (!captainClaimBlocked) {
            versusSessionManager.releaseStaleHolder(
              versusDraftId,
              dbParticipant.role,
              dbParticipant.id,
              socket.id,
              storedRole.reclaimToken,
            );
          }

          const roleAvailable = versusSessionManager.isRoleAvailable(
            versusDraftId,
            dbParticipant.role,
          );

          if (captainClaimBlocked) {
            log.debug(
              `Reconnect reclaim blocked for ${dbParticipant.role} in concluded versus:${versusDraftId} after completion window`,
            );
          } else if (roleAvailable) {
            const visitorId = socket.user?.id || socket.id;
            myParticipant = versusSessionManager.addParticipant(
              versusDraftId,
              socket,
              visitorId,
              dbParticipant.role,
              dbParticipant.id,
            );

            // Update DB record with new reclaim token
            await dbParticipant.update({
              reclaimToken: myParticipant.reclaimToken,
              lastSeenAt: new Date(),
            });

            log.debug(
              `User reclaimed role on reconnect: ${dbParticipant.role}`,
            );
          }
        }
      }

      const participants = versusSessionManager.getParticipants(versusDraftId);

      // If we didn't re-register, check if already registered (shouldn't happen but be safe)
      if (!myParticipant) {
        const existing = versusSessionManager.getParticipantBySocket(
          versusDraftId,
          socket.id,
        );
        if (existing) {
          myParticipant = existing;
        }
      }

      socket.emit("versusSyncResponse", {
        versusDraft: versusDraft.toJSON(),
        participants,
        myParticipant: myParticipant
          ? {
              id: myParticipant.participantId,
              versus_draft_id: versusDraftId,
              visitorId: myParticipant.visitorId,
              role: myParticipant.role,
              socketId: myParticipant.socketId,
              isConnected: true,
              lastSeenAt: new Date(myParticipant.lastSeenAt).toISOString(),
              reclaimToken: myParticipant.reclaimToken,
            }
          : null,
      });

      // Broadcast updated participants to everyone
      io.to(`versus:${versusDraftId}`).emit("versusParticipantsUpdate", {
        versusDraftId: versusDraftId,
        participants,
      });
    } catch (error) {
      console.error("Error in versusRequestSync:", error);
      socket.emit("versusError", { error: "Failed to sync versus session" });
    }
  });

  // The draft whose room this socket joined last (canonical id), so leaving
  // needs no id from the client.
  let joinedDraftId = null;

  // Join versus draft room (for draft view)
  wrap("joinVersusDraft", async (data) => {
    try {
      const { versusDraftId, role } = data;
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });

      // Leave any previous draft rooms before joining the new one
      // (prevents receiving stale events from old draft rooms when navigating between games)
      for (const room of socket.rooms) {
        if (room.startsWith("draft:") && room !== `draft:${draftId}`) {
          socket.leave(room);
        }
      }

      // Join rooms. Before the queued task below: a free queued ahead of it
      // re-checks the room and keeps the state of a draft someone just joined.
      socket.join(`versus:${versusDraftId}`);
      socket.join(`draft:${draftId}`);
      joinedDraftId = draftId;

      log.debug(
        `${socket.id} joined versus:${versusDraftId} and draft:${draftId} as ${role}`,
      );

      // Update participant's last seen
      versusSessionManager.updateLastSeen(versusDraftId, socket.id);

      // Rebuild (after a restart or a free) or read the state, on the draft's
      // queue: the sync then reflects every change queued before it.
      await enqueue(draftId, async () => {
        // Left the draft (another game, the series overview) while this task
        // waited: its sync would overwrite whatever the client shows now.
        if (!socket.rooms.has(`draft:${draftId}`)) return;
        const draft = await Draft.findByPk(draftId);
        if (!draft) return;
        // And again after the lookup: the socket may have moved on during it.
        if (!socket.rooms.has(`draft:${draftId}`)) return;
        const state = initializeState(draftId, draft);

        // Send current state to joining client
        socket.emit("draftStateSync", {
          draftId,
          picks: draft.picks,
          currentPickIndex: state.currentPickIndex,
          timerStartedAt: state.timerStartedAt,
          isPaused: state.isPaused,
          pauseRequestedBy: state.pauseRequestedBy,
          resumeRequestedBy: state.resumeRequestedBy,
          isCountingDown: state.isCountingDown,
          countdownStartedAt: state.countdownStartedAt,
          readyStatus: state.readyStatus,
          completed: draft.completed,
          completedAt: draft.completedAt,
          winner: draft.winner,
          firstPick: draft.firstPick,
          blueSideTeam: draft.blueSideTeam,
        });
      });
    } catch (error) {
      console.error("Error joining versus draft:", error);
      socket.emit("error", { message: "Failed to join versus draft" });
    }
  });

  // Leave the draft view (back to the series overview, or another page).
  // Leaves only the draft room: the series overview still listens on
  // versus:<id>. An empty draft room lets the idle sweep free the draft.
  wrap("leaveVersusDraft", async () => {
    if (joinedDraftId === null) return;
    socket.leave(`draft:${joinedDraftId}`);
    log.debug(`${socket.id} left draft:${joinedDraftId}`);
    joinedDraftId = null;
  });

  // Set game settings (first pick, side assignment)
  wrap("versusSetGameSettings", async (data) => {
    try {
      const { versusDraftId, firstPick, blueSideTeam } = data;
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });

      // On the draft's queue: Ready, selections and locks queued before this
      // run first, and those queued after see the stored settings.
      await enqueue(draftId, async () => {
        const participant = versusSessionManager.getParticipantBySocket(
          versusDraftId,
          socket.id,
        );
        const isCaptain = isCaptainRole(participant?.role);

        // Load versus draft for owner check
        const versusDraft = await VersusDraft.findByPk(versusDraftId);
        if (!versusDraft) {
          return socket.emit("error", { message: "Versus draft not found" });
        }

        const isOwner = socket.user?.id === versusDraft.owner_id;

        if (!isCaptain && !isOwner) {
          return socket.emit("error", {
            message: "Only captains and owner can change game settings",
          });
        }

        const draft = await Draft.findByPk(draftId);
        // A captain or owner of one series must not edit another series' games.
        if (!draft || draft.versus_draft_id !== versusDraftId) {
          return socket.emit("error", { message: "Draft not found" });
        }

        // Don't allow changes once the draft has started and is unfinished:
        // the order decides which slot each pick sits in. A draft rebuilt
        // after a restart has no timer yet but keeps its locked picks.
        const state = getState(draftId);
        if (
          !draft.completed &&
          ((state?.currentPickIndex ?? 0) > 0 ||
            (state?.timerStartedAt ?? null) !== null ||
            draft.lockedPickCount > 0)
        ) {
          // The client applied the change optimistically: give it the
          // stored settings back, for the draft view and the series overview.
          socket.emit("gameSettingsUpdate", {
            draftId,
            firstPick: draft.firstPick,
            blueSideTeam: draft.blueSideTeam,
          });
          const storedSeries = await VersusDraft.findByPk(versusDraftId, {
            include: [{ model: Draft, as: "Drafts" }],
            order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
          });
          if (storedSeries) {
            socket.emit("versusSeriesUpdate", {
              versusDraft: storedSeries.toJSON(),
            });
          }
          return socket.emit("error", {
            message: "Cannot change settings after draft has started",
          });
        }

        const before = {
          firstPick: draft.firstPick || "blue",
          blueSideTeam: draft.blueSideTeam,
        };
        if (firstPick !== undefined && ["blue", "red"].includes(firstPick)) {
          draft.firstPick = firstPick;
        }
        if (blueSideTeam !== undefined && [1, 2].includes(blueSideTeam)) {
          draft.blueSideTeam = blueSideTeam;
        }

        // A selection made before the start (or kept across a restart) sits
        // in the slot the old order gave pick 0. Nothing is locked here, so
        // it is the pending one. Under a new first pick that slot is the
        // other side's later pick, and after a side swap the captain who
        // chose it plays the other side: either way it would block the side
        // now on the clock. Clear it with the change. Resending the stored
        // settings (sides alternating again on entry) changes nothing.
        const changed =
          (draft.firstPick || "blue") !== before.firstPick ||
          draft.blueSideTeam !== before.blueSideTeam;
        let clearedSelection = false;
        if (changed && !draft.completed && Array.isArray(draft.picks)) {
          const slot = getPicksArrayIndex(0, before.firstPick);
          if (draft.picks[slot]) {
            const picks = [...draft.picks];
            picks[slot] = "";
            draft.picks = picks;
            clearedSelection = true;
          }
        }

        Object.assign(draft, versusEditStamp(socket));
        // Live state and clients see the change only once it is stored.
        await draft.save();
        if (state) state.firstPick = draft.firstPick;

        if (clearedSelection) {
          io.to(`draft:${draftId}`).emit("draftUpdate", {
            draftId,
            picks: draft.picks,
            currentPickIndex: state?.currentPickIndex ?? 0,
            timerStartedAt: state?.timerStartedAt ?? null,
            isPaused: state?.isPaused ?? false,
            completed: draft.completed,
            completedAt: draft.completedAt,
          });
        }

        // Broadcast to draft room
        io.to(`draft:${draftId}`).emit("gameSettingsUpdate", {
          draftId,
          firstPick: draft.firstPick,
          blueSideTeam: draft.blueSideTeam,
        });

        // Also broadcast to versus room so series overview updates
        const updatedVersusDraft = await VersusDraft.findByPk(versusDraftId, {
          include: [{ model: Draft, as: "Drafts" }],
          order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
        });
        if (updatedVersusDraft) {
          io.to(`versus:${versusDraftId}`).emit("versusSeriesUpdate", {
            versusDraft: updatedVersusDraft.toJSON(),
          });
        }
      });
    } catch (error) {
      console.error("Error setting game settings:", error);
      socket.emit("error", { message: "Failed to update game settings" });
    }
  });

  // Captain ready
  wrap("captainReady", async (data) => {
    try {
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });
      await enqueue(draftId, async () => {
        const state = getState(draftId);
        if (!state) {
          return socket.emit("error", { message: "Draft state not found" });
        }
        const { draft, team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });
        // Already running: a repeat ready must not restart the draft. Nor
        // may readying a completed one.
        if (state.timerStartedAt !== null) return;
        if (state.currentPickIndex >= PICK_COUNT) return;
        state.readyStatus[team] = true;
        // Broadcast ready update
        io.to(`draft:${draftId}`).emit("readyUpdate", {
          draftId,
          blueReady: state.readyStatus.blue,
          redReady: state.readyStatus.red,
        });

        // If both ready, start draft with the stored order. currentPickIndex
        // stays where the locked picks left it: 0 for a new draft, the next
        // pick for one rebuilt after a restart or a freed pause.
        if (state.readyStatus.blue && state.readyStatus.red) {
          state.firstPick = draft.firstPick || "blue";
          state.timerStartedAt = Date.now();

          io.to(`draft:${draftId}`).emit("draftStarted", {
            draftId,
            timerStartedAt: state.timerStartedAt,
            currentPickIndex: state.currentPickIndex,
            firstPick: state.firstPick,
          });
        }
      });
    } catch (error) {
      console.error("Error handling captain ready:", error);
      socket.emit("error", { message: "Failed to process ready status" });
    }
  });

  // Captain unready
  wrap("captainUnready", async (data) => {
    try {
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });
      await enqueue(draftId, async () => {
        const state = getState(draftId);
        if (!state) {
          return socket.emit("error", { message: "Draft state not found" });
        }
        const { team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });
        if (state.timerStartedAt !== null) {
          return socket.emit("error", {
            message: "Cannot unready after draft has started",
          });
        }
        state.readyStatus[team] = false;
        io.to(`draft:${draftId}`).emit("readyUpdate", {
          draftId,
          blueReady: state.readyStatus.blue,
          redReady: state.readyStatus.red,
        });
      });
    } catch (error) {
      console.error("Error handling captain unready:", error);
      socket.emit("error", { message: "Failed to process unready status" });
    }
  });

  // Lock in pick (manual)
  wrap("lockInPick", async (data) => {
    try {
      const { pickIndex } = data;
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });
      // The pick this click was for: a second click, or the timer, may lock
      // it first, and the next pick may be ours too. Older clients send none:
      // take the current pick on arrival.
      const expectedIndex = Number.isInteger(pickIndex)
        ? pickIndex
        : getState(draftId)?.currentPickIndex;
      await enqueue(draftId, async () => {
        const { team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });
        const state = getState(draftId);
        if (!state || state.timerStartedAt === null) {
          return socket.emit("error", { message: "The draft has not started" });
        }
        if (state.isPaused || state.isCountingDown) {
          return socket.emit("error", { message: "Draft is paused" });
        }
        if (onTheClock(state) !== team) {
          return socket.emit("error", { message: "Not your turn" });
        }
        if (state.currentPickIndex !== expectedIndex) return; // already locked
        await lockCurrentPick(io, draftId, state);
      });
    } catch (error) {
      console.error("Error locking in pick:", error);
      socket.emit("error", { message: "Failed to lock in pick" });
    }
  });

  // Versus pick (saves pending pick without advancing)
  wrap("versusPick", async (data, callback) => {
    try {
      const { champion } = data;
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) {
        return callback?.({ success: false, message: INVALID_DRAFT_ID });
      }

      // The pick this selection is for: the one the client saw, as
      // lockInPick does. A selection made just before a lock reached the
      // client must not land in the next pick, which may be the same side's
      // (double picks). Older clients send none: take the current pick on
      // arrival.
      const pickIndex = Number.isInteger(data.pickIndex)
        ? data.pickIndex
        : getState(draftId)?.currentPickIndex;

      // Validate and write in one task: side, turn and slot come from the
      // state and settings as they are when it runs, after every earlier
      // lock, settings change and Ready of this draft.
      const result = await enqueue(draftId, async () => {
        const state = getState(draftId);
        if (!state) return { success: false, message: "Draft state not found" };
        if (state.currentPickIndex !== pickIndex) {
          return { success: false, message: "Pick already locked" };
        }
        const { draft, team, error } = await loadCaptain(draftId);
        if (error) return { success: false, message: error };

        const firstPick = state.firstPick || "blue";
        const effectiveOrder = getEffectivePickOrder(firstPick);
        if (state.currentPickIndex >= effectiveOrder.length) {
          return { success: false, message: "Draft is complete" };
        }
        if (state.isPaused) {
          return { success: false, message: "Draft is paused" };
        }
        if (effectiveOrder[state.currentPickIndex].team !== team) {
          return { success: false, message: "Not your turn" };
        }

        // Check if champion is already picked (excluding current pending slot)
        const picksIndex = getPicksArrayIndex(state.currentPickIndex, firstPick);
        if (draft.picks.some((p, idx) => idx !== picksIndex && p === champion)) {
          return { success: false, message: "Champion already picked/banned" };
        }

        // Check series restrictions (Fearless/Ironman modes) and disabled champions
        if (draft.versus_draft_id) {
          const versusDraft = await VersusDraft.findByPk(draft.versus_draft_id, {
            include: [{ model: Draft, as: "Drafts" }],
          });

          if (versusDraft) {
            const disabledChampions = versusDraft.disabledChampions || [];
            if (disabledChampions.includes(champion)) {
              return {
                success: false,
                message: "Champion is disabled for this series",
              };
            }

            const restrictedChampions = getRestrictedChampions(
              versusDraft.type,
              versusDraft.Drafts,
              draft.seriesIndex,
            );

            if (restrictedChampions.includes(champion)) {
              return {
                success: false,
                message: "Champion restricted from previous games in this series",
              };
            }
          }
        }

        // Save the pending pick (do NOT advance currentPickIndex)
        const updatedPicks = [...draft.picks];
        updatedPicks[picksIndex] = champion;
        draft.picks = updatedPicks;
        Object.assign(draft, versusEditStamp(socket));
        await draft.save();

        // Broadcast update (currentPickIndex stays the same)
        io.to(`draft:${draftId}`).emit("draftUpdate", {
          draftId,
          picks: updatedPicks,
          currentPickIndex: state.currentPickIndex,
          timerStartedAt: state.timerStartedAt,
          isPaused: state.isPaused,
          completed: draft.completed,
          completedAt: draft.completedAt,
        });
        return { success: true };
      });

      callback?.(result);
    } catch (error) {
      console.error("Error processing versus pick:", error);
      callback?.({ success: false, message: "Failed to process pick" });
    }
  });

  // Request pause
  wrap("requestPause", async (data) => {
    try {
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });
      await enqueue(draftId, async () => {
        const { draft, team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });

        const versusDraft = await VersusDraft.findByPk(draft.versus_draft_id);
        const state = getState(draftId);

        if (!state) {
          return socket.emit("error", { message: "Draft state not found" });
        }
        if (isDraftOver(draft, state)) {
          return socket.emit("error", { message: "The draft is complete" });
        }

        if (!versusDraft.competitive) {
          // Scrim mode: immediate pause/resume. Any lock queued earlier has
          // run, so a pause is timed against the pick that owns the timer.
          if (!state.isPaused) pauseTimer(state);
          else resumeTimer(state);
          broadcastTimerState(io, draftId, draft, state);
        } else if (!state.isPaused) {
          // Competitive mode: request approval for both pause and resume
          state.pauseRequestedBy = team;
          io.to(`draft:${draftId}`).emit("pauseRequested", { draftId, team });
        } else {
          state.resumeRequestedBy = team;
          io.to(`draft:${draftId}`).emit("resumeRequested", { draftId, team });
        }
      });
    } catch (error) {
      console.error("Error requesting pause:", error);
      socket.emit("error", { message: "Failed to request pause" });
    }
  });

  // Approve pause
  wrap("approvePause", async (data) => {
    try {
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });
      await enqueue(draftId, async () => {
        const { draft, team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });

        const state = getState(draftId);
        if (!state) {
          return socket.emit("error", { message: "Draft state not found" });
        }
        if (isDraftOver(draft, state)) {
          return socket.emit("error", { message: "The draft is complete" });
        }

        // Only a pending request from the other side can be approved: with
        // none pending, null !== team let either captain pause on their own.
        if (!state.pauseRequestedBy || state.isPaused) {
          return socket.emit("error", { message: "No pause request is pending" });
        }
        if (state.pauseRequestedBy === team) {
          return socket.emit("error", {
            message: "Cannot approve your own pause request",
          });
        }

        pauseTimer(state);
        state.pauseRequestedBy = null;
        broadcastTimerState(io, draftId, draft, state);
      });
    } catch (error) {
      console.error("Error approving pause:", error);
      socket.emit("error", { message: "Failed to approve pause" });
    }
  });

  // Approve resume
  wrap("approveResume", async (data) => {
    try {
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });
      await enqueue(draftId, async () => {
        const { draft, team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });

        const state = getState(draftId);
        if (!state) {
          return socket.emit("error", { message: "Draft state not found" });
        }
        if (isDraftOver(draft, state)) {
          return socket.emit("error", { message: "The draft is complete" });
        }

        // Only a pending request from the other side, while paused. Without
        // this check a captain could rerun the countdown at will and, with
        // no paused time stored, restart their own pick timer each time.
        if (!state.resumeRequestedBy || !state.isPaused || state.isCountingDown) {
          return socket.emit("error", { message: "No resume request is pending" });
        }
        if (state.resumeRequestedBy === team) {
          return socket.emit("error", {
            message: "Cannot approve your own resume request",
          });
        }

        state.resumeRequestedBy = null;
        state.isCountingDown = true;
        state.countdownStartedAt = Date.now();

        io.to(`draft:${draftId}`).emit("resumeCountdownStarted", {
          draftId,
          countdownStartedAt: state.countdownStartedAt,
        });
        scheduleResume(io, draftId, state);
      });
    } catch (error) {
      console.error("Error approving resume:", error);
      socket.emit("error", { message: "Failed to approve resume" });
    }
  });

  // Reject resume
  wrap("rejectResume", async (data) => {
    try {
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });
      await enqueue(draftId, async () => {
        const { team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });

        const state = getState(draftId);
        if (!state) {
          return socket.emit("error", { message: "Draft state not found" });
        }

        if (!state.resumeRequestedBy) {
          return socket.emit("error", { message: "No resume request is pending" });
        }
        if (state.resumeRequestedBy === team) {
          return socket.emit("error", {
            message: "Cannot reject your own resume request",
          });
        }

        state.resumeRequestedBy = null;
        io.to(`draft:${draftId}`).emit("resumeRejected", { draftId });
      });
    } catch (error) {
      console.error("Error rejecting resume:", error);
      socket.emit("error", { message: "Failed to reject resume" });
    }
  });

  // Request pick change
  wrap("requestPickChange", async (data) => {
    try {
      const { pickIndex, newChampion } = data;
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });
      await enqueue(draftId, async () => {
        const { draft, team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });

        // Ordered: the newer-game lock reads games by position.
        const versusDraft = await VersusDraft.findByPk(draft.versus_draft_id, {
          include: [{ model: Draft, as: "Drafts" }],
          order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
        });

        // If draft is completed, enforce the pick change time window
        if (draft.completed && draft.completedAt) {
          const draftEditLock = getDraftEditLockState(draft, versusDraft);
          if (draftEditLock.isLocked) {
            return socket.emit("error", {
              message: draftEditLock.blockedByNewerDraft
                ? "Pick changes are locked because a newer game has started"
                : "Pick change window has expired",
            });
          }
        }

        const state = getState(draftId);
        if (!state) {
          return socket.emit("error", { message: "Draft state not found" });
        }

        // Validate pickIndex belongs to the requesting team
        const blueIndices = [0, 1, 2, 3, 4, 10, 11, 12, 13, 14];
        const redIndices = [5, 6, 7, 8, 9, 15, 16, 17, 18, 19];
        const teamIndices = team === "blue" ? blueIndices : redIndices;
        if (!teamIndices.includes(pickIndex)) {
          return socket.emit("error", {
            message: "Cannot change the other team's picks",
          });
        }

        const oldChampion = draft.picks[pickIndex];

        // Check if newChampion is already in the draft (excluding the slot being changed)
        if (draft.picks.some((p, idx) => idx !== pickIndex && p === newChampion)) {
          return socket.emit("error", {
            message: "Champion is already picked or banned in this draft",
          });
        }

        // Check disabled champions
        const disabledChampions = versusDraft.disabledChampions || [];
        if (disabledChampions.includes(newChampion)) {
          return socket.emit("error", {
            message: "Champion is disabled for this series",
          });
        }

        // Check series-restricted champions (fearless/ironman)
        const restrictedChampions = getRestrictedChampions(
          versusDraft.type,
          versusDraft.Drafts,
          draft.seriesIndex,
        );
        if (restrictedChampions.includes(newChampion)) {
          return socket.emit("error", {
            message: "Champion restricted from previous games in this series",
          });
        }

        if (!versusDraft.competitive) {
          // Scrim mode: immediate change, on the row read in this task.
          writePickChange(draft, { pickIndex, newChampion });
          await saveAndBroadcastPicks(socket, draftId, draft);
        } else {
          // Competitive mode: request approval
          const requestId = uuidv4();

          state.pickChangeRequests.push({
            requestId,
            team,
            pickIndex,
            oldChampion,
            newChampion,
            status: "pending",
          });

          io.to(`draft:${draftId}`).emit("pickChangeRequested", {
            requestId,
            draftId,
            team,
            pickIndex,
            oldChampion,
            newChampion,
          });
        }
      });
    } catch (error) {
      console.error("Error requesting pick change:", error);
      socket.emit("error", { message: "Failed to request pick change" });
    }
  });

  // Respond to pick change request
  wrap("respondPickChange", async (data) => {
    try {
      const { requestId, approved } = data;
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) return socket.emit("error", { message: INVALID_DRAFT_ID });
      await enqueue(draftId, async () => {
        const { draft, team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });

        // Drafts are needed for the newer-game lock in getDraftEditLockState.
        // Ordered: the newer-game lock reads games by position.
        const versusDraft = await VersusDraft.findByPk(draft.versus_draft_id, {
          include: [{ model: Draft, as: "Drafts" }],
          order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
        });

        const state = getState(draftId);
        if (!state) {
          return socket.emit("error", { message: "Draft state not found" });
        }

        // Sweep expired pending requests if draft is completed and window has passed
        if (draft.completed && draft.completedAt) {
          const draftEditLock = getDraftEditLockState(draft, versusDraft);
          if (draftEditLock.isLocked) {
            const pendingRequests = state.pickChangeRequests.filter(
              (r) => r.status === "pending",
            );
            for (const req of pendingRequests) {
              req.status = "rejected";
              io.to(`draft:${draftId}`).emit("pickChangeRejected", {
                draftId,
                requestId: req.requestId,
              });
            }
            return socket.emit("error", {
              message: draftEditLock.blockedByNewerDraft
                ? "Pick changes are locked because a newer game has started"
                : "Pick change window has expired",
            });
          }
        }

        const request = state.pickChangeRequests.find(
          (r) => r.requestId === requestId && r.status === "pending",
        );
        if (!request) {
          return socket.emit("error", { message: "Request not found" });
        }
        if (request.team === team) {
          return socket.emit("error", {
            message: "Cannot approve your own request",
          });
        }

        if (!approved) {
          request.status = "rejected";
          io.to(`draft:${draftId}`).emit("pickChangeRejected", { draftId, requestId });
          return;
        }

        // The draft may have moved on since the request: the slot must still
        // hold the champion the request replaces. A failed save throws and
        // leaves the request pending.
        const stale = writePickChange(draft, {
          pickIndex: request.pickIndex,
          newChampion: request.newChampion,
          oldChampion: request.oldChampion,
        });
        if (stale) {
          request.status = "rejected";
          io.to(`draft:${draftId}`).emit("pickChangeRejected", { draftId, requestId });
          return socket.emit("error", { message: stale });
        }
        await saveAndBroadcastPicks(socket, draftId, draft);
        request.status = "approved";
        io.to(`draft:${draftId}`).emit("pickChangeApproved", { draftId, requestId });
      });
    } catch (error) {
      console.error("Error responding to pick change:", error);
      socket.emit("error", { message: "Failed to respond to pick change" });
    }
  });

  // Change one slot of `draft` (a row read in the current task). Only picks
  // (and the edit stamp, on save) change, so lockedPickCount stays as the
  // locks left it. With `oldChampion` (an approval), the slot must still hold
  // it. Returns an error message, without changing anything, if the change
  // no longer applies.
  function writePickChange(draft, { pickIndex, newChampion, oldChampion }) {
    if (oldChampion !== undefined && draft.picks[pickIndex] !== oldChampion) {
      return "The pick has changed since the request";
    }
    if (draft.picks.some((p, idx) => idx !== pickIndex && p === newChampion)) {
      return "Champion is already picked or banned in this draft";
    }
    const updatedPicks = [...draft.picks];
    updatedPicks[pickIndex] = newChampion;
    draft.picks = updatedPicks;
    return null;
  }

  async function saveAndBroadcastPicks(socket, draftId, draft) {
    Object.assign(draft, versusEditStamp(socket));
    await draft.save();
    const live = getState(draftId);
    io.to(`draft:${draftId}`).emit("draftUpdate", {
      draftId,
      picks: draft.picks,
      currentPickIndex: live?.currentPickIndex ?? draft.lockedPickCount,
      timerStartedAt: live?.timerStartedAt ?? null,
      isPaused: live?.isPaused ?? false,
      completed: draft.completed,
      completedAt: draft.completedAt,
    });
  }

  // Send versus message (chat)
  wrap("sendVersusMessage", async (data) => {
    try {
      const { versusDraftId, message } = data;
      // Name and role come from the server, as the client already shows them
      // (display name if signed in, else the socket id), so nobody can post
      // as a captain or the owner. Only members of the series can post.
      const participant = versusSessionManager.getParticipantBySocket(
        versusDraftId,
        socket.id,
      );
      if (!participant || typeof message !== "string") return;
      const text = message.trim().slice(0, MAX_CHAT_LENGTH);
      if (!text) return;
      io.to(`versus:${versusDraftId}`).emit("newVersusMessage", {
        username: socket.user?.display_name || socket.user?.name || socket.id,
        role: participant.role,
        message: text,
        timestamp: Date.now(),
      });
    } catch (error) {
      console.error("Error sending versus message:", error);
    }
  });

  // Report winner for a draft
  wrap("versusReportWinner", async (data, callback) => {
    try {
      const { versusDraftId, winner } = data;
      const draftId = canonicalDraftId(data?.draftId);
      if (!draftId) {
        if (typeof callback === "function") callback({ error: INVALID_DRAFT_ID });
        return socket.emit("versusError", { error: INVALID_DRAFT_ID });
      }

      if (!["blue", "red"].includes(winner)) {
        if (typeof callback === "function") callback({ error: "Invalid winner value" });
        return socket.emit("versusError", { error: "Invalid winner value" });
      }

      const ack = typeof callback === "function" ? callback : () => {};

      // On the draft's queue, like every other write to a versus draft row.
      await enqueue(draftId, async () => {
        const draft = await Draft.findByPk(draftId);
        // Only games of this series: a foreign draft's index of -1 used to read
        // as "the latest game" and pass the lock check.
        if (!draft || draft.versus_draft_id !== versusDraftId) {
          ack({ error: "Draft not found" });
          return socket.emit("versusError", { error: "Draft not found" });
        }

        if (!draft.completed) {
          ack({ error: "Draft is not completed" });
          return socket.emit("versusError", { error: "Draft is not completed" });
        }

        const versusDraft = await VersusDraft.findByPk(versusDraftId, {
          include: [{ model: Draft, as: "Drafts" }],
          order: [[{ model: Draft, as: "Drafts" }, "seriesIndex", "ASC"]],
        });

        if (!versusDraft) {
          ack({ error: "Versus draft not found" });
          return socket.emit("versusError", { error: "Versus draft not found" });
        }

        const winnerReportingLock = getWinnerReportingLockState(draft, versusDraft);
        if (winnerReportingLock.isLocked) {
          const error = winnerReportingLock.blockedByNewerDraft
            ? "Winner reporting is locked because a newer game has started"
            : "Winner reporting window has expired";
          ack({ error });
          return socket.emit("versusError", { error });
        }

        // Get participant info for this socket
        const participant = versusSessionManager.getParticipantBySocket(
          versusDraftId,
          socket.id,
        );

        const isCaptain =
          participant?.role === "team1_captain" ||
          participant?.role === "team2_captain";
        const isOwner = socket.user?.id === versusDraft.owner_id;

        // Determine if this is the "current" game (latest completed, no newer completed drafts)
        const drafts = versusDraft.Drafts || [];
        const draftIndex = drafts.findIndex((d) => d.id === draftId);
        const hasNewerCompletedDraft = drafts
          .slice(draftIndex + 1)
          .some((d) => d.completed);

        // Permission check: current game = captains, past games = owner only
        const canReport = hasNewerCompletedDraft ? isOwner : isCaptain || isOwner;

        if (!canReport) {
          ack({ error: "You don't have permission to report the winner" });
          return socket.emit("versusError", {
            error: "You don't have permission to report the winner",
          });
        }

        // Update the draft winner
        await draft.update({ winner, ...versusEditStamp(socket) });

        // Update parent VersusDraft so it appears in recent activity
        versusDraft.changed("updatedAt", true);
        await versusDraft.save();

        // Broadcast to all participants
        io.to(`versus:${versusDraftId}`).emit("versusWinnerUpdate", {
          draftId,
          winner,
        });

        ack({ success: true });
      });
    } catch (error) {
      console.error("Error reporting winner:", error);
      const ack = typeof callback === "function" ? callback : () => {};
      ack({ error: "Failed to report winner" });
      socket.emit("versusError", { error: "Failed to report winner" });
    }
  });
}

const PICK_TIMER_DURATION = 30000; // 30 seconds in ms
const RESUME_COUNTDOWN_MS = 3000;

// The side on the clock at the current pick (undefined once complete).
function onTheClock(state) {
  return getEffectivePickOrder(state.firstPick || "blue")[state.currentPickIndex]
    ?.team;
}

function pauseTimer(state) {
  if (state.timerStartedAt) {
    const elapsed = Date.now() - state.timerStartedAt;
    state.pausedTimeRemaining = Math.max(0, PICK_TIMER_DURATION - elapsed);
  }
  state.isPaused = true;
}

function resumeTimer(state) {
  // Set timerStartedAt so that elapsed = 30 s - the time left at the pause.
  state.timerStartedAt =
    state.pausedTimeRemaining !== null
      ? Date.now() - (PICK_TIMER_DURATION - state.pausedTimeRemaining)
      : Date.now();
  state.isPaused = false;
  state.pausedTimeRemaining = null;
}

function broadcastTimerState(io, draftId, draft, state) {
  io.to(`draft:${draftId}`).emit("draftUpdate", {
    draftId,
    picks: draft.picks,
    currentPickIndex: state.currentPickIndex,
    timerStartedAt: state.timerStartedAt,
    isPaused: state.isPaused,
    completed: draft.completed,
    completedAt: draft.completedAt,
  });
}

// The resume countdown. The timeout changes nothing itself: it queues a task
// that applies only if this countdown still stands, i.e. the same state
// object (not freed and rebuilt) is still counting down from this approval.
function scheduleResume(io, draftId, state) {
  const startedAt = state.countdownStartedAt;
  setTimeout(() => {
    enqueue(draftId, () => finishResume(io, draftId, state, startedAt)).catch(
      (error) => {
        console.error(`Resume countdown failed for draft ${draftId}`, error);
      },
    );
  }, RESUME_COUNTDOWN_MS);
}

async function finishResume(io, draftId, state, startedAt) {
  const stillCounting = () =>
    getState(draftId) === state &&
    state.isCountingDown &&
    state.countdownStartedAt === startedAt;
  if (!stillCounting()) return;
  try {
    const draft = await Draft.findByPk(draftId);
    if (!draft || isDraftOver(draft, state)) {
      cancelCountdown(io, draftId, state);
      return;
    }
    resumeTimer(state);
    state.isCountingDown = false;
    state.countdownStartedAt = null;
    broadcastTimerState(io, draftId, draft, state);
  } catch (error) {
    // Leave the draft paused but no longer counting down, so the captains
    // can ask to resume again.
    if (stillCounting()) cancelCountdown(io, draftId, state);
    throw error;
  }
}

function cancelCountdown(io, draftId, state) {
  state.isCountingDown = false;
  state.countdownStartedAt = null;
  io.to(`draft:${draftId}`).emit("resumeRejected", { draftId });
}

// Whether `team` may lock pick `index` now: it is the current pick, that side
// is on the clock, and the timer is running.
function isLockable(state, team, index) {
  return (
    state.currentPickIndex === index &&
    onTheClock(state) === team &&
    !state.isPaused &&
    !state.isCountingDown &&
    state.timerStartedAt !== null
  );
}

// Lock pick `expectedIndex` for `team`, as a task on the draft's queue. A
// double-click, or a last-second lock racing the timer, both reach here, and
// only the first may advance.
function processPickLock(io, rawDraftId, team, expectedIndex) {
  const draftId = canonicalDraftId(rawDraftId);
  if (!draftId) return Promise.resolve();
  return enqueue(draftId, async () => {
    const state = getState(draftId);
    if (!state) {
      log.debug(`processPickLock: No state found for draft ${draftId}`);
      return;
    }
    if (!isLockable(state, team, expectedIndex)) return;
    await lockCurrentPick(io, draftId, state);
  });
}

// The pick timer expired (seen by the timer service's poll). Applies only if
// the state the poll saw is still current: the same object, the same pick,
// the same timer run, and still expired.
function expirePick(io, draftId, { state, team, index, timerStartedAt, duration }) {
  return enqueue(draftId, async () => {
    if (
      getState(draftId) !== state ||
      state.timerStartedAt !== timerStartedAt ||
      !isLockable(state, team, index) ||
      Date.now() - timerStartedAt < duration
    ) {
      return;
    }
    await lockCurrentPick(io, draftId, state);
  });
}

// Lock the current pick and advance. Call only from a task on the draft's
// queue, after checking the pick is lockable.
async function lockCurrentPick(io, draftId, state) {
  const draft = await Draft.findByPk(draftId);
  if (!draft) {
    // Deleted (series removed): drop the state so the timer stops asking.
    log.debug(`processPickLock: Draft ${draftId} not found, freeing state`);
    removeState(draftId);
    return;
  }
  if (draft.completed) {
    // Completed elsewhere: stop the timer so checkTimers stops re-querying
    // it every second. The state stays for post-completion pick changes.
    log.debug(`processPickLock: Draft ${draftId} already completed`);
    state.timerStartedAt = null;
    return;
  }

  // Record the lock first, and advance live state only once it is stored: a
  // failed save leaves memory at the pick the database has, so a retry (or
  // the timer's next tick) locks the same pick. Restart recovery rebuilds the
  // current pick from lockedPickCount, never from the picks array.
  const nextIndex = state.currentPickIndex + 1;
  const completing = nextIndex >= PICK_COUNT;
  draft.lockedPickCount = nextIndex;
  if (completing) {
    draft.completed = true;
    draft.completedAt = new Date();
  }
  await draft.save();

  state.currentPickIndex = nextIndex;
  state.timerStartedAt = completing ? null : Date.now();

  if (draft.completed) {
    // Also broadcast to versus room so series overview updates
    if (draft.versus_draft_id) {
      // Update parent VersusDraft so it appears in recent activity. The
      // draft is already stored as complete: a failure here must not stop
      // the broadcasts below.
      try {
        const versusDraft = await VersusDraft.findByPk(draft.versus_draft_id);
        if (versusDraft) {
          versusDraft.changed("updatedAt", true);
          await versusDraft.save();
        }
      } catch (error) {
        console.error(
          `processPickLock: failed to touch series ${draft.versus_draft_id}`,
          error,
        );
      }

      io.to(`versus:${draft.versus_draft_id}`).emit("versusDraftStatusUpdate", {
        draftId,
        completed: true,
        picks: draft.picks,
      });
    }
  }

  // Broadcast update
  io.to(`draft:${draftId}`).emit("draftUpdate", {
    draftId,
    picks: draft.picks,
    currentPickIndex: state.currentPickIndex,
    timerStartedAt: state.timerStartedAt,
    isPaused: state.isPaused,
    completed: draft.completed,
    completedAt: draft.completedAt,
    firstPick: state.firstPick || "blue",
  });
}

module.exports = { setupVersusHandlers, processPickLock, expirePick };
