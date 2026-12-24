const {
  Canvas,
  UserCanvas,
  CanvasDraft,
  CanvasGroup,
  CanvasAnnotation,
  CanvasPoolPlacement,
} = require("../models/Canvas");
const Pool = require("../models/Pool");
const Draft = require("../models/Draft");
const VersusDraft = require("../models/VersusDraft");

// The account export reads every child table with its own flat query and
// groups the rows here. One nested findAll with sibling has-many includes
// (drafts, groups, annotations, pools) makes Postgres return their cartesian
// product: a canvas with 600 drafts, 100 groups and 60 annotations came back
// as 3.6M rows and ran the server out of memory. With one query per table the
// row count is the sum of the children, not their product.

function groupBy(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const list = groups.get(row[key]);
    if (list) list.push(row);
    else groups.set(row[key], [row]);
  }
  return groups;
}

async function exportOwnedCanvases(userId) {
  const memberships = await UserCanvas.findAll({
    where: { user_id: userId, permissions: "admin" },
    attributes: ["canvas_id"],
    raw: true,
  });
  const canvasIds = memberships.map((m) => m.canvas_id);
  if (canvasIds.length === 0) return [];

  const onCanvas = { canvas_id: canvasIds };
  // Sequential on purpose: each query is small now, and running them in
  // parallel would hold five pool connections per export.
  const canvasRows = await Canvas.findAll({
    where: { id: canvasIds },
    attributes: ["id", "name", "description", "icon", "createdAt"],
    raw: true,
  });
  const draftRows = await CanvasDraft.findAll({
    where: onCanvas,
    attributes: ["canvas_id", "positionX", "positionY", "group_id"],
    include: [
      {
        model: Draft,
        attributes: ["id", "name", "picks", "lanes"],
        required: true,
      },
    ],
    raw: true,
    nest: true,
  });
  const groupRows = await CanvasGroup.findAll({
    where: onCanvas,
    attributes: [
      "canvas_id",
      "id",
      "name",
      "type",
      "positionX",
      "positionY",
      "parent_group_id",
      "width",
      "height",
      "metadata",
    ],
    raw: true,
  });
  const annotationRows = await CanvasAnnotation.findAll({
    where: onCanvas,
    attributes: [
      "canvas_id",
      "id",
      "positionX",
      "positionY",
      "width",
      "height",
      "text",
      "color",
      "fontSize",
      "manualWidth",
      "manualHeight",
      "group_id",
    ],
    raw: true,
  });
  const poolRows = await CanvasPoolPlacement.findAll({
    where: onCanvas,
    attributes: ["canvas_id", "id", "positionX", "positionY"],
    include: [
      { model: Pool, attributes: ["name", "champions"], required: true },
    ],
    raw: true,
    nest: true,
  });

  const draftsBy = groupBy(draftRows, "canvas_id");
  const groupsBy = groupBy(groupRows, "canvas_id");
  const annotationsBy = groupBy(annotationRows, "canvas_id");
  const poolsBy = groupBy(poolRows, "canvas_id");

  return canvasRows.map((canvas) => ({
    id: canvas.id,
    name: canvas.name,
    description: canvas.description,
    icon: canvas.icon,
    createdAt: canvas.createdAt,
    drafts: (draftsBy.get(canvas.id) ?? []).map((cd) => ({
      id: cd.Draft.id,
      name: cd.Draft.name,
      picks: cd.Draft.picks,
      lanes: cd.Draft.lanes ?? null,
      positionX: cd.positionX,
      positionY: cd.positionY,
      // Card membership. A Card's stored position is relative to whatever
      // this names (ADR-0006), so the two travel together or neither means
      // anything on the way back in.
      group_id: cd.group_id ?? null,
    })),
    groups: (groupsBy.get(canvas.id) ?? []).map((g) => ({
      id: g.id,
      name: g.name,
      type: g.type,
      positionX: g.positionX,
      positionY: g.positionY,
      // Nesting, size and layout. Group coordinates are absolute at every
      // depth (ADR-0006), so `parent_group_id` is the whole of the tree —
      // there is nothing to rebase.
      parent_group_id: g.parent_group_id ?? null,
      width: g.width ?? null,
      height: g.height ?? null,
      metadata: g.metadata ?? {},
    })),
    annotations: (annotationsBy.get(canvas.id) ?? []).map((annotation) => ({
      // The exported id is provenance for D15 dedupe. Import matches it via
      // source_id and never reuses it as the destination primary key.
      id: annotation.id,
      positionX: annotation.positionX,
      positionY: annotation.positionY,
      width: annotation.width,
      height: annotation.height,
      text: annotation.text,
      color: annotation.color,
      fontSize: annotation.fontSize,
      manualWidth: annotation.manualWidth ?? null,
      manualHeight: annotation.manualHeight ?? null,
      // Membership travels with the container-relative position.
      group_id: annotation.group_id ?? null,
    })),
    pools: (poolsBy.get(canvas.id) ?? []).map((placement) => ({
      // The exported id is the PLACEMENT id — the canvas-scoped identity
      // that source_id dedupes on. The Pool row's own id never leaves the
      // server (Task 13).
      id: placement.id,
      name: placement.Pool.name,
      champions: placement.Pool.champions,
      positionX: placement.positionX,
      positionY: placement.positionY,
    })),
  }));
}

async function exportVersusSeries(userId) {
  const seriesRows = await VersusDraft.findAll({
    where: { owner_id: userId },
    attributes: [
      "id",
      "name",
      "length",
      "type",
      "blueTeamName",
      "redTeamName",
      "createdAt",
    ],
    raw: true,
  });
  if (seriesRows.length === 0) return [];

  const draftRows = await Draft.findAll({
    where: { versus_draft_id: seriesRows.map((s) => s.id) },
    attributes: [
      "versus_draft_id",
      "id",
      "name",
      "picks",
      "lanes",
      "seriesIndex",
      "winner",
    ],
    raw: true,
  });
  const draftsBy = groupBy(draftRows, "versus_draft_id");

  return seriesRows.map((vs) => ({
    id: vs.id,
    name: vs.name,
    seriesLength: vs.length,
    draftType: vs.type,
    blueTeamName: vs.blueTeamName,
    redTeamName: vs.redTeamName,
    // VersusDraft has no status column; the old export's `status: undefined`
    // never reached the JSON, so nothing is lost by not reading it.
    createdAt: vs.createdAt,
    drafts: (draftsBy.get(vs.id) ?? []).map((d) => ({
      id: d.id,
      name: d.name,
      picks: d.picks,
      lanes: d.lanes ?? null,
      gameNumber: (d.seriesIndex ?? 0) + 1,
      winner: d.winner,
    })),
  }));
}

module.exports = { exportOwnedCanvases, exportVersusSeries };
