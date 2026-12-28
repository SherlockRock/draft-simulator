const crypto = require("crypto");

/**
 * VersusSessionManager manages real-time versus sessions (in-memory).
 * Tracks who is currently connected via active sockets.
 * Reclaim tokens are persisted in the database (VersusParticipant table),
 * not stored here - this is purely for real-time presence.
 */
class VersusSessionManager {
  constructor() {
    // Map: versusDraftId -> session data
    this.sessions = new Map();
  }

  /**
   * Get or create a session for a versus draft
   */
  getSession(versusDraftId) {
    if (!this.sessions.has(versusDraftId)) {
      this.sessions.set(versusDraftId, {
        versusDraftId,
        participants: new Map(), // socketId -> participant data
        roleAssignments: {
          team1_captain: null, // visitorId or null (visitorId = oderId or visitorId)
          team2_captain: null,
        },
      });
    }
    return this.sessions.get(versusDraftId);
  }

  /**
   * Add a participant to the in-memory session (marks them as connected).
   * The reclaim token should be saved to the database separately by the handler;
   * a reclaim passes the token it already wrote.
   */
  addParticipant(
    versusDraftId,
    socket,
    visitorId,
    role,
    participantId = null,
    reclaimToken = crypto.randomBytes(32).toString("hex"),
  ) {
    const session = this.getSession(versusDraftId);

    const participant = {
      socketId: socket.id,
      visitorId,
      role,
      participantId: participantId || crypto.randomUUID(),
      joinedAt: Date.now(),
      lastSeenAt: Date.now(),
      reclaimToken,
    };

    session.participants.set(socket.id, participant);

    // Update role assignments for captains
    if (role === "team1_captain") {
      session.roleAssignments.team1_captain = visitorId;
    } else if (role === "team2_captain") {
      session.roleAssignments.team2_captain = visitorId;
    }

    return participant;
  }

  /**
   * Remove a participant from the in-memory session (marks them as disconnected).
   * Does NOT invalidate their reclaim token - they can still reconnect using it
   * until someone else claims the role.
   */
  removeParticipant(versusDraftId, socketId) {
    const session = this.sessions.get(versusDraftId);
    if (!session) return null;

    const participant = session.participants.get(socketId);
    if (!participant) return null;

    // Clear role assignment for captains
    if (
      participant.role === "team1_captain" &&
      session.roleAssignments.team1_captain === participant.visitorId
    ) {
      session.roleAssignments.team1_captain = null;
    } else if (
      participant.role === "team2_captain" &&
      session.roleAssignments.team2_captain === participant.visitorId
    ) {
      session.roleAssignments.team2_captain = null;
    }

    session.participants.delete(socketId);

    // Clean up empty sessions from memory (DB records persist for reclaim)
    if (session.participants.size === 0) {
      this.sessions.delete(versusDraftId);
    }

    return participant;
  }

  /**
   * Release a role still held by another socket of the same DB participant:
   * the old socket of a client that reconnected (or refreshed) before the
   * server saw it disconnect. Only the holder given `reclaimToken` is
   * released: once a reclaim rotates the token, a second tab presenting the
   * old one (and racing the DB rotation) cannot take the seat back.
   */
  releaseStaleHolder(
    versusDraftId,
    role,
    participantId,
    socketId,
    reclaimToken,
  ) {
    const session = this.sessions.get(versusDraftId);
    if (!session || !participantId) return null;
    for (const p of session.participants.values()) {
      if (
        p.role === role &&
        p.participantId === participantId &&
        p.socketId !== socketId &&
        reclaimToken &&
        p.reclaimToken === reclaimToken
      ) {
        return this.removeParticipant(versusDraftId, p.socketId);
      }
    }
    return null;
  }

  /**
   * Get all participants in a session (currently connected)
   */
  getParticipants(versusDraftId) {
    const session = this.sessions.get(versusDraftId);
    if (!session) return [];

    return Array.from(session.participants.values()).map((p) => ({
      id: p.participantId,
      versus_draft_id: versusDraftId,
      visitorId: p.visitorId,
      role: p.role,
      socketId: p.socketId,
      isConnected: true,
      lastSeenAt: new Date(p.lastSeenAt).toISOString(),
    }));
  }

  /**
   * Check if a role is available
   */
  isRoleAvailable(versusDraftId, role) {
    const session = this.sessions.get(versusDraftId);
    if (!session) return true;

    if (role === "team1_captain") {
      return session.roleAssignments.team1_captain === null;
    } else if (role === "team2_captain") {
      return session.roleAssignments.team2_captain === null;
    }

    // Spectators always available
    return true;
  }

  /**
   * Get available roles for a session (based on current connections)
   */
  getAvailableRoles(versusDraftId) {
    return {
      team1_captain: this.isRoleAvailable(versusDraftId, "team1_captain"),
      team2_captain: this.isRoleAvailable(versusDraftId, "team2_captain"),
      spectator: true,
    };
  }

  /**
   * Update participant's last seen time
   */
  updateLastSeen(versusDraftId, socketId) {
    const session = this.sessions.get(versusDraftId);
    if (!session) return;

    const participant = session.participants.get(socketId);
    if (participant) {
      participant.lastSeenAt = Date.now();
    }
  }

  /**
   * Get participant by socket ID
   */
  getParticipantBySocket(versusDraftId, socketId) {
    const session = this.sessions.get(versusDraftId);
    if (!session) return null;
    return session.participants.get(socketId) || null;
  }
}

module.exports = VersusSessionManager;
