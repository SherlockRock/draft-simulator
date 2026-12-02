const { CanvasMutationError } = require("../services/canvasMutations");

function getSocketActor(socket) {
  return {
    userId: socket.user?.dataValues?.id ?? socket.user?.id ?? null,
    socketId: socket.id,
  };
}

// Thin socket adapters over the Canvas Mutation Gate: build the actor, map
// the wire payload onto a gate call, and translate typed gate errors into a
// canvasMutationError event. All authorization, validation, persistence and
// broadcasting lives in the gate — adapters deliberately get no `io`.
function setupCanvasHandlers(socket, gate, wrapSocketHandler) {
  wrapSocketHandler(socket, "updateDraftPicks", async (data, acknowledge) => {
    // This protocol requires a callback: never save a mutation whose caller
    // cannot receive its outcome. Legacy newDraft remains available below.
    if (typeof acknowledge !== "function") return;
    try {
      const draft = await gate.applyDraftPickMutation({
        ...data,
        actor: getSocketActor(socket),
      });
      acknowledge({ ok: true, mutationId: data.mutationId, draft });
    } catch (error) {
      const expected = error instanceof CanvasMutationError;
      if (!expected)
        console.error("Unexpected error in updateDraftPicks handler:", error);
      acknowledge({
        ok: false,
        mutationId: data?.mutationId ?? "",
        code: expected ? error.code : "SAVE_FAILED",
        message: expected
          ? error.message
          : "Could not save pick changes. Please retry.",
        ...(error.draft ? { draft: error.draft } : {}),
      });
    }
  });

  const handle = (event, run) => {
    wrapSocketHandler(socket, event, async (data) => {
      try {
        await run(data || {}, getSocketActor(socket));
      } catch (err) {
        if (err instanceof CanvasMutationError) {
          socket.emit("canvasMutationError", {
            event,
            code: err.code,
            message: err.message,
          });
        } else {
          console.error(`Unexpected error in ${event} handler:`, err);
        }
      }
    });
  };

  handle("newDraft", (data, actor) =>
    gate.applyDraftPicks({ actor, draftId: data.id, picks: data.picks }),
  );

  handle("canvasObjectMove", (data, actor) =>
    gate.relayObjectMove({
      actor,
      canvasId: data.canvasId,
      draftId: data.draftId,
      positionX: data.positionX,
      positionY: data.positionY,
    }),
  );

  handle("annotationMove", (data, actor) =>
    gate.relayAnnotationMove({
      actor,
      canvasId: data.canvasId,
      annotationId: data.annotationId,
      positionX: data.positionX,
      positionY: data.positionY,
    }),
  );

  handle("annotationResize", (data, actor) =>
    gate.relayAnnotationResize({
      actor,
      canvasId: data.canvasId,
      annotationId: data.annotationId,
      positionX: data.positionX,
      width: data.width,
      height: data.height,
    }),
  );

  handle("vertexMove", (data, actor) =>
    gate.relayVertexMove({
      actor,
      canvasId: data.canvasId,
      connectionId: data.connectionId,
      vertexId: data.vertexId,
      x: data.x,
      y: data.y,
    }),
  );

  handle("groupMove", (data, actor) =>
    gate.relayGroupMove({
      actor,
      canvasId: data.canvasId,
      groupId: data.groupId,
      positionX: data.positionX,
      positionY: data.positionY,
    }),
  );

  handle("selectionMove", (data, actor) =>
    gate.relaySelectionMove({
      actor,
      canvasId: data.canvasId,
      drafts: data.drafts,
      groups: data.groups,
      annotations: data.annotations,
      pools: data.pools,
    }),
  );

  handle("groupResize", (data, actor) =>
    gate.relayGroupResize({
      actor,
      canvasId: data.canvasId,
      groupId: data.groupId,
      width: data.width,
      height: data.height,
      positionX: data.positionX,
    }),
  );

  handle("poolAddChampion", (data, actor) =>
    gate.applyPoolAddChampion({
      actor,
      canvasId: data.canvasId,
      placementId: data.placementId,
      role: data.role,
      championId: data.championId,
    }),
  );

  handle("poolRemoveChampion", (data, actor) =>
    gate.applyPoolRemoveChampion({
      actor,
      canvasId: data.canvasId,
      placementId: data.placementId,
      role: data.role,
      championId: data.championId,
    }),
  );

  handle("poolReorderRole", (data, actor) =>
    gate.applyPoolReorderRole({
      actor,
      canvasId: data.canvasId,
      placementId: data.placementId,
      role: data.role,
      championIds: data.championIds,
    }),
  );

  handle("poolReplace", (data, actor) =>
    gate.applyPoolReplace({
      actor,
      canvasId: data.canvasId,
      placementId: data.placementId,
      champions: data.champions,
    }),
  );

  handle("poolMove", (data, actor) =>
    gate.relayPoolMove({
      actor,
      canvasId: data.canvasId,
      placementId: data.placementId,
      positionX: data.positionX,
      positionY: data.positionY,
    }),
  );
}

module.exports = { setupCanvasHandlers };
