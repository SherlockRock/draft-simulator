const log = require("../utils/logger");
const Draft = require("../models/Draft");
const VersusDraft = require("../models/VersusDraft");
const VersusParticipant = require("../models/VersusParticipant");
const {
  initializeState,
  getState,
  removeState,
} = require("../services/versusStateManager");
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
const { Op } = require("sequelize");
const { withRoleLock } = require("../services/versusRoleLock");
const { contentEditStamp } = require("../services/draftEdits");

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

// The chat input's maxLength.
const MAX_CHAT_LENGTH = 500;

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

  // Role changes and their persistence run under withRoleLock(series): select,
  // release and reclaim. Disconnect and versusLeave only remove the socket
  // from memory, synchronously, so they need no lock; instead every locked
  // operation re-checks after each await that the socket still holds the seat
  // it is persisting, and writes nothing more once it does not.

  // A socket that disconnected while a handler awaited has already been
  // cleaned up; seating it now would leave a ghost participant.
  const socketGone = () => socket.connected === false;
  const ownsSeat = (versusDraftId, participant) =>
    versusSessionManager.getParticipantBySocket(versusDraftId, socket.id) ===
    participant;

  // Seats this socket in `role`, replacing any participant it already has in
  // the series (removing it first frees an old captain seat).
  function replaceSeat(versusDraftId, role, participantId, reclaimToken) {
    const previous = versusSessionManager.removeParticipant(
      versusDraftId,
      socket.id,
    );
    const participant = versusSessionManager.addParticipant(
      versusDraftId,
      socket,
      socket.user?.id || socket.id,
      role,
      participantId,
      reclaimToken,
    );
    return { previous, participant };
  }

  // Spends a seat's reclaim token. Only the token that seat was given: a row
  // whose token a reclaim has rotated since is left alone.
  async function spendToken(seat) {
    if (!seat?.participantId || !seat.reclaimToken) return;
    await VersusParticipant.update(
      { reclaimToken: null },
      { where: { id: seat.participantId, reclaimToken: seat.reclaimToken } },
    );
  }

  // Reclaims the seat of the row holding `presentedToken`. Call under the
  // series' role lock. The token rotates in one conditional update that
  // matches both the row and the presented token; the seat is granted only
  // if exactly that row changed. Returns the new participant, or null.
  async function reclaimSeat(versusDraftId, presentedToken, captainsLocked) {
    const row = await VersusParticipant.findOne({
      where: { versus_draft_id: versusDraftId, reclaimToken: presentedToken },
    });
    if (!row || socketGone()) return null;

    if (isCaptainRole(row.role) && captainsLocked) {
      log.debug(
        `Reclaim blocked for ${row.role} in concluded versus:${versusDraftId} after completion window`,
      );
      return null;
    }

    // A reconnect can beat the server noticing the old socket is gone;
    // the current reclaim token proves this client owns the seat.
    versusSessionManager.releaseStaleHolder(
      versusDraftId,
      row.role,
      row.id,
      socket.id,
      presentedToken,
    );
    if (!versusSessionManager.isRoleAvailable(versusDraftId, row.role)) {
      log.debug(`Role ${row.role} no longer available, reclaim failed`);
      return null;
    }

    const reclaimToken = crypto.randomBytes(32).toString("hex");
    const [updated] = await VersusParticipant.update(
      { reclaimToken, lastSeenAt: new Date() },
      {
        where: {
          id: row.id,
          versus_draft_id: versusDraftId,
          reclaimToken: presentedToken,
        },
      },
    );
    if (updated !== 1) {
      log.debug(`Reclaim token for ${row.role} was spent, reclaim failed`);
      return null;
    }
    if (socketGone()) return null;

    const { previous, participant } = replaceSeat(
      versusDraftId,
      row.role,
      row.id,
      reclaimToken,
    );
    if (previous && previous.participantId !== row.id) {
      await spendToken(previous);
    }
    log.debug(`User reclaimed role: ${row.role}`);
    return participant;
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
      let seated = false;

      await withRoleLock(versusDraft.id, async () => {
        if (storedRole && storedRole.reclaimToken) {
          myParticipant = await reclaimSeat(
            versusDraft.id,
            storedRole.reclaimToken,
            captainRoleLock.isLocked,
          );
          if (myParticipant) {
            autoJoinedRole = myParticipant.role;
            seated = true;
          }
        }

        // If no stored role but defaultToSpectator is requested, auto-join as spectator
        if (!myParticipant && defaultToSpectator) {
          // A socket already seated in this series keeps its seat: a repeated
          // join must not overwrite a captain while its seat stays assigned.
          const existing = versusSessionManager.getParticipantBySocket(
            versusDraft.id,
            socket.id,
          );
          if (existing) {
            myParticipant = existing;
            autoJoinedRole = existing.role;
            return;
          }
          if (socketGone()) return;

          const { participant } = replaceSeat(versusDraft.id, "spectator");
          myParticipant = participant;
          autoJoinedRole = "spectator";
          seated = true;

          // Save spectator to DB
          await VersusParticipant.upsert({
            id: participant.participantId,
            versus_draft_id: versusDraft.id,
            user_id: socket.user?.id || null,
            role: "spectator",
            reclaimToken: participant.reclaimToken,
            lastSeenAt: new Date(),
          });
        }
      });

      if (seated) {
        // Broadcast participant update to all users in the session
        io.to(`versus:${versusDraft.id}`).emit("versusParticipantsUpdate", {
          versusDraftId: versusDraft.id,
          participants: versusSessionManager.getParticipants(versusDraft.id),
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

      const result = await withRoleLock(versusDraftId, async () => {
        if (socketGone()) return { error: "Not connected" };

        // Check if role is available (no one currently connected with this role)
        if (!versusSessionManager.isRoleAvailable(versusDraftId, role)) {
          return { error: "Role is already taken" };
        }

        // A socket that already holds a role gives it up first, as
        // versusReleaseRole does (a spectator auto-joined by versusJoin picks
        // a captain seat without releasing).
        const { previous, participant } = replaceSeat(versusDraftId, role);
        log.debug(`Visitor ${participant.visitorId} selected role: ${role}`);

        // Spend the old seat's reclaim token so it cannot take that seat back.
        await spendToken(previous);

        // Disconnected or left while the write was pending: write nothing
        // more, so a later owner's token is never cleared.
        if (!ownsSeat(versusDraftId, participant)) {
          return { error: "Role selection was interrupted" };
        }

        // For captain roles, invalidate every other claim to this role.
        if (isCaptainRole(role)) {
          await VersusParticipant.update(
            { reclaimToken: null },
            {
              where: {
                versus_draft_id: versusDraftId,
                role,
                id: { [Op.ne]: participant.participantId },
              },
            },
          );
          if (!ownsSeat(versusDraftId, participant)) {
            return { error: "Role selection was interrupted" };
          }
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
        return { participant };
      });

      if (result.error) {
        socket.emit("versusRoleSelectResponse", {
          success: false,
          error: result.error,
        });
        return;
      }
      const { participant } = result;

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

      const participant = await withRoleLock(versusDraftId, async () => {
        const released = versusSessionManager.removeParticipant(
          versusDraftId,
          socket.id,
        );
        // Spend the reclaim token so the role can be taken by someone else
        await spendToken(released);
        return released;
      });

      if (participant) {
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

  // Handle disconnect - clean up all versus sessions this socket is in.
  // Memory only and synchronous, so no role lock: a locked operation that
  // resumes after this sees the socket gone (socketGone / ownsSeat).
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
        const captainsLocked = getCaptainRoleLockState(versusDraft).isLocked;
        myParticipant = await withRoleLock(versusDraftId, () =>
          reclaimSeat(versusDraftId, storedRole.reclaimToken, captainsLocked),
        );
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

  // Join versus draft room (for draft view)
  wrap("joinVersusDraft", async (data) => {
    try {
      const { versusDraftId, draftId, role, participantId } = data;

      // Leave any previous draft rooms before joining the new one
      // (prevents receiving stale events from old draft rooms when navigating between games)
      for (const room of socket.rooms) {
        if (room.startsWith("draft:") && room !== `draft:${draftId}`) {
          socket.leave(room);
        }
      }

      // Join rooms
      socket.join(`versus:${versusDraftId}`);
      socket.join(`draft:${draftId}`);

      log.debug(
        `${socket.id} joined versus:${versusDraftId} and draft:${draftId} as ${role}`,
      );

      // Update participant's last seen
      versusSessionManager.updateLastSeen(versusDraftId, socket.id);

      // Initialize or get draft state
      const draft = await Draft.findByPk(draftId);
      if (draft) {
        const state = initializeState(draftId, draft.picks, draft.firstPick);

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
      }
    } catch (error) {
      console.error("Error joining versus draft:", error);
      socket.emit("error", { message: "Failed to join versus draft" });
    }
  });

  // Set game settings (first pick, side assignment)
  wrap("versusSetGameSettings", async (data) => {
    try {
      const { versusDraftId, draftId, firstPick, blueSideTeam } = data;

      // Get participant info
      const participant = versusSessionManager.getParticipantBySocket(
        versusDraftId,
        socket.id,
      );

      const isCaptain =
        participant?.role === "team1_captain" ||
        participant?.role === "team2_captain";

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

      // Don't allow changes after draft has started
      const state = getState(draftId);
      if (
        state &&
        state.timerStartedAt !== null &&
        state.currentPickIndex > 0
      ) {
        return socket.emit("error", {
          message: "Cannot change settings after draft has started",
        });
      }

      // Update fields
      if (firstPick !== undefined && ["blue", "red"].includes(firstPick)) {
        draft.firstPick = firstPick;
        if (state) {
          state.firstPick = firstPick;
        }
      }
      if (blueSideTeam !== undefined && [1, 2].includes(blueSideTeam)) {
        draft.blueSideTeam = blueSideTeam;
      }

      Object.assign(draft, versusEditStamp(socket));
      await draft.save();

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
    } catch (error) {
      console.error("Error setting game settings:", error);
      socket.emit("error", { message: "Failed to update game settings" });
    }
  });

  // Captain ready
  wrap("captainReady", async (data) => {
    try {
      const { draftId } = data;
      const state = getState(draftId);
      if (!state) {
        return socket.emit("error", { message: "Draft state not found" });
      }

      {
        const { team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });
        // Already running: a repeat ready must not restart the draft.
        if (state.timerStartedAt !== null) return;
        state.readyStatus[team] = true;
        // Broadcast ready update
        io.to(`draft:${draftId}`).emit("readyUpdate", {
          draftId,
          blueReady: state.readyStatus.blue,
          redReady: state.readyStatus.red,
        });

        // If both ready, start draft
        if (state.readyStatus.blue && state.readyStatus.red) {
          state.timerStartedAt = Date.now();
          state.currentPickIndex = 0;

          io.to(`draft:${draftId}`).emit("draftStarted", {
            draftId,
            timerStartedAt: state.timerStartedAt,
            currentPickIndex: state.currentPickIndex,
            firstPick: state.firstPick || "blue",
          });
        }
      }
    } catch (error) {
      console.error("Error handling captain ready:", error);
      socket.emit("error", { message: "Failed to process ready status" });
    }
  });

  // Captain unready
  wrap("captainUnready", async (data) => {
    try {
      const { draftId } = data;
      const state = getState(draftId);
      if (!state) {
        return socket.emit("error", { message: "Draft state not found" });
      }

      {
        const { team, error } = await loadCaptain(draftId);
        if (error) return socket.emit("error", { message: error });
        // Checked after the lookup: the other captain may have started the
        // draft while it ran.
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
      }
    } catch (error) {
      console.error("Error handling captain unready:", error);
      socket.emit("error", { message: "Failed to process unready status" });
    }
  });

  // Lock in pick (manual)
  wrap("lockInPick", async (data) => {
    try {
      const { draftId, pickIndex } = data;
      // Pin the pick this click was for before any await: a second click, or
      // the timer, can advance meanwhile, and the next pick may be ours too.
      const expectedIndex = Number.isInteger(pickIndex)
        ? pickIndex
        : getState(draftId)?.currentPickIndex;
      const { team, error } = await loadCaptain(draftId);
      if (error) return socket.emit("error", { message: error });
      const state = getState(draftId);
      if (!state || state.timerStartedAt === null) {
        return socket.emit("error", { message: "The draft has not started" });
      }
      if (state.isPaused || state.isCountingDown) {
        return socket.emit("error", { message: "Draft is paused" });
      }
      const current = getEffectivePickOrder(state.firstPick || "blue")[
        state.currentPickIndex
      ];
      if (!current || current.team !== team) {
        return socket.emit("error", { message: "Not your turn" });
      }
      if (state.currentPickIndex !== expectedIndex) return; // already locked
      await processPickLock(io, draftId, team, expectedIndex);
    } catch (error) {
      console.error("Error locking in pick:", error);
      socket.emit("error", { message: "Failed to lock in pick" });
    }
  });

  // Versus pick (saves pending pick without advancing)
  wrap("versusPick", async (data, callback) => {
    try {
      const { draftId, champion } = data;

      const state = getState(draftId);
      if (!state) {
        return callback?.({ success: false, message: "Draft state not found" });
      }

      // Pin the pick this selection is for before any await.
      const pickIndex = state.currentPickIndex;
      const { draft, team, error } = await loadCaptain(draftId);
      if (error) return callback?.({ success: false, message: error });
      if (state.currentPickIndex !== pickIndex) {
        return callback?.({ success: false, message: "Pick already locked" });
      }

      // Validate draft is not complete
      const effectiveOrder = getEffectivePickOrder(state.firstPick || "blue");
      if (state.currentPickIndex >= effectiveOrder.length) {
        return callback?.({ success: false, message: "Draft is complete" });
      }

      // Validate not paused
      if (state.isPaused) {
        return callback?.({ success: false, message: "Draft is paused" });
      }

      // Validate it's this team's turn
      const currentPick = effectiveOrder[state.currentPickIndex];
      if (currentPick.team !== team) {
        return callback?.({ success: false, message: "Not your turn" });
      }

      // Check if champion is already picked (excluding current pending slot)
      const picksIndex = getPicksArrayIndex(
        state.currentPickIndex,
        state.firstPick || "blue",
      );
      const picksWithoutCurrent = draft.picks.filter(
        (_, idx) => idx !== picksIndex,
      );
      if (picksWithoutCurrent.includes(champion)) {
        return callback?.({
          success: false,
          message: "Champion already picked/banned",
        });
      }

      // Check series restrictions (Fearless/Ironman modes) and disabled champions
      if (draft.versus_draft_id) {
        const versusDraft = await VersusDraft.findByPk(draft.versus_draft_id, {
          include: [{ model: Draft, as: "Drafts" }],
        });

        if (versusDraft) {
          // Check disabled champions
          const disabledChampions = versusDraft.disabledChampions || [];
          if (disabledChampions.includes(champion)) {
            return callback?.({
              success: false,
              message: "Champion is disabled for this series",
            });
          }

          const restrictedChampions = getRestrictedChampions(
            versusDraft.type,
            versusDraft.Drafts,
            draft.seriesIndex,
          );

          if (restrictedChampions.includes(champion)) {
            return callback?.({
              success: false,
              message: "Champion restricted from previous games in this series",
            });
          }
        }
      }

      // The series lookup yielded: if the pick was locked (or the draft
      // paused) meanwhile, this selection is for a slot that is now closed.
      if (state.currentPickIndex !== pickIndex || state.isPaused) {
        return callback?.({ success: false, message: "Pick already locked" });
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

      callback?.({ success: true });
    } catch (error) {
      console.error("Error processing versus pick:", error);
      callback?.({ success: false, message: "Failed to process pick" });
    }
  });

  // Request pause
  wrap("requestPause", async (data) => {
    try {
      const { draftId } = data;

      const { draft, team, error } = await loadCaptain(draftId);
      if (error) return socket.emit("error", { message: error });

      const versusDraft = await VersusDraft.findByPk(draft.versus_draft_id);
      const state = getState(draftId);

      if (!state) {
        return socket.emit("error", { message: "Draft state not found" });
      }

      // Scrim mode: immediate pause/resume
      if (!versusDraft.competitive) {
        const PICK_TIMER_DURATION = 30000; // 30 seconds in ms

        if (!state.isPaused) {
          // Pausing: calculate and store remaining time
          if (state.timerStartedAt) {
            const elapsed = Date.now() - state.timerStartedAt;
            state.pausedTimeRemaining = Math.max(
              0,
              PICK_TIMER_DURATION - elapsed,
            );
          }
          state.isPaused = true;
        } else {
          // Resuming: restore timer with remaining time
          if (state.pausedTimeRemaining !== null) {
            // Set timerStartedAt such that elapsed time = (30000 - pausedTimeRemaining)
            state.timerStartedAt =
              Date.now() - (PICK_TIMER_DURATION - state.pausedTimeRemaining);
          } else {
            // Fallback: start fresh
            state.timerStartedAt = Date.now();
          }
          state.isPaused = false;
          state.pausedTimeRemaining = null;
        }

        io.to(`draft:${draftId}`).emit("draftUpdate", {
          draftId,
          picks: draft.picks,
          currentPickIndex: state.currentPickIndex,
          timerStartedAt: state.timerStartedAt,
          isPaused: state.isPaused,
          completed: draft.completed,
          completedAt: draft.completedAt,
        });
      } else {
        // Competitive mode: request approval for both pause and resume

        if (!state.isPaused) {
          // Requesting pause
          state.pauseRequestedBy = team;

          io.to(`draft:${draftId}`).emit("pauseRequested", {
            draftId,
            team,
          });
        } else {
          // Requesting resume - also requires approval
          state.resumeRequestedBy = team;

          io.to(`draft:${draftId}`).emit("resumeRequested", {
            draftId,
            team,
          });
        }
      }
    } catch (error) {
      console.error("Error requesting pause:", error);
      socket.emit("error", { message: "Failed to request pause" });
    }
  });

  // Approve pause
  wrap("approvePause", async (data) => {
    try {
      const { draftId } = data;

      const { draft, team, error } = await loadCaptain(draftId);
      if (error) return socket.emit("error", { message: error });

      const state = getState(draftId);
      if (!state) {
        return socket.emit("error", { message: "Draft state not found" });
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

      const PICK_TIMER_DURATION = 30000; // 30 seconds in ms

      // Calculate and store remaining time
      if (state.timerStartedAt) {
        const elapsed = Date.now() - state.timerStartedAt;
        state.pausedTimeRemaining = Math.max(0, PICK_TIMER_DURATION - elapsed);
      }

      state.isPaused = true;
      state.pauseRequestedBy = null;

      io.to(`draft:${draftId}`).emit("draftUpdate", {
        draftId,
        picks: draft.picks,
        currentPickIndex: state.currentPickIndex,
        timerStartedAt: state.timerStartedAt,
        isPaused: state.isPaused,
        completed: draft.completed,
        completedAt: draft.completedAt,
      });
    } catch (error) {
      console.error("Error approving pause:", error);
      socket.emit("error", { message: "Failed to approve pause" });
    }
  });

  // Approve resume
  wrap("approveResume", async (data) => {
    try {
      const { draftId } = data;

      const { draft, team, error } = await loadCaptain(draftId);
      if (error) return socket.emit("error", { message: error });

      const state = getState(draftId);
      if (!state) {
        return socket.emit("error", { message: "Draft state not found" });
      }

      // Only a pending request from the other side, while paused. Without
      // this check a captain could rerun the countdown at will and, with no
      // paused time stored, restart their own pick timer each time.
      if (!state.resumeRequestedBy || !state.isPaused || state.isCountingDown) {
        return socket.emit("error", { message: "No resume request is pending" });
      }
      if (state.resumeRequestedBy === team) {
        return socket.emit("error", {
          message: "Cannot approve your own resume request",
        });
      }
      const PICK_TIMER_DURATION = 30000; // 30 seconds in ms

      // Clear resume request
      state.resumeRequestedBy = null;
      state.isCountingDown = true;
      state.countdownStartedAt = Date.now();

      // Start 3-second countdown
      io.to(`draft:${draftId}`).emit("resumeCountdownStarted", {
        draftId,
        countdownStartedAt: state.countdownStartedAt,
      });

      // Resume after 3 seconds
      setTimeout(() => {
        const currentState = getState(draftId);
        if (!currentState || !currentState.isCountingDown) return;

        // Restore timer with remaining time
        if (currentState.pausedTimeRemaining !== null) {
          currentState.timerStartedAt =
            Date.now() -
            (PICK_TIMER_DURATION - currentState.pausedTimeRemaining);
        } else {
          currentState.timerStartedAt = Date.now();
        }

        currentState.isPaused = false;
        currentState.pausedTimeRemaining = null;
        currentState.isCountingDown = false;
        currentState.countdownStartedAt = null;

        io.to(`draft:${draftId}`).emit("draftUpdate", {
          draftId,
          picks: draft.picks,
          currentPickIndex: currentState.currentPickIndex,
          timerStartedAt: currentState.timerStartedAt,
          isPaused: currentState.isPaused,
          completed: draft.completed,
          completedAt: draft.completedAt,
        });
      }, 3000);
    } catch (error) {
      console.error("Error approving resume:", error);
      socket.emit("error", { message: "Failed to approve resume" });
    }
  });

  // Reject resume
  wrap("rejectResume", async (data) => {
    try {
      const { draftId } = data;

      const { draft, team, error } = await loadCaptain(draftId);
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

      // Clear resume request
      state.resumeRequestedBy = null;

      // Notify that resume was rejected
      io.to(`draft:${draftId}`).emit("resumeRejected", {
        draftId,
      });
    } catch (error) {
      console.error("Error rejecting resume:", error);
      socket.emit("error", { message: "Failed to reject resume" });
    }
  });

  // Request pick change
  wrap("requestPickChange", async (data) => {
    try {
      const { draftId, pickIndex, newChampion } = data;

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
      const picksWithoutSlot = draft.picks.filter(
        (_, idx) => idx !== pickIndex,
      );
      if (picksWithoutSlot.includes(newChampion)) {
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
      if (versusDraft) {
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
      }

      // Scrim mode: immediate change
      if (!versusDraft.competitive) {
        const updatedPicks = [...draft.picks];
        updatedPicks[pickIndex] = newChampion;
        draft.picks = updatedPicks;
        Object.assign(draft, versusEditStamp(socket));
        await draft.save();

        io.to(`draft:${draftId}`).emit("draftUpdate", {
          draftId,
          picks: updatedPicks,
          currentPickIndex: state.currentPickIndex,
          timerStartedAt: state.timerStartedAt,
          isPaused: state.isPaused,
          completed: draft.completed,
          completedAt: draft.completedAt,
        });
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
    } catch (error) {
      console.error("Error requesting pick change:", error);
      socket.emit("error", { message: "Failed to request pick change" });
    }
  });

  // Respond to pick change request
  wrap("respondPickChange", async (data) => {
    try {
      const { draftId, requestId, approved } = data;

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

      if (approved) {
        // Claim it before the save yields, so a concurrent reject (or a
        // second approve) finds nothing pending.
        request.status = "approved";
        const updatedPicks = [...draft.picks];
        updatedPicks[request.pickIndex] = request.newChampion;
        draft.picks = updatedPicks;
        Object.assign(draft, versusEditStamp(socket));
        try {
          await draft.save();
        } catch (saveError) {
          request.status = "pending";
          throw saveError;
        }

        io.to(`draft:${draftId}`).emit("draftUpdate", {
          draftId,
          picks: updatedPicks,
          currentPickIndex: state.currentPickIndex,
          timerStartedAt: state.timerStartedAt,
          isPaused: state.isPaused,
          completed: draft.completed,
          completedAt: draft.completedAt,
        });

        io.to(`draft:${draftId}`).emit("pickChangeApproved", {
          requestId,
        });
      } else {
        request.status = "rejected";

        io.to(`draft:${draftId}`).emit("pickChangeRejected", {
          requestId,
        });
      }
    } catch (error) {
      console.error("Error responding to pick change:", error);
      socket.emit("error", { message: "Failed to respond to pick change" });
    }
  });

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
      const { versusDraftId, draftId, winner } = data;

      if (!["blue", "red"].includes(winner)) {
        if (typeof callback === "function") callback({ error: "Invalid winner value" });
        return socket.emit("versusError", { error: "Invalid winner value" });
      }

      const ack = typeof callback === "function" ? callback : () => {};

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
    } catch (error) {
      console.error("Error reporting winner:", error);
      const ack = typeof callback === "function" ? callback : () => {};
      ack({ error: "Failed to report winner" });
      socket.emit("versusError", { error: "Failed to report winner" });
    }
  });
}

// Lock the current pick and advance (timer expiry and manual lock-in).
// `team` must be the side on the clock and `expectedIndex` the pick the
// caller saw: a double-click, or a last-second lock racing the timer, both
// pass their checks before either advances, and only the first may.
async function processPickLock(io, draftId, team, expectedIndex) {
  const state = getState(draftId);
  if (!state) {
    log.debug(`processPickLock: No state found for draft ${draftId}`);
    return;
  }
  const onTheClock = () =>
    getEffectivePickOrder(state.firstPick || "blue")[state.currentPickIndex]
      ?.team;
  const stillLockable = () =>
    state.currentPickIndex === expectedIndex &&
    onTheClock() === team &&
    !state.isPaused &&
    state.timerStartedAt !== null;
  if (!stillLockable()) return;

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

  // The lookup above yielded: someone may have advanced or paused meanwhile.
  if (!stillLockable()) return;

  // Advance to next pick
  state.currentPickIndex++;
  state.timerStartedAt = Date.now();

  if (state.currentPickIndex >= 20) {
    draft.completed = true;
    draft.completedAt = new Date();
    state.timerStartedAt = null;
    await draft.save();

    // Also broadcast to versus room so series overview updates
    if (draft.versus_draft_id) {
      // Update parent VersusDraft so it appears in recent activity
      const versusDraft = await VersusDraft.findByPk(draft.versus_draft_id);
      if (versusDraft) {
        versusDraft.changed("updatedAt", true);
        await versusDraft.save();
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

module.exports = { setupVersusHandlers, processPickLock };
