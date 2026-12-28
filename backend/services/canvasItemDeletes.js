// Removing items from a canvas: a Card, a Group (with or without its
// contents), a note or a pool. The single-item DELETE routes and the bulk
// delete both call these. Access checks, the snapshot and the canvasUpdate
// broadcast stay with the caller, so a bulk delete sends one broadcast instead
// of one per item.
//
// Each helper takes the caller's transaction and writes nothing outside it, so
// the caller can bump the canvas version as that transaction's last statement
// (services/canvasVersion): a delete then never commits without a version
// advance. removeDraftsFromCanvas bisects on item errors, so it owns its
// transactions and bumps inside each one itself.
const { Op } = require("sequelize");
const {
  Canvas,
  CanvasDraft,
  CanvasConnection,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../models/Canvas.js");
const Draft = require("../models/Draft.js");
const VersusDraft = require("../models/VersusDraft.js");
const Pool = require("../models/Pool.js");
const { descendantGroupsOf } = require("./canvasTree");
const canvasVersion = require("./canvasVersion");

// Canonical acquisition order for CanvasGroup row locks (design §8.1); the
// same order routes/canvas.js uses for every Group lock.
const GROUP_LOCK_ORDER = [["id", "ASC"]];

/** An expected refusal: `status` and `body` are the single route's response. */
class CanvasItemDeleteError extends Error {
  constructor(status, body) {
    super(body.error || body.message);
    this.name = "CanvasItemDeleteError";
    this.status = status;
    this.body = body;
  }
}

// Removing a canvas card destroys the CanvasDraft join row only. Nothing
// references Drafts.id back, so the Draft itself survives as a row no UI can
// reach. Destroy the ones no card points at any more.
//
// Series games are deliberately skipped: they belong to their series, not to
// the card, and go away with it via the versus_draft_id cascade.
async function destroyUnreferencedDrafts(draftIds, transaction) {
  if (draftIds.length === 0) return 0;

  // The schema allows one draft on several canvases, so losing one card is not
  // proof the draft is unused.
  const remainingCards = await CanvasDraft.findAll({
    where: { draft_id: draftIds },
    attributes: ["draft_id"],
    transaction,
  });
  const stillReferenced = new Set(remainingCards.map((cd) => cd.draft_id));
  const unreferenced = draftIds.filter((id) => !stillReferenced.has(id));
  if (unreferenced.length === 0) return 0;

  return Draft.destroy({
    where: { id: unreferenced, versus_draft_id: null },
    transaction,
  });
}

async function removeDraftFromCanvas({ canvasId, draftId }, transaction) {
  // Find all CanvasDraft records with this draft_id
  const canvasDraftsToCheck = await CanvasDraft.findAll({
    where: { canvas_id: canvasId, draft_id: draftId },
    transaction,
  });

  if (canvasDraftsToCheck.length === 0) {
    throw new CanvasItemDeleteError(404, {
      success: false,
      message: "Canvas draft not found",
    });
  }

  // Find which ones are in series groups vs deletable (ungrouped or custom group)
  const groupIds = canvasDraftsToCheck
    .filter((cd) => cd.group_id)
    .map((cd) => cd.group_id);

  const seriesGroups =
    groupIds.length > 0
      ? await CanvasGroup.findAll({
          where: { id: groupIds, type: "series" },
          transaction,
        })
      : [];

  const seriesGroupIds = new Set(seriesGroups.map((g) => g.id));

  // Find a deletable draft (not in a series group)
  const deletableDraft = canvasDraftsToCheck.find(
    (cd) => !cd.group_id || !seriesGroupIds.has(cd.group_id),
  );

  if (!deletableDraft) {
    throw new CanvasItemDeleteError(403, {
      error:
        "Cannot delete draft that is part of a series group. Remove the entire series instead.",
    });
  }

  // Update connections involving this specific canvas draft
  const allConnections = await CanvasConnection.findAll({
    where: { canvas_id: canvasId },
    transaction,
  });

  for (const conn of allConnections) {
    // Filter out the deleted draft from source and target arrays
    const filteredSources = (conn.source_draft_ids || []).filter(
      (src) => src.draft_id !== draftId,
    );
    const filteredTargets = (conn.target_draft_ids || []).filter(
      (tgt) => tgt.draft_id !== draftId,
    );

    // If either array is empty, delete the connection
    if (filteredSources.length === 0 || filteredTargets.length === 0) {
      await conn.destroy({ transaction });
    } else {
      // Otherwise, update with filtered arrays
      conn.source_draft_ids = filteredSources;
      conn.target_draft_ids = filteredTargets;
      await conn.save({ transaction });
    }
  }

  // Only delete the specific deletable draft, not all with the same draft_id.
  // This destroys the CanvasDraft join row; nothing references Drafts.id back,
  // so the Draft itself used to survive as an unreachable orphan. Destroy it
  // too once no canvas card is left pointing at it. The caller's transaction
  // makes this, the connection trims above and the version bump one commit.
  await deletableDraft.destroy({ transaction });
  await destroyUnreferencedDrafts([draftId], transaction);
}

// unique_draft_canvas guarantees one placement per (draft, canvas). Lock
// cards in the same order as group deletion before reading their membership.
async function deleteCardBatch(canvasId, draftIds, transaction) {
  const cards = await CanvasDraft.findAll({
    where: { canvas_id: canvasId, draft_id: draftIds },
    attributes: ["draft_id", "group_id"],
    order: [["draft_id", "ASC"]],
    lock: true,
    transaction,
    raw: true,
  });
  const groupIds = [...new Set(cards.map((card) => card.group_id).filter(Boolean))];
  const series = groupIds.length
    ? await CanvasGroup.findAll({
        where: { id: groupIds, type: "series" },
        attributes: ["id"],
        transaction,
        raw: true,
      })
    : [];
  const protectedGroups = new Set(series.map((group) => group.id));
  // Postgres accepts alternate casing, braces and optional UUID hyphens.
  // Match those inputs to canonical database IDs but report the original ID.
  const key = (id) => id.toLowerCase().replace(/[{}-]/g, "");
  const byId = new Map(cards.map((card) => [key(card.draft_id), card]));
  const removed = new Set();
  const failed = [];
  for (const id of draftIds) {
    const card = byId.get(key(id));
    if (!card || removed.has(card.draft_id)) {
      failed.push({ kind: "draft", id, status: 404 });
    } else if (protectedGroups.has(card.group_id)) {
      failed.push({ kind: "draft", id, status: 403 });
    } else {
      removed.add(card.draft_id);
    }
  }
  if (!removed.size) return failed;

  const connections = await CanvasConnection.findAll({
    where: { canvas_id: canvasId },
    attributes: ["id", "canvas_id", "source_draft_ids", "target_draft_ids"],
    order: [["id", "ASC"]],
    transaction,
    lock: true,
    raw: true,
  });
  const drop = [];
  const updates = [];
  const keep = (endpoint) => !removed.has(endpoint.draft_id);
  for (const conn of connections) {
    const sources = conn.source_draft_ids.filter(keep);
    const targets = conn.target_draft_ids.filter(keep);
    if (!sources.length || !targets.length) {
      drop.push(conn.id);
    } else if (
      sources.length !== conn.source_draft_ids.length ||
      targets.length !== conn.target_draft_ids.length
    ) {
      updates.push({
        ...conn,
        source_draft_ids: sources,
        target_draft_ids: targets,
        updatedAt: new Date(),
      });
    }
  }
  if (drop.length) {
    await CanvasConnection.destroy({
      where: { canvas_id: canvasId, id: drop },
      transaction,
    });
  }
  if (updates.length) {
    // These rows are locked above. Only write the endpoint arrays and timestamp.
    await CanvasConnection.bulkCreate(updates, {
      updateOnDuplicate: ["source_draft_ids", "target_draft_ids", "updatedAt"],
      returning: false,
      transaction,
    });
  }

  const ids = [...removed];
  await CanvasDraft.destroy({
    where: { canvas_id: canvasId, draft_id: ids },
    transaction,
  });
  await destroyUnreferencedDrafts(ids, transaction);
  return failed;
}

/**
 * Resolves to `{ failed, version }`: the per-item failures, and the newest
 * canvas version a committed sub-batch bumped (null when nothing committed).
 * Each transaction that removes a card bumps the version as its last
 * statement, so no removal commits without a version advance.
 */
async function removeDraftsFromCanvas(canvasId, draftIds) {
  try {
    return await Canvas.sequelize.transaction(async (transaction) => {
      const failed = await deleteCardBatch(canvasId, draftIds, transaction);
      const version =
        failed.length < draftIds.length
          ? await canvasVersion.bumpCanvasVersion(canvasId, transaction)
          : null;
      return { failed, version };
    });
  } catch (error) {
    // Isolate item-specific SQL errors after rollback. Never replay a lost
    // connection or an ambiguous commit, or fan out a database outage.
    const code = error.original?.code;
    if (draftIds.length > 1 && /^(22|23|P0001)/.test(code)) {
      const mid = Math.floor(draftIds.length / 2);
      const left = await removeDraftsFromCanvas(canvasId, draftIds.slice(0, mid));
      const right = await removeDraftsFromCanvas(canvasId, draftIds.slice(mid));
      return {
        failed: [...left.failed, ...right.failed],
        version: newerVersion(left.version, right.version),
      };
    }
    console.error("Bulk delete: failed to remove cards", code || error.name);
    return {
      failed: draftIds.map((id) => ({ kind: "draft", id, status: 500 })),
      version: null,
    };
  }
}

/** The newer of two versions, either of which may be null. */
function newerVersion(a, b) {
  if (a === null || a === undefined) return b ?? null;
  if (b === null || b === undefined) return a;
  return Math.max(a, b);
}

async function removeGroupFromCanvas({ canvasId, groupId, keepDrafts }, t) {
  // This delete can change Group ancestry, so lock the canvas's Groups as one
  // sorted set. The target is resolved from this locked snapshot rather than
  // by the former unlocked findOne.
  const lockedGroups = await CanvasGroup.findAll({
    where: { canvas_id: canvasId },
    order: GROUP_LOCK_ORDER,
    lock: true,
    transaction: t,
  });
  const group = lockedGroups.find((row) => row.id === groupId);

  if (!group) {
    throw new CanvasItemDeleteError(404, { error: "Group not found" });
  }

  // The Groups this delete removes. Remove-group-only takes the Group alone
  // and promotes its children below. Remove-with-contents takes the whole
  // subtree (design §8.2, decision 10): every nested Group, Series included,
  // with all of their Cards, notes and connection endpoints.
  const removedGroups = keepDrafts
    ? [group]
    : [group, ...descendantGroupsOf({ groups: lockedGroups }, groupId)];
  const removedGroupIds = removedGroups.map((g) => g.id);
  const removedGroupIdSet = new Set(removedGroupIds);

  // Get draft IDs in the removed Groups
  const groupDrafts = await CanvasDraft.findAll({
    where: { group_id: removedGroupIds, canvas_id: canvasId },
    order: [["draft_id", "ASC"]],
    lock: true,
    transaction: t,
  });
  const draftIdsToRemove = new Set(groupDrafts.map((d) => d.draft_id));

  // Annotations are leaf contents. Lock them after Cards, in ascending id
  // order, before the first write.
  const groupAnnotations = await CanvasAnnotation.findAll({
    where: { group_id: removedGroupIds, canvas_id: canvasId },
    order: [["id", "ASC"]],
    lock: true,
    transaction: t,
  });
  const annotationIdsToRemove = new Set(groupAnnotations.map((a) => a.id));

  // The removed Groups are going away either way, so their backing series
  // would describe nothing. Load them now while the links still exist. Only
  // manual series are ours to delete — a live one is a real drafting session.
  const backingSeriesIds = removedGroups
    .map((g) => g.versus_draft_id)
    .filter(Boolean);
  const manualSeries =
    backingSeriesIds.length > 0
      ? await VersusDraft.findAll({
          where: { id: backingSeriesIds, origin: "manual" },
          order: [["id", "ASC"]],
          transaction: t,
        })
      : [];
  // A manual series can also sit on another canvas (import/series). Its
  // destroy cascades through the game Drafts to every canvas's Cards, so on
  // remove-with-contents a series another Group still shows is kept: this
  // canvas's Cards go, the other canvas keeps its series intact.
  const sharedSeriesIds =
    !keepDrafts && manualSeries.length > 0
      ? new Set(
          (
            await CanvasGroup.findAll({
              where: {
                versus_draft_id: manualSeries.map((s) => s.id),
                id: { [Op.notIn]: removedGroupIds },
              },
              attributes: ["versus_draft_id"],
              transaction: t,
            })
          ).map((g) => g.versus_draft_id),
        )
      : new Set();
  const backingSeriesList = manualSeries.filter(
    (s) => !sharedSeriesIds.has(s.id),
  );
  // keepDrafts removes only `group`, so the list is its series or empty.
  const backingSeries = keepDrafts ? (backingSeriesList[0] ?? null) : null;

  // Read every connection before writes begin. The same snapshot is used to
  // trim both Card endpoints and the deleted Group endpoint.
  const allConnections = await CanvasConnection.findAll({
    where: { canvas_id: canvasId },
    transaction: t,
  });

  // keepDrafts also needs the series membership validated before writes.
  const seriesDrafts =
    keepDrafts && backingSeries
      ? await Draft.findAll({
          where: { versus_draft_id: backingSeries.id },
          attributes: ["id"],
          transaction: t,
        })
      : [];

  if (keepDrafts) {
    // Convert positions to absolute and ungroup
    for (const draft of groupDrafts) {
      await draft.update(
        {
          positionX: group.positionX + draft.positionX,
          positionY: group.positionY + draft.positionY,
          group_id: null,
        },
        { transaction: t },
      );
    }

    for (const annotation of groupAnnotations) {
      await annotation.update(
        {
          positionX: group.positionX + annotation.positionX,
          positionY: group.positionY + annotation.positionY,
          group_id: null,
        },
        { transaction: t },
      );
    }

    // These cards stay on the canvas, so their Drafts must stop pointing at
    // the series before we destroy it — versus_draft_id cascades, and would
    // delete the very drafts keepDrafts exists to preserve. Mirrors how the
    // series-creation path releases drafts it does not convert.
    if (backingSeries) {
      const seriesDraftIds = seriesDrafts.map((d) => d.id);

      if (seriesDraftIds.length > 0) {
        await Draft.update(
          { versus_draft_id: null, seriesIndex: null },
          { where: { id: seriesDraftIds }, transaction: t },
        );
        await CanvasDraft.update(
          { source_type: "canvas" },
          { where: { draft_id: seriesDraftIds }, transaction: t },
        );
      }
    }
  } else {
    // Delete all CanvasDrafts in the removed Groups
    await CanvasDraft.destroy({
      where: { group_id: removedGroupIds, canvas_id: canvasId },
      transaction: t,
    });

    // Cards a series does not own (drafts left loose inside the group) have
    // no other owner, so destroying the join rows alone would strand them.
    await destroyUnreferencedDrafts([...draftIdsToRemove], t);

    // Annotation children must be gone before the Group FK target.
    await CanvasAnnotation.destroy({
      where: { group_id: removedGroupIds, canvas_id: canvasId },
      transaction: t,
    });
  }

  // Clean up endpoints from one pre-write snapshot. On remove-with-contents,
  // Card endpoints and the Group endpoint are trimmed together.
  for (const conn of allConnections) {
    const filteredSources = (conn.source_draft_ids || []).filter(
      (src) =>
        !(!keepDrafts && draftIdsToRemove.has(src.draft_id)) &&
        !(
          !keepDrafts &&
          src.type === "annotation" &&
          annotationIdsToRemove.has(src.annotation_id)
        ) &&
        !(src.type === "group" && removedGroupIdSet.has(src.group_id)),
    );
    const filteredTargets = (conn.target_draft_ids || []).filter(
      (tgt) =>
        !(!keepDrafts && draftIdsToRemove.has(tgt.draft_id)) &&
        !(
          !keepDrafts &&
          tgt.type === "annotation" &&
          annotationIdsToRemove.has(tgt.annotation_id)
        ) &&
        !(tgt.type === "group" && removedGroupIdSet.has(tgt.group_id)),
    );

    if (filteredSources.length === 0 || filteredTargets.length === 0) {
      await conn.destroy({ transaction: t });
    } else if (
      filteredSources.length !== conn.source_draft_ids.length ||
      filteredTargets.length !== conn.target_draft_ids.length
    ) {
      conn.source_draft_ids = filteredSources;
      conn.target_draft_ids = filteredTargets;
      conn.changed("source_draft_ids", true);
      conn.changed("target_draft_ids", true);
      await conn.save({ transaction: t });
    }
  }

  if (keepDrafts) {
    // Promote direct child Groups before the destroy (design §8.2.0, plan
    // A2). `parent_group_id` is declared with no `onDelete`, so Postgres
    // applies NO ACTION: without this, deleting a container that holds a
    // Group is a 500 and the container becomes undeletable. Groups store
    // absolute world coordinates at every depth (ADR-0006), so a promotion
    // writes no position.
    await CanvasGroup.update(
      { parent_group_id: group.parent_group_id ?? null },
      {
        where: { parent_group_id: groupId, canvas_id: canvasId },
        transaction: t,
      },
    );

    await group.destroy({ transaction: t });
  } else {
    // The whole subtree in ONE statement: NO ACTION checks the parent FK at
    // statement end, when every child row is gone too. A top-down loop of
    // single destroys would trip it on the first parent (design §8.2.0).
    await CanvasGroup.destroy({
      where: { id: removedGroupIds, canvas_id: canvasId },
      transaction: t,
    });
  }

  // Then the manual series only the removed Groups referenced. On the
  // delete-drafts path this also cascades away the game Drafts the join-row
  // deletion left behind.
  for (const series of backingSeriesList) {
    await series.destroy({ transaction: t });
  }
}

async function removeAnnotationFromCanvas({ canvasId, annotationId }, transaction) {
  const annotation = await CanvasAnnotation.findOne({
    where: { id: annotationId, canvas_id: canvasId },
    transaction,
  });
  if (!annotation) {
    throw new CanvasItemDeleteError(404, { error: "Annotation not found" });
  }

  // Trim endpoints pointing at this note, from one pre-write snapshot, and
  // destroy any connection left with an empty side — the same rule the draft
  // delete applies (canvas.js:1297). Before annotations could be endpoints
  // this route correctly did nothing here.
  const allConnections = await CanvasConnection.findAll({
    where: { canvas_id: canvasId },
    transaction,
  });
  for (const connection of allConnections) {
    const isThisNote = (endpoint) =>
      endpoint.type === "annotation" && endpoint.annotation_id === annotationId;
    const filteredSources = (connection.source_draft_ids || []).filter(
      (source) => !isThisNote(source),
    );
    const filteredTargets = (connection.target_draft_ids || []).filter(
      (target) => !isThisNote(target),
    );

    if (filteredSources.length === 0 || filteredTargets.length === 0) {
      await connection.destroy({ transaction });
    } else if (
      filteredSources.length !== connection.source_draft_ids.length ||
      filteredTargets.length !== connection.target_draft_ids.length
    ) {
      connection.source_draft_ids = filteredSources;
      connection.target_draft_ids = filteredTargets;
      connection.changed("source_draft_ids", true);
      connection.changed("target_draft_ids", true);
      await connection.save({ transaction });
    }
  }

  await annotation.destroy({ transaction });
}

async function removePoolFromCanvas({ canvasId, placementId }, transaction) {
  const placement = await CanvasPoolPlacement.findOne({
    where: { id: placementId, canvas_id: canvasId },
    include: [{ model: Pool }],
    transaction,
  });
  if (!placement) {
    throw new CanvasItemDeleteError(404, { error: "Pool not found" });
  }

  // The Pool row is the unit of deletion (design §1.4); the placement dies
  // by CASCADE.
  await placement.Pool.destroy({ transaction });
}

module.exports = {
  CanvasItemDeleteError,
  destroyUnreferencedDrafts,
  removeDraftFromCanvas,
  removeDraftsFromCanvas,
  removeGroupFromCanvas,
  removeAnnotationFromCanvas,
  removePoolFromCanvas,
};
