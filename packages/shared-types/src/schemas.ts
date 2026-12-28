import { z } from "zod";
import { DraftLanesSchema, ImportedDraftLanesSchema } from "./lanes.js";

// =============================================================================
// Base/Shared Schemas
// =============================================================================

export const SuccessSchema = z.object({
  success: z.boolean(),
});

export const DedupeStrategySchema = z.enum(["skip", "rename", "overwrite"]);

export const ViewportSchema = z.object({
  x: z.number(),
  y: z.number(),
  zoom: z.number(),
});

export const AnchorTypeSchema = z.enum(["top", "bottom", "left", "right"]);
export const CardLayoutSchema = z.enum([
  "vertical",
  "horizontal",
  "wide",
  "wide-draft-order",
  "compact",
  "draft-order",
]);

// =============================================================================
// Draft Schemas
// =============================================================================

export const DraftSchema = z.object({
  id: z.string(),
  name: z.string(),
  public: z.boolean(),
  picks: z.array(z.string()),
  lanes: DraftLanesSchema.nullable().optional().catch(null),
  picksVersion: z.number().int().nonnegative().optional(),
  owner_id: z.string().nullable(),
  type: z.enum(["canvas", "versus"]),
  versus_draft_id: z.string().nullable().optional(),
  seriesIndex: z.number().nullable().optional(),
  completed: z.boolean().optional(),
  completedAt: z.string().nullable().optional(),
  winner: z.enum(["blue", "red"]).nullable().optional(),
  firstPick: z.enum(["blue", "red"]),
  blueSideTeam: z.union([z.literal(1), z.literal(2)]),
  description: z.string().optional(),
  icon: z.string().optional(),
  is_locked: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

export const CanvasDraftInnerSchema = z.object({
  name: z.string(),
  id: z.string(),
  picks: z.array(z.string()),
  lanes: DraftLanesSchema.nullable().optional().catch(null),
  picksVersion: z.number().int().nonnegative().optional(),
  type: z.enum(["canvas", "versus"]),
  versus_draft_id: z.string().nullable().optional(),
  seriesIndex: z.number().nullable().optional(),
  completed: z.boolean().optional(),
  winner: z.enum(["blue", "red"]).nullable().optional(),
  firstPick: z.enum(["blue", "red"]).optional(),
  blueSideTeam: z.union([z.literal(1), z.literal(2)]).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  // When the game was actually played (esclub match start, else series
  // start; a live versus game's finish). Null/absent: the card's canvas date
  // stands in. Sent only by the canvas snapshot and GET /canvas/:id.
  playedAt: z.string().nullable().optional(),
  // "Changed since your last visit": the last content edit and its author
  // (null author with a time = league sync).
  last_edited_at: z.string().nullable().optional(),
  last_edited_by: z.string().nullable().optional(),
});

export const CanvasDraftSchema = z.object({
  // Stable wire identity for a Card. Required: clients key their reconcile on
  // it, and a missing value would silently key every Card on `undefined` —
  // worse than the positional reconcile it replaces.
  draft_id: z.string(),
  positionX: z.number(),
  positionY: z.number(),
  is_locked: z.boolean().optional(),
  group_id: z.string().nullable().optional(),
  source_type: z.enum(["canvas", "versus"]).optional(),
  team1Name: z.string().nullable().optional(),
  team2Name: z.string().nullable().optional(),
  Draft: CanvasDraftInnerSchema,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  // Who put this card on the canvas (null: unknown / system).
  added_by: z.string().nullable().optional(),
});

// =============================================================================
// Canvas Group Schemas
// =============================================================================

export const DraftModeSchema = z.enum(["standard", "fearless", "ironman"]);

// What a group's drafts represent. Absent = untagged. `scrim` and `official`
// count toward a team's canvas search record; `scratch` and absent do not.
// See docs/designs/canvas-game-classification-design.md (D1).
export const GameTypeSchema = z.enum(["scrim", "official", "scratch"]);

export const CanvasGroupMetadataSchema = z.object({
  blueTeamName: z.string().optional(),
  redTeamName: z.string().optional(),
  length: z.number().optional(),
  competitive: z.boolean().optional(),
  seriesType: z.string().optional(),
  origin: z.enum(["live", "manual"]).optional(),
  disabledChampions: z.array(z.string()).optional(),
  draftMode: DraftModeSchema.optional(),
  layout: z.enum(["free", "grid"]).optional(),
  gridCols: z.number().int().min(1).optional(),
  // The MINIMUM number of rows the grid presents, absent meaning one. It is a
  // floor and not a count: content that needs more rows still gets them, and
  // the container is sized to whichever is larger. Without it an empty grid
  // container is header-plus-padding tall no matter how it was configured.
  gridRows: z.number().int().min(1).optional(),
  rowLabels: z.array(z.string()).optional(),
  colLabels: z.array(z.string()).optional(),
  // The size the user last set by HAND-resizing this container; absent means
  // they never have. Design §6: "manual resize sets a floor >= the auto-widen
  // floor; never narrower." The stored `width`/`height` stay the rendered size
  // and are re-derived on every sizing path as max(manual floor, content) —
  // which is what lets a container SHRINK when its contents leave. Without a
  // stored floor the only available rule is max(current, content), and that
  // can never shrink (the ratchet 5a-0 removes).
  manualWidth: z.number().optional(),
  manualHeight: z.number().optional(),
  // `.catch(undefined)` is load-bearing (design §5): the whole canvas payload is
  // parsed through CanvasResponseSchema (actions.ts) and apiClient throws a
  // ValidationError on failure, so one unexpected string would take down the
  // entire canvas load. Degrading to untagged is the safe direction — an unknown
  // value can never inflate a team's record.
  gameType: GameTypeSchema.optional().catch(undefined),
});

// Write-side shape for group metadata updates. It differs from the read schema
// deliberately: `null` means "delete this key" (design D3's clear protocol),
// because the update is a shallow merge over a JSON-serialized payload and an
// `undefined` simply drops out of the request. The backend strips the null
// before saving, so stored metadata stays enum-or-absent.
//
// `draftMode` joined `gameType` as clearable when the settings dialog stopped
// offering draft mode for custom groups: a custom group that already stored
// `fearless` has to be able to stop restricting, and only an explicit null can
// say so through a shallow merge.
export const CanvasGroupMetadataUpdateSchema = CanvasGroupMetadataSchema.omit({
  gameType: true,
  draftMode: true,
})
  .partial()
  .extend({
    gameType: GameTypeSchema.nullable().optional(),
    draftMode: DraftModeSchema.nullable().optional(),
  });

// =============================================================================
// Scout Regions (for team roster management)
// =============================================================================

// Scout-supported Riot platform regions. Single source of truth shared by the
// scout view dropdown and Team.region validation.
export const SCOUT_REGIONS = [
  "na1",
  "euw1",
  "eun1",
  "kr",
  "br1",
  "oc1",
] as const;
export const ScoutRegionSchema = z.enum(SCOUT_REGIONS);
export type ScoutRegion = z.infer<typeof ScoutRegionSchema>;

export const SCOUT_REGION_OPTIONS: { value: ScoutRegion; label: string }[] = [
  { value: "na1", label: "NA" },
  { value: "euw1", label: "EUW" },
  { value: "eun1", label: "EUNE" },
  { value: "kr", label: "KR" },
  { value: "br1", label: "BR" },
  { value: "oc1", label: "OCE" },
];

// =============================================================================
// Team Schemas (Canvas Team entity — user-owned, global across their canvases)
// =============================================================================

export const TeamPlayerSchema = z.object({
  id: z.string(),
  team_id: z.string(),
  role: z.enum(["top", "jungle", "mid", "adc", "support"]).nullable(),
  gameName: z.string(),
  tagLine: z.string(),
  ordinal: z.number().int(),
});
export type TeamPlayer = z.infer<typeof TeamPlayerSchema>;

export const TeamSchema = z.object({
  id: z.string(),
  // Null for imported (tournament) teams, which have no owning user.
  owner_id: z.string().nullable(),
  name: z.string(),
  // Deliberately z.string(), NOT ScoutRegionSchema: a read schema should not
  // throw on unexpected DB data. Writes are validated against ScoutRegionSchema
  // (payloads) and isValidRegion (backend); StyledSelect only offers valid
  // options, so the frontend cannot emit an out-of-set region.
  region: z.string(),
  tournament_id: z.string().nullable().optional(),
  // z.string(), not an enum: a read schema must not break on a future source.
  source: z.string().optional(),
  // external_id / external_org_id are import bookkeeping the client never
  // reads in T1, so they are not modelled (zod strips unknown keys).
  acronym: z.string().nullable().optional(),
  // JSONB column; tolerant of missing or null keys (unknown keys are
  // stripped): Team1/Team2 ride in the canvas payload, so a strict shape here
  // would fail a whole canvas load on one odd colour.
  colors: z
    .object({
      primary: z.string().nullable().optional(),
      secondary: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  archived_at: z.string().nullable().optional(),
  // Sequelize sends null for a missing belongsTo.
  Tournament: z
    .object({ id: z.string(), name: z.string(), source: z.string() })
    .nullable()
    .optional(),
  // Present on GET /api/teams rows (required there: see TeamListRowSchema);
  // absent when a team rides inside a canvas payload.
  canEditRoster: z.boolean().optional(),
  TeamPlayers: z.array(TeamPlayerSchema).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type Team = z.infer<typeof TeamSchema>;

// A row of GET /api/teams: the server always computes canEditRoster.
export const TeamListRowSchema = TeamSchema.extend({
  canEditRoster: z.boolean(),
});
export type TeamListRow = z.infer<typeof TeamListRowSchema>;

// GET /api/teams/manage (the Teams page). Series groups linking a team on
// canvases the caller is a member of, split by game type (an untagged series
// is a scrim); `total` also counts untyped groups.
export const TeamUseCountsSchema = z.object({
  official: z.number().int(),
  scrim: z.number().int(),
  scratch: z.number().int(),
  total: z.number().int(),
});
export type TeamUseCounts = z.infer<typeof TeamUseCountsSchema>;

// A tournament the caller has a UserTournaments row for; archived_at is the
// caller's own. source and region are plain strings: a read schema must
// tolerate values the client doesn't know yet.
export const ManagedTournamentSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  region: z.string(),
  archived_at: z.string().nullable(),
});
export type ManagedTournament = z.infer<typeof ManagedTournamentSchema>;

export const ManagedTeamRowSchema = TeamListRowSchema.extend({
  useCounts: TeamUseCountsSchema,
  // Shared esclub mirror record; null for teams outside an imported league.
  leagueRecord: z.object({
    series: z.object({ won: z.number().int().nonnegative(), lost: z.number().int().nonnegative() }),
    games: z.object({ won: z.number().int().nonnegative(), lost: z.number().int().nonnegative() }),
  }).nullable(),
  canArchive: z.boolean(),
  canDelete: z.boolean(),
});
export type ManagedTeamRow = z.infer<typeof ManagedTeamRowSchema>;

export const TeamsManageResponseSchema = z.object({
  tournaments: z.array(ManagedTournamentSchema),
  teams: z.array(ManagedTeamRowSchema),
});
export type TeamsManageResponse = z.infer<typeof TeamsManageResponseSchema>;

// POST /api/teams/bulk and PUT /api/teams/tournaments/:id/archive replies.
export const BulkTeamActionSchema = z.enum(["archive", "restore", "delete"]);
export type BulkTeamAction = z.infer<typeof BulkTeamActionSchema>;

export const BulkTeamsResponseSchema = z.object({
  action: BulkTeamActionSchema,
  ids: z.array(z.string()),
});
export type BulkTeamsResponse = z.infer<typeof BulkTeamsResponseSchema>;

export const TournamentArchiveResponseSchema = z.object({
  tournament_id: z.string(),
  archived_at: z.string().nullable(),
});
export type TournamentArchiveResponse = z.infer<
  typeof TournamentArchiveResponseSchema
>;

export const CreateTeamPayloadSchema = z.object({
  name: z.string().min(1).max(120),
});
export type CreateTeamPayload = z.infer<typeof CreateTeamPayloadSchema>;

export const UpdateTeamPayloadSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    region: ScoutRegionSchema.optional(),
  })
  .refine((v) => v.name !== undefined || v.region !== undefined, {
    message: "At least one of name or region must be provided",
  });
export type UpdateTeamPayload = z.infer<typeof UpdateTeamPayloadSchema>;

// One roster row as sent from the client, in display order (role slots first,
// then bench). The server assigns `ordinal` by array index, so the client never
// sends it — this makes the UNIQUE(team_id, ordinal) constraint unviolatable by
// construction. `role` is null for bench players.
export const RosterInputSchema = z.object({
  role: z.enum(["top", "jungle", "mid", "adc", "support"]).nullable(),
  gameName: z.string().min(1).max(64),
  tagLine: z.string().min(1).max(16),
});
export type RosterInput = z.infer<typeof RosterInputSchema>;

// Region is folded into the roster save so region + roster persist in ONE
// transaction (no partial-write window between two requests).
export const UpdateTeamRosterPayloadSchema = z.object({
  region: ScoutRegionSchema.optional(),
  players: z.array(RosterInputSchema).max(10),
});
export type UpdateTeamRosterPayload = z.infer<
  typeof UpdateTeamRosterPayloadSchema
>;

// A series group sent from the league mirror (S3 D8): where it came from, for
// the group header and "Refresh from league". Null (or absent) on every other
// group, and after the mirror is purged. Public data only.
export const LeagueImportSchema = z.object({
  leagueSeriesId: z.string(),
  tournamentId: z.string(),
  stageName: z.string().nullable(),
  startsAt: z.string().nullable(),
  status: z.enum(["upcoming", "in_progress", "finished"]),
  complete: z.boolean(),
  esclubUrl: z.string(),
});
export type LeagueImport = z.infer<typeof LeagueImportSchema>;

// Why a league send skipped a series (S3 D3, D11). The wire value is read as a
// plain string so a reason added later can't fail a send that did create
// groups; the client words the known ones.
export const LEAGUE_SEND_SKIP_REASONS = [
  "not-found",
  "no-teams",
  "no-games",
  "upcoming",
  "unsupported-length",
  "not-linkable",
] as const;
export type LeagueSendSkipReason = (typeof LEAGUE_SEND_SKIP_REASONS)[number];

const LeagueSendPlacedSchema = z.object({
  leagueSeriesId: z.string(),
  groupId: z.string(),
});

// POST /api/canvas/:canvasId/import/league-series (S3 D5).
export const LeagueSendResponseSchema = z.object({
  created: z.array(LeagueSendPlacedSchema),
  existing: z.array(LeagueSendPlacedSchema),
  skipped: z.array(
    z.object({ leagueSeriesId: z.string(), reason: z.string() }),
  ),
});
export type LeagueSendResponse = z.infer<typeof LeagueSendResponseSchema>;

// POST /api/canvas/:canvasId/group/:groupId/league-refresh (S3 D6). status
// is a plain string, as every esclub read schema's.
export const LeagueRefreshResponseSchema = z.object({
  added: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  series: z.object({ status: z.string(), complete: z.boolean() }),
});
export type LeagueRefreshResponse = z.infer<typeof LeagueRefreshResponseSchema>;

export const CanvasGroupSchema = z.object({
  id: z.string(),
  canvas_id: z.string(),
  name: z.string(),
  type: z.enum(["series", "custom"]),
  positionX: z.number(),
  positionY: z.number(),
  width: z.number().nullable().optional(),
  height: z.number().nullable().optional(),
  versus_draft_id: z.string().nullable().optional(),
  team1_id: z.string().nullable().optional(),
  team2_id: z.string().nullable().optional(),
  Team1: TeamSchema.nullable().optional(),
  Team2: TeamSchema.nullable().optional(),
  // .catch(null): one bad value must not fail the whole canvas load (as gameType).
  LeagueImport: LeagueImportSchema.nullable().optional().catch(null),
  parent_group_id: z.string().nullable().optional(),
  metadata: CanvasGroupMetadataSchema,
  isInProgress: z.boolean().optional(),
  CanvasDrafts: z.array(CanvasDraftSchema).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

// =============================================================================
// Canvas Annotation Schemas
// =============================================================================

/**
 * `none` is a real palette entry, not the absence of one: it means transparent
 * and borderless, which is how a bare champion icon renders without note
 * chrome (design D6). Folding the frame into the colour avoids a separate
 * `showFrame` flag and the "the note transforms when you delete the last word"
 * surprise that inferring the frame from content would cause.
 */
export const AnnotationColorSchema = z.enum([
  "none",
  "slate",
  "purple",
  "teal",
  "amber",
  "crimson",
  "emerald",
]);

/**
 * Four presets, because this is the difference between annotating and
 * LABELLING (design D6): a region header like "PLAYOFFS PREP" must stay legible
 * at low zoom, and without this the only way to make one is to make the box
 * huge, which fights the grid. The px values live frontend-side in
 * `utils/annotationStyle.ts` — this enum is the wire contract only.
 */
export const AnnotationFontSizeSchema = z.enum(["sm", "md", "lg", "xl"]);

/**
 * A first-class canvas item (design D1): its own id, world coordinates, a
 * nullable `group_id`, its own selection and drag path — never parented to a
 * Card.
 *
 * `positionX`/`positionY` are container-relative when `group_id` is set and
 * absolute world otherwise, exactly like a Card (ADR-0006).
 *
 * `width`/`height` are STORED and user-resizable (design D5). The layout engine
 * reads them and never derives them; only a user action (typing, changing
 * `fontSize`, dragging a handle) may measure rendered content and commit a new
 * stored height. Inside a grid Group the size is snapped at RENDER, never at
 * commit (D5a), so drag-in then drag-out is a lossless round trip.
 *
 * An annotation is a LEAF: it contains nothing, so it is cycle-free and
 * behaves exactly like a Card for every topology question.
 */
export const CanvasAnnotationSchema = z.object({
  id: z.string(),
  canvas_id: z.string(),
  group_id: z.string().nullable().optional(),
  positionX: z.number(),
  positionY: z.number(),
  width: z.number(),
  height: z.number(),
  /**
   * The size the user last set BY HAND, null where they never have.
   *
   * ⚠️ `width`/`height` cannot answer this and the first draft of this plan
   * wrongly assumed they could. Auto-fit WRITES `height`, so using it as its own
   * floor makes the floor ratchet: grow a note to 400px and 400 becomes the
   * floor, so deleting text can never shrink it — exactly the failure D7 exists
   * to prevent. Same conflation `manualFloorOf` (gridLayout.ts) exists to avoid
   * for Groups, which is why D7 says "reusing the manualWidth/manualHeight floor
   * semantics Groups already have".
   *
   * Written ONLY by the resize-handle commit. Never by auto-fit.
   */
  manualWidth: z.number().nullable().optional(),
  manualHeight: z.number().nullable().optional(),
  text: z.string(),
  color: AnnotationColorSchema,
  fontSize: AnnotationFontSizeSchema,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

/**
 * The annotation sibling of `DraftPositionUpdateSchema` for the `annotations[]`
 * array on `PUT /:canvasId/draft-positions`.
 *
 * A grid reflow produces Card and annotation moves TOGETHER; splitting them
 * across two endpoints would make one drag two non-atomic transactions
 * (design §3). `group_id` is tri-state on key PRESENCE, matching the Card
 * array: absent leaves membership alone, `null` ungroups, a string moves it.
 */
export const AnnotationPositionUpdateSchema = z.object({
  id: z.string(),
  positionX: z.number(),
  positionY: z.number(),
  group_id: z.string().nullable().optional(),
});

/**
 * The live-drag relay's wire shape — the twin of `CanvasObjectMovedSchema`
 * (design D14). Without it a note teleports on commit while Cards glide, and
 * under D2's obligation a drag path that does not broadcast is a special-cased
 * drag path.
 */
export const AnnotationMovedSchema = z.object({
  annotationId: z.string(),
  positionX: z.number(),
  positionY: z.number(),
});

/**
 * The live-resize relay's wire shape, and the twin of `GroupResizedSchema`
 * rather than of `AnnotationMovedSchema` beside it.
 *
 * That split is deliberate. A move is relayed to the whole room, sender
 * included, because the receiver discards its own echo by comparing against
 * `draggedAnnotationId()`. A resize has no such signal, so it takes the Group
 * shape and excludes the sender — see `relayAnnotationResize`.
 *
 * Paint-only, exactly like `handleAnnotationResize`: no `manualWidth` /
 * `manualHeight`, because the D7 floor is written once on commit and the
 * commit's own `canvasUpdate` snapshot is what carries it to observers.
 */
export const AnnotationResizedSchema = z.object({
  annotationId: z.string(),
  positionX: z.number(),
  width: z.number(),
  height: z.number(),
});

export const DraftPositionUpdateSchema = z.object({
  draft_id: z.string(),
  positionX: z.number(),
  positionY: z.number(),
  group_id: z.string().nullable().optional(),
});

/**
 * `.default([])` rather than `.catch([])`: an older server that omits the key
 * genuinely means "no annotations moved" for THIS event, which is the same
 * thing an empty array means. It is not the `.catch()` key-presence trap —
 * nothing here shallow-spreads the parsed event over stored annotation state,
 * so a defaulted `[]` cannot erase notes that did not move.
 */
export const DraftPositionsUpdatedSchema = z.object({
  // The canvas version the move's transaction bumped (see
  // CanvasVersionSchema, declared further down; inlined here because a
  // `const` schema is TDZ-bound). ONE committed move is ONE versioned event:
  // its Group, Card, note and pool parts apply together, in that order.
  version: z.number().int().optional(),
  canvasId: z.string().optional(),
  // Every Group row the move wrote, as absolute row-setters (descendants
  // included, so a receiver never fans out over a subtree). `parentId` is
  // present only when parentage changed — key presence, as on groupMoved.
  groups: z
    .array(
      z.object({
        groupId: z.string(),
        positionX: z.number(),
        positionY: z.number(),
        parentId: z.string().nullable().optional(),
      })
    )
    .default([]),
  positions: z.array(DraftPositionUpdateSchema),
  annotations: z.array(AnnotationPositionUpdateSchema).default([]),
  pools: z
    .array(
      z.object({
        placementId: z.string(),
        positionX: z.number(),
        positionY: z.number(),
      })
    )
    .default([]),
  group: CanvasGroupSchema.nullable(),
});

/**
 * The Group sibling of `DraftPositionUpdateSchema` for the `groups[]` array on
 * `PUT /:canvasId/draft-positions` (recursive-groups design §4.4).
 *
 * `positionX/Y` are the container's ABSOLUTE TARGET position (ADR-0006), never
 * a delta: the server derives `dx` against the locked stored row and fans that
 * out over descendants. A delta on the wire sums under concurrent drags and is
 * not replay-safe; see design decision 11.
 *
 * `parentId` is tri-state and the distinction is key PRESENCE, not value:
 * absent = leave parentage alone, `null` = move to top level, string = reparent.
 */
export const GroupPositionUpdateSchema = z.object({
  id: z.string(),
  positionX: z.number(),
  positionY: z.number(),
  parentId: z.string().nullable().optional(),
});

// =============================================================================
// Navigator Pool Schemas
// =============================================================================
//
// Relocated here (pure move, every export keeps its name) because the Canvas
// Pool Schemas section below references RolePoolMapSchema/RoleSchema, and
// `const` schemas are TDZ-bound — the original location (beside SavedPool,
// further down this file) sits AFTER CanvasResponseSchema, which itself
// references CanvasPoolPlacementSchema below. See design §3.

export const RoleSchema = z.enum(["top", "jungle", "mid", "adc", "support"]);
export type Role = z.infer<typeof RoleSchema>;

export const RolePoolMapSchema = z.object({
  top: z.array(z.string()),
  jungle: z.array(z.string()),
  mid: z.array(z.string()),
  adc: z.array(z.string()),
  support: z.array(z.string()),
});
export type RolePoolMap = z.infer<typeof RolePoolMapSchema>;

export const TeamPoolSchema = z.object({
  display: RolePoolMapSchema,
  search: z.array(z.string()),
});
export type TeamPool = z.infer<typeof TeamPoolSchema>;

export const EMPTY_ROLE_POOL_MAP: RolePoolMap = {
  top: [],
  jungle: [],
  mid: [],
  adc: [],
  support: [],
};

export const EMPTY_TEAM_POOL: TeamPool = {
  display: EMPTY_ROLE_POOL_MAP,
  search: [],
};

// =============================================================================
// Canvas Pool Schemas
// =============================================================================

export const PoolSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(120),
  champions: RolePoolMapSchema,
  // Champions revision (design §4.3): receivers drop poolUpdate broadcasts
  // whose version is <= the stored one — post-commit emits can interleave.
  version: z.number(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

// Nested `Pool`, mirroring CanvasDraft.Draft — placement is the wire identity
// clients reconcile on; the payload rides inside it.
export const CanvasPoolPlacementSchema = z.object({
  id: z.string(),
  canvas_id: z.string(),
  pool_id: z.string(),
  positionX: z.number(),
  positionY: z.number(),
  source_id: z.string().nullable().optional(),
  Pool: PoolSchema,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

// Socket op payloads (client → server)
export const PoolChampionOpPayloadSchema = z.object({
  canvasId: z.string(),
  placementId: z.string(),
  role: RoleSchema,
  championId: z.string().min(1),
});
export const PoolReorderPayloadSchema = z.object({
  canvasId: z.string(),
  placementId: z.string(),
  role: RoleSchema,
  championIds: z.array(z.string().min(1)),
});
export const PoolReplacePayloadSchema = z.object({
  canvasId: z.string(),
  placementId: z.string(),
  champions: RolePoolMapSchema,
});
export const PoolMovePayloadSchema = z.object({
  canvasId: z.string(),
  placementId: z.string(),
  positionX: z.number(),
  positionY: z.number(),
});

// Broadcasts (server → room)
export const PoolUpdateSchema = z.object({
  placementId: z.string(),
  pool: PoolSchema,
});
export const PoolMovedSchema = z.object({
  placementId: z.string(),
  positionX: z.number(),
  positionY: z.number(),
});

// =============================================================================
// Connection Schemas
// =============================================================================

export const ConnectionEndpointSchema = z.union([
  z.object({
    type: z.literal("draft").optional(),
    draft_id: z.string(),
    anchor_type: AnchorTypeSchema,
  }),
  z.object({
    type: z.literal("group"),
    group_id: z.string(),
    anchor_type: AnchorTypeSchema,
  }),
  z.object({
    // A discriminating `type` is REQUIRED here, unlike the draft variant whose
    // is optional for legacy rows: there are no legacy annotation endpoints, and
    // every consumer branches on `"annotation_id" in e` or on this literal.
    type: z.literal("annotation"),
    annotation_id: z.string(),
    anchor_type: AnchorTypeSchema,
  }),
]);

export const VertexSchema = z.object({
  id: z.string(),
  x: z.number(),
  y: z.number(),
});

export const ConnectionSchema = z.object({
  id: z.string(),
  canvas_id: z.string(),
  source_draft_ids: z.array(ConnectionEndpointSchema),
  target_draft_ids: z.array(ConnectionEndpointSchema),
  vertices: z.array(VertexSchema),
  style: z.enum(["solid", "dashed", "dotted"]),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

// =============================================================================
// Canvas User Schemas
// =============================================================================

// No email by design: any canvas member (including view-only) can fetch
// this list for the Share popover's access list.
export const CanvasUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  picture: z.string(),
  display_name: z.string().nullable(),
  permissions: z.enum(["view", "edit", "admin"]),
  lastAccessedAt: z.string(),
  lastViewport: z
    .object({ x: z.number(), y: z.number(), zoom: z.number().positive() })
    .nullable()
    .optional()
    .catch(null),
  isOwner: z.boolean(),
});

// =============================================================================
// User Export / Import Schemas
// =============================================================================

export const ExportedUserSchema = z.object({
  name: z.string().optional(),
  email: z.string().optional(),
  picture: z.string().optional(),
  display_name: z.string().nullable().optional(),
  createdAt: z.string().optional(),
});

export const ExportedCanvasDraftSchema = z.object({
  id: z.string(),
  name: z.string(),
  picks: z.array(z.string()),
  lanes: ImportedDraftLanesSchema.nullable().optional().catch(null),
  positionX: z.number(),
  positionY: z.number(),
  // Which container the Card sat in, as the EXPORT's own group id. Without it
  // an export carried no Card membership at all, so a restore flattened every
  // container even before Group nesting existed. Optional because exports
  // written before this field exist in the wild.
  group_id: z.string().nullable().optional(),
});

export const ExportedCanvasGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.enum(["series", "custom"]),
  positionX: z.number(),
  positionY: z.number(),
  // Absolute world coordinates at every depth (ADR-0006), so nesting needs no
  // coordinate remap on import — only the parent id does.
  parent_group_id: z.string().nullable().optional(),
  width: z.number().nullable().optional(),
  height: z.number().nullable().optional(),
  metadata: CanvasGroupMetadataSchema.optional(),
});

export const ExportedCanvasAnnotationSchema = z.object({
  // Carried so import can dedupe on it (design D15). Cards and Groups dedupe
  // by NAME; an annotation has none, so re-importing the same file would
  // duplicate every note. Matching on the export's own id makes that
  // idempotent, which is the case that matters.
  //
  // ⚠️ MATCHED on, never REUSED as the destination primary key. `id` is a
  // global UUID PK: importing one export into canvas A and then canvas B would
  // find no row in B, then try to create A's primary key again and fail with a
  // unique violation. Import stores this in `source_id` and always generates a
  // fresh `id` (see Task 3 and Task 9).
  id: z.string(),
  positionX: z.number(),
  positionY: z.number(),
  width: z.number(),
  height: z.number(),
  // The hand-set floor travels too, or a round trip silently re-enables
  // auto-shrink on a note the user deliberately sized tall.
  manualWidth: z.number().nullable().optional(),
  manualHeight: z.number().nullable().optional(),
  text: z.string(),
  color: AnnotationColorSchema.default("slate"),
  fontSize: AnnotationFontSizeSchema.default("md"),
  // Container membership, as the EXPORT's own group id. A member's stored
  // position is relative to whatever this names, so the two travel together.
  group_id: z.string().nullable().optional(),
});

export const ExportedCanvasPoolSchema = z.object({
  // Carried so import can dedupe on it (design D15's pool analogue). The
  // exported id is the PLACEMENT id — the canvas-scoped identity that
  // `source_id` matches on — never the Pool row's own id, which never
  // leaves the server (Task 13).
  id: z.string(),
  name: z.string(),
  champions: RolePoolMapSchema,
  positionX: z.number(),
  positionY: z.number(),
});

export const ExportedCanvasSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  icon: z.string().optional(),
  createdAt: z.string().optional(),
  drafts: z.array(ExportedCanvasDraftSchema).default([]),
  groups: z.array(ExportedCanvasGroupSchema).default([]),
  annotations: z.array(ExportedCanvasAnnotationSchema).default([]),
  pools: z.array(ExportedCanvasPoolSchema).default([]),
});

export const ExportedVersusSeriesDraftSchema = z.object({
  id: z.string(),
  name: z.string(),
  picks: z.array(z.string()),
  lanes: ImportedDraftLanesSchema.nullable().optional().catch(null),
  gameNumber: z.number().nullable().optional(),
  winner: z.enum(["blue", "red"]).nullable().optional(),
});

export const ExportedVersusSeriesSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  seriesLength: z.number(),
  draftType: z.string().optional(),
  blueTeamName: z.string(),
  redTeamName: z.string(),
  status: z.string().optional(),
  createdAt: z.string().optional(),
  drafts: z.array(ExportedVersusSeriesDraftSchema).default([]),
});

export const UserExportSchema = z.object({
  exportedAt: z.string(),
  user: ExportedUserSchema.optional(),
  canvases: z.array(ExportedCanvasSchema).default([]),
  versusSeries: z.array(ExportedVersusSeriesSchema).default([]),
});

export const CanvasImportModeSchema = z.enum(["new_canvases", "target_canvas"]);

export const ImportUserDataRequestSchema = z.object({
  exportData: UserExportSchema,
  options: z.object({
    canvasIds: z.array(z.string()).default([]),
    versusSeriesIds: z.array(z.string()).default([]),
    dedupeStrategy: DedupeStrategySchema,
    canvasImportMode: CanvasImportModeSchema,
    targetCanvasId: z.string().nullable().optional(),
  }),
});

export const ImportUserDataResponseSchema = z.object({
  success: z.boolean(),
  summary: z.object({
    canvasesCreated: z.number(),
    canvasesUpdated: z.number(),
    draftsCreated: z.number(),
    draftsUpdated: z.number(),
    draftsSkipped: z.number(),
    annotationsCreated: z.number().default(0),
    annotationsUpdated: z.number().default(0),
    annotationsSkipped: z.number().default(0),
    poolsCreated: z.number().default(0),
    poolsUpdated: z.number().default(0),
    poolsSkipped: z.number().default(0),
    seriesCreated: z.number(),
    seriesUpdated: z.number(),
    seriesSkipped: z.number(),
  }),
  warnings: z.array(z.string()),
});

export const ExternalCanvasImportDraftSchema = z.object({
  name: z.string().min(1),
  picks: z.array(z.string()).length(20),
  lanes: ImportedDraftLanesSchema.nullable().optional().catch(null),
  positionX: z.number().optional(),
  positionY: z.number().optional(),
  firstPick: z.enum(["blue", "red"]).optional(),
  blueSideTeam: z.union([z.literal(1), z.literal(2)]).optional(),
  team1Name: z.string().nullable().optional(),
  team2Name: z.string().nullable().optional(),
});

export const ExternalVersusImportDraftSchema = z.object({
  name: z.string().min(1).optional(),
  picks: z.array(z.string()).length(20),
  lanes: ImportedDraftLanesSchema.nullable().optional().catch(null),
  gameNumber: z.number().int().positive().optional(),
  winner: z.enum(["blue", "red"]).nullable().optional(),
  firstPick: z.enum(["blue", "red"]).optional(),
  blueSideTeam: z.union([z.literal(1), z.literal(2)]).optional(),
});

export const ExternalVersusSeriesImportSchema = z.object({
  name: z.string().min(1).optional(),
  seriesLength: z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(7)]),
  draftType: DraftModeSchema.optional(),
  blueTeamName: z.string().min(1).optional(),
  redTeamName: z.string().min(1).optional(),
  competitive: z.boolean().optional(),
  disabledChampions: z.array(z.string()).optional(),
  positionX: z.number().optional(),
  positionY: z.number().optional(),
  drafts: z.array(ExternalVersusImportDraftSchema).min(1),
});

export const CanvasJsonImportDataSchema = z.object({
  drafts: z.array(ExternalCanvasImportDraftSchema).default([]),
  versusSeries: z.array(ExternalVersusSeriesImportSchema).default([]),
}).refine((value) => value.drafts.length > 0 || value.versusSeries.length > 0, {
  message: "Provide at least one draft or versus series to import",
});

export const CanvasJsonImportRequestSchema = z.object({
  data: CanvasJsonImportDataSchema,
  options: z.object({
    dedupeStrategy: DedupeStrategySchema,
    basePositionX: z.number().optional(),
    basePositionY: z.number().optional(),
  }),
});

export const CanvasJsonImportResponseSchema = z.object({
  success: z.boolean(),
  summary: z.object({
    draftsCreated: z.number(),
    draftsUpdated: z.number(),
    draftsSkipped: z.number(),
    seriesCreated: z.number(),
    seriesUpdated: z.number(),
    seriesSkipped: z.number(),
  }),
  warnings: z.array(z.string()),
});

// =============================================================================
// Versus Schemas
// =============================================================================

export const VersusDraftSchema = z.object({
  id: z.string(),
  name: z.string(),
  blueTeamName: z.string(),
  redTeamName: z.string(),
  description: z.string().nullable().optional(),
  length: z.number(),
  competitive: z.boolean(),
  icon: z.string().nullable().optional(),
  type: z.string().nullable().optional(),
  origin: z.enum(["live", "manual"]).default("live"),
  disabledChampions: z.array(z.string()).optional(),
  shareLink: z.string(),
  owner_id: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  Drafts: z.array(DraftSchema).optional(),
});

// Simplified draft schema for versus list endpoint (returns subset of fields)
export const VersusDraftListItemDraftSchema = z.object({
  id: z.string(),
  name: z.string(),
  picks: z.array(z.string()),
  seriesIndex: z.number().nullable().optional(),
  completed: z.boolean().optional(),
  winner: z.enum(["blue", "red"]).nullable().optional(),
  blueSideTeam: z.union([z.literal(1), z.literal(2)]).optional(),
});

// Schema for GET /versus-drafts list endpoint
export const VersusDraftListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  blueTeamName: z.string(),
  redTeamName: z.string(),
  description: z.string().nullable().optional(),
  length: z.number(),
  competitive: z.boolean(),
  icon: z.string().nullable().optional(),
  type: z.string().nullable().optional(),
  origin: z.enum(["live", "manual"]).default("live"),
  shareLink: z.string(),
  owner_id: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  Drafts: z.array(VersusDraftListItemDraftSchema).optional(),
});

export const VersusParticipantSchema = z.object({
  id: z.string(),
  versus_draft_id: z.string(),
  user_id: z.string().nullable().optional(),
  role: z.enum(["team1_captain", "team2_captain", "spectator"]),
  socketId: z.string().nullable().optional(),
  reclaimToken: z.string().nullable().optional(),
  isConnected: z.boolean(),
  lastSeenAt: z.string(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

export const VersusStateSchema = z.object({
  draftId: z.string(),
  currentPickIndex: z.number(),
  timerStartedAt: z.number().nullable(),
  isPaused: z.boolean(),
  readyStatus: z.object({
    blue: z.boolean(),
    red: z.boolean(),
  }),
  completed: z.boolean(),
  completedAt: z.string().nullable().optional(),
  winner: z.enum(["blue", "red"]).nullable().optional(),
  firstPick: z.enum(["blue", "red"]).optional(),
  blueSideTeam: z.union([z.literal(1), z.literal(2)]).optional(),
});

export const VersusJoinResponseSchema = z.object({
  success: z.boolean(),
  versusDraft: VersusDraftSchema,
  participants: z.array(VersusParticipantSchema),
  myParticipant: VersusParticipantSchema.nullable(),
  availableRoles: z.object({
    team1_captain: z.boolean(),
    team2_captain: z.boolean(),
    spectator: z.boolean(),
  }),
  autoJoinedRole: z
    .enum(["team1_captain", "team2_captain", "spectator"])
    .nullable(),
});

export const VersusRoleSelectResponseSchema = z.object({
  success: z.boolean(),
  participant: VersusParticipantSchema,
  reclaimToken: z.string(),
});

// =============================================================================
// API Response Schemas
// =============================================================================

// "Changed since your last visit": the member's cutoff and, per draft, the
// edit time they last had on screen. The client works out what changed from
// the drafts' last_edited_* and added_by. Only the canvas load carries it.
export const CanvasChangesSchema = z.object({
  since: z.string(),
  seen: z.record(z.string(), z.string()).catch({}),
});

export type CanvasChanges = z.infer<typeof CanvasChangesSchema>;

export const CanvasResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  cardLayout: CardLayoutSchema,
  drafts: z.array(CanvasDraftSchema),
  connections: z.array(ConnectionSchema),
  groups: z.array(CanvasGroupSchema),
  annotations: z.array(CanvasAnnotationSchema).default([]),
  pools: z.array(CanvasPoolPlacementSchema).default([]),
  lastViewport: ViewportSchema,
  userPermissions: z.enum(["view", "edit", "admin"]),
  changes: CanvasChangesSchema.nullable().optional().catch(null),
  // Broadcast version this payload is at least as new as (see
  // CanvasVersionSchema). Optional so an older backend still parses.
  version: z.number().int().optional(),
});

/** GET /canvas/:id/version: the canvas's current broadcast version. */
export const CanvasVersionResponseSchema = z.object({
  version: z.number().int(),
  // Sums of the per-row revisions that are NOT the canvas version (draft
  // picksVersion, Pool.version) over the rows on the canvas, so the poll can
  // catch a dropped last pick/pool event too. Optional: an older backend.
  picksRevision: z.number().int().optional(),
  poolsRevision: z.number().int().optional(),
});

export const ShareLinkResponseSchema = z.object({
  shareLink: z.string(),
});

export const CanvasShareLinkResponseSchema = z.object({
  viewShareLink: z.string(),
  editShareLink: z.string(),
});

export const UserDetailsSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  picture: z.string(),
  display_name: z.string().nullable(),
  keyboard_controls: z.boolean(),
});

export const AuthResponseSchema = z.object({
  token: z.string(),
  user: UserDetailsSchema,
});

export const CanvasListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  updatedAt: z.string(),
});

const ActivityBaseSchema = z.object({
  resource_id: z.string(),
  resource_name: z.string(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  timestamp: z.string(),
  created_at: z.string(),
  is_owner: z.boolean(),
});

const CanvasActivitySchema = ActivityBaseSchema.extend({
  resource_type: z.literal("canvas"),
});

const VersusActivitySchema = ActivityBaseSchema.extend({
  resource_type: z.literal("versus"),
  blueTeamName: z.string(),
  redTeamName: z.string(),
  length: z.number(),
  competitive: z.boolean(),
  type: z.string().nullable(),
  origin: z.enum(["live", "manual"]).default("live"),
  disabledChampions: z.array(z.string()),
  hasStarted: z.boolean(),
});

export const NavigatorActivitySchema = ActivityBaseSchema.extend({
  resource_type: z.literal("navigator"),
});

export const ActivityItemSchema = z.discriminatedUnion("resource_type", [
  CanvasActivitySchema,
  VersusActivitySchema,
  NavigatorActivitySchema,
]);

export const ActivityResponseSchema = z.object({
  activities: z.array(ActivityItemSchema),
  hasMore: z.boolean(),
  nextPage: z.number().nullable(),
});

export const CreateCanvasResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  drafts: z.array(z.unknown()),
});

export const CanvasInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  cardLayout: CardLayoutSchema.optional(),
});

export const UpdateCanvasNameResponseSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  // The canvas version the rename committed at: the editor applies its own
  // response through the version gate, so a late response cannot regress a
  // newer edit. Optional so an older backend still parses.
  version: z.number().int().optional(),
  canvas: CanvasInfoSchema,
});

export const ImportResponseSchema = z.object({
  success: z.boolean(),
  draft: CanvasDraftSchema,
});

export const ImportSeriesResponseSchema = z.object({
  success: z.boolean(),
  group: CanvasGroupSchema,
});

export const ShareCanvasVerifySchema = z.object({
  success: z.boolean(),
  canvasId: z.string(),
});

// =============================================================================
// Socket Event Schemas - Versus Session
// =============================================================================

export const VersusParticipantsUpdateSchema = z.object({
  // Which series the list is for: a socket can still get a late update from
  // a series it just left.
  versusDraftId: z.string().optional(),
  participants: z.array(VersusParticipantSchema),
});

export const VersusSyncResponseSchema = z.object({
  versusDraft: VersusDraftSchema,
  participants: z.array(VersusParticipantSchema),
  myParticipant: VersusParticipantSchema.nullable(),
});

export const VersusSeriesUpdateSchema = z.object({
  versusDraft: VersusDraftSchema,
});

export const VersusErrorSchema = z.object({
  error: z.string(),
});

// =============================================================================
// Socket Event Schemas - Draft State
// =============================================================================

export const DraftStateSyncSchema = z.object({
  draftId: z.string(),
  picks: z.array(z.string()),
  currentPickIndex: z.number(),
  timerStartedAt: z.number().nullable(),
  isPaused: z.boolean(),
  readyStatus: z.object({
    blue: z.boolean(),
    red: z.boolean(),
  }),
  completed: z.boolean(),
  completedAt: z.string().nullable().optional(),
  winner: z.enum(["blue", "red"]).nullable().optional(),
  firstPick: z.enum(["blue", "red"]),
  blueSideTeam: z.union([z.literal(1), z.literal(2)]),
});

export const DraftUpdateSchema = z.object({
  draftId: z.string(),
  picks: z.array(z.string()),
  currentPickIndex: z.number(),
  timerStartedAt: z.number().nullable(),
  isPaused: z.boolean(),
  completed: z.boolean(),
  completedAt: z.string().nullable().optional(),
  firstPick: z.enum(["blue", "red"]).optional(),
});

// Canvas draft updates use a simpler format (no timer state)
export const CanvasDraftUpdateSchema = z.object({
  id: z.string(),
  picks: z.array(z.string()),
  lanes: DraftLanesSchema.nullable().optional().catch(null),
  picksVersion: z.number().int().nonnegative().optional(),
  last_edited_at: z.string().nullable().optional(),
  last_edited_by: z.string().nullable().optional(),
});

// Revision-checked canvas edits. A retry keeps its mutationId and baseVersion;
// it must never turn into an unconditional overwrite of a newer draft.
export const DraftPickStateSchema = z.object({
  id: z.string(),
  picks: z.array(z.string()).length(20),
  picksVersion: z.number().int().nonnegative(),
});
export const DraftPickChangeSchema = z.object({
  index: z.number().int().min(0).max(19),
  championId: z.string(),
});
export const DraftPickMutationSchema = z.object({
  id: z.string().uuid(),
  mutationId: z.string().uuid(),
  baseVersion: z.number().int().nonnegative(),
  changes: z.array(DraftPickChangeSchema).min(1).max(20).refine(
    (changes) => new Set(changes.map((change) => change.index)).size === changes.length,
    "A pick slot may only appear once",
  ),
});
export const DraftPickAckSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), mutationId: z.string(), draft: DraftPickStateSchema }),
  z.object({
    ok: z.literal(false), mutationId: z.string(), code: z.string(), message: z.string(),
    draft: DraftPickStateSchema.optional(),
  }),
]);
export type DraftPickState = z.infer<typeof DraftPickStateSchema>;
export type DraftPickChange = z.infer<typeof DraftPickChangeSchema>;
export type DraftPickMutation = z.infer<typeof DraftPickMutationSchema>;
export type DraftPickAck = z.infer<typeof DraftPickAckSchema>;

export const DraftStartedSchema = z.object({
  draftId: z.string(),
  timerStartedAt: z.number(),
  currentPickIndex: z.number(),
  firstPick: z.enum(["blue", "red"]),
});

export const ReadyUpdateSchema = z.object({
  draftId: z.string(),
  blueReady: z.boolean(),
  redReady: z.boolean(),
});

export const GameSettingsUpdateSchema = z.object({
  draftId: z.string(),
  firstPick: z.enum(["blue", "red"]),
  blueSideTeam: z.union([z.literal(1), z.literal(2)]),
});

// =============================================================================
// Socket Event Schemas - Draft Control
// =============================================================================

export const PauseRequestedSchema = z.object({
  draftId: z.string(),
  team: z.enum(["blue", "red"]),
});

export const ResumeRequestedSchema = z.object({
  draftId: z.string(),
  team: z.enum(["blue", "red"]),
});

export const ResumeCountdownStartedSchema = z.object({
  draftId: z.string(),
  countdownStartedAt: z.number(),
});

export const ResumeRejectedSchema = z.object({
  draftId: z.string(),
});

export const PickChangeRequestedSchema = z.object({
  requestId: z.string(),
  draftId: z.string(),
  team: z.enum(["blue", "red"]),
  pickIndex: z.number(),
  oldChampion: z.string(),
  newChampion: z.string(),
});

export const PickChangeResponseSchema = z.object({
  requestId: z.string(),
});

// =============================================================================
// Socket Event Schemas - Communication
// =============================================================================

export const VersusMessageSchema = z.object({
  username: z.string(),
  role: z.enum(["team1_captain", "team2_captain", "spectator"]),
  message: z.string(),
  timestamp: z.number(),
});

export const WinnerUpdateSchema = z.object({
  draftId: z.string(),
  winner: z.enum(["blue", "red"]),
});

export const DraftStatusUpdateSchema = z.object({
  draftId: z.string(),
  completed: z.boolean(),
  picks: z.array(z.string()),
});

// =============================================================================
// Socket Event Schemas - Canvas
// =============================================================================

export const CanvasObjectMovedSchema = z.object({
  draftId: z.string(),
  positionX: z.number(),
  positionY: z.number(),
});

export const VertexMovedSchema = z.object({
  connectionId: z.string(),
  vertexId: z.string(),
  x: z.number(),
  y: z.number(),
});

// Emitted by the live drag relay (position only) and by both REST commit paths.
// `parentId` is present only on a commit that actually changed parentage; the
// live channel stays position-only (design 3.1c). Handling it in the client is
// step 5a — declared here so the wire contract is one thing, not two.
export const GroupMovedSchema = z.object({
  groupId: z.string(),
  positionX: z.number(),
  positionY: z.number(),
  parentId: z.string().nullable().optional(),
  /**
   * "Move this Group's whole subtree by the delta you derive." Set by the LIVE
   * relay (`relayGroupMove`) and by nothing else.
   *
   * A commit broadcast emits one complete absolute event per written row —
   * including every descendant — so fanning out on those would move an
   * explicitly-listed child twice, and for a multi-entry payload the child's
   * event arrives BEFORE its parent's, so nothing corrects it. Permanent
   * client/DB divergence (design 3.1c, corrected in review round 1).
   *
   * Additive and optional: a tab that has not reloaded ignores it and keeps
   * today's single-row behaviour, which is exactly right for one.
   */
  subtree: z.boolean().optional(),
});

export const GroupResizedSchema = z.object({
  // Set on the committed resize (PUT /group); absent on live drag frames.
  version: z.number().int().optional(),
  canvasId: z.string().optional(),
  groupId: z.string(),
  width: z.number(),
  height: z.number(),
  positionX: z.number().optional(),
});

export const MAX_SELECTION_RELAY_ITEMS = 500;

// Live multi-drag roots only. Receivers fan group positions out to subtrees;
// the final persisted positions still arrive through the existing commit path.
export const SelectionMovedSchema = z.object({
  drafts: z.array(z.object({
    draftId: z.string(),
    positionX: z.number().finite(),
    positionY: z.number().finite(),
  })),
  groups: z.array(z.object({
    groupId: z.string(),
    positionX: z.number().finite(),
    positionY: z.number().finite(),
  })),
  annotations: z.array(z.object({
    annotationId: z.string(),
    positionX: z.number().finite(),
    positionY: z.number().finite(),
  })).default([]),
  pools: z.array(z.object({
    placementId: z.string(),
    positionX: z.number().finite(),
    positionY: z.number().finite(),
  })).default([]),
}).refine(
  ({ drafts, groups, annotations, pools }) => {
    const count = drafts.length + groups.length + annotations.length + pools.length;
    return count > 0 && count <= MAX_SELECTION_RELAY_ITEMS;
  },
  { message: `Selection move needs 1–${MAX_SELECTION_RELAY_ITEMS} items` },
);

export const SelectionMoveSchema = SelectionMovedSchema.safeExtend({
  canvasId: z.string(),
});

export const MAX_SELECTION_PRESENCE_ITEMS = 500;

export const SelectionItemSchema = z.object({
  kind: z.enum(["draft", "group", "annotation", "pool"]),
  id: z.string().min(1),
});

// Session ephemera: room membership is the ACL and the server stamps userId.
export const SelectionPresenceSchema = z.object({
  canvasId: z.string().min(1),
  items: z.array(SelectionItemSchema).max(MAX_SELECTION_PRESENCE_ITEMS),
  reason: z.literal("leave").optional(),
});

export const SelectionPresenceEventSchema = SelectionPresenceSchema.omit({
  reason: true,
}).extend({
  userId: z.string().min(1),
});

// Which champion input a coach has open: a draft slot's picker (a draft has
// 20 slots, 0–19) or a pool card's per-role "+" picker.
export const InputFocusTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("draftSlot"),
    draftId: z.string().min(1),
    pickIndex: z.number().int().min(0).max(19),
  }),
  z.object({
    kind: z.literal("poolRole"),
    placementId: z.string().min(1),
    role: RoleSchema,
  }),
]);

// Same presence-path relay as selectionPresence: session ephemera, room
// membership is the ACL, the server stamps userId. null = nothing focused.
export const InputFocusPresenceSchema = z.object({
  canvasId: z.string().min(1),
  target: InputFocusTargetSchema.nullable(),
  reason: z.literal("leave").optional(),
});

export const InputFocusPresenceEventSchema = InputFocusPresenceSchema.omit({
  reason: true,
}).extend({
  userId: z.string().min(1),
});

// -----------------------------------------------------------------------------
// Narrow canvas edit deltas.
//
// These replace the full `canvasUpdate` snapshot for edits that touch one row:
// a snapshot of a 600-draft canvas is ~450 KB per client per edit, the delta a
// few hundred bytes. Every field is an ABSOLUTE value (never an increment), so
// applying a delta twice — the sender gets its own — is a no-op. Structural
// edits (create/copy/delete/import, series length change) still broadcast the
// snapshot. Every one carries the canvas `version`, so a missed or reordered
// event shows up as a gap and the client refetches (never silently wrong).
// -----------------------------------------------------------------------------

/** Canvas-level settings: rename/description/icon, or the card layout. */
/**
 * Per-canvas broadcast version (Canvases.version, bumped by the database in
 * the same transaction as the write). A client applies a delta only when it is
 * exactly the next version, ignores older ones and refetches on a gap; a
 * snapshot applies whenever it is newer. Optional only so a client keeps
 * working against an older backend, which never sends it.
 */
export const CanvasVersionSchema = z.number().int().optional();

export const CanvasMetaUpdatedSchema = z.object({
  version: CanvasVersionSchema,
  canvasId: z.string(),
  name: z.string().optional(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  cardLayout: CardLayoutSchema.optional(),
});

/**
 * One Card's placement fields and/or its Draft's game fields changed
 * (`PUT /canvas/:id/draft/:draftId`). Only the keys the request wrote are
 * present; `null` is a real value (ungroup, inherit team name, clear winner).
 */
export const CanvasDraftUpdatedSchema = z.object({
  version: CanvasVersionSchema,
  // The canvas this version counts on, so a late event from the canvas the
  // client just left cannot advance the new one's version.
  canvasId: z.string().optional(),
  draftId: z.string(),
  placement: CanvasDraftSchema.pick({
    positionX: true,
    positionY: true,
    group_id: true,
    team1Name: true,
    team2Name: true,
  }).partial(),
  // Game fields as the canvas payload projects them (lanes from the lane
  // editor), plus the "changed since your last visit" stamp a content edit
  // writes, and `playedAt` when the result moved (a live game's finish time).
  draft: CanvasDraftInnerSchema.pick({
    lanes: true,
    winner: true,
    completed: true,
    blueSideTeam: true,
    firstPick: true,
    playedAt: true,
    last_edited_at: true,
    last_edited_by: true,
  }).partial(),
});

/**
 * A Group's own row changed (rename, metadata, team links, partial resize).
 * Carries `id` plus only the columns the request wrote — `metadata` as the
 * whole merged object, and `Team1`/`Team2` rows when a link changed — so the
 * receiver shallow-merges it without clobbering a concurrent move.
 */
export const CanvasGroupUpdatedSchema = z.object({
  version: CanvasVersionSchema,
  canvasId: z.string().optional(),
  group: CanvasGroupSchema.partial().extend({ id: z.string() }),
});

// =============================================================================
// Socket Event Schemas - General
// =============================================================================

export const HeartbeatSchema = z.object({
  timerStartedAt: z.number().nullable(),
  currentPickIndex: z.number(),
});

export const RoleAvailableSchema = z.object({
  role: z.enum(["team1_captain", "team2_captain"]),
});

// =============================================================================
// Type Exports (inferred from schemas)
// =============================================================================

export type Draft = z.infer<typeof DraftSchema>;
// Lowercase alias for backward compatibility
export type draft = Draft;
export type CanvasDraft = z.infer<typeof CanvasDraftSchema>;
export type CanvasGroupMetadata = z.infer<typeof CanvasGroupMetadataSchema>;
export type CanvasGroupMetadataUpdate = z.infer<
  typeof CanvasGroupMetadataUpdateSchema
>;
export type DraftMode = z.infer<typeof DraftModeSchema>;
export type GameType = z.infer<typeof GameTypeSchema>;
export type CanvasGroup = z.infer<typeof CanvasGroupSchema>;
export type AnnotationColor = z.infer<typeof AnnotationColorSchema>;
export type AnnotationFontSize = z.infer<typeof AnnotationFontSizeSchema>;
export type CanvasAnnotation = z.infer<typeof CanvasAnnotationSchema>;
export type AnnotationPositionUpdate = z.infer<
  typeof AnnotationPositionUpdateSchema
>;
export type AnnotationMoved = z.infer<typeof AnnotationMovedSchema>;
export type AnnotationResized = z.infer<typeof AnnotationResizedSchema>;
export type ExportedCanvasAnnotation = z.infer<
  typeof ExportedCanvasAnnotationSchema
>;
export type ExportedCanvasPool = z.infer<typeof ExportedCanvasPoolSchema>;
export type DraftPositionUpdate = z.infer<typeof DraftPositionUpdateSchema>;
export type DraftPositionsUpdated = z.infer<
  typeof DraftPositionsUpdatedSchema
>;
export type GroupPositionUpdate = z.infer<typeof GroupPositionUpdateSchema>;
export type Connection = z.infer<typeof ConnectionSchema>;
export type ConnectionEndpoint = z.infer<typeof ConnectionEndpointSchema>;
export type Vertex = z.infer<typeof VertexSchema>;
export type Viewport = z.infer<typeof ViewportSchema>;
export type CanvasUser = z.infer<typeof CanvasUserSchema>;
export type AnchorType = z.infer<typeof AnchorTypeSchema>;
export type VersusDraft = z.infer<typeof VersusDraftSchema>;
export type VersusDraftListItem = z.infer<typeof VersusDraftListItemSchema>;
export type VersusParticipant = z.infer<typeof VersusParticipantSchema>;
export type VersusState = z.infer<typeof VersusStateSchema>;
export type VersusJoinResponse = z.infer<typeof VersusJoinResponseSchema>;
export type VersusRoleSelectResponse = z.infer<
  typeof VersusRoleSelectResponseSchema
>;
export type CanvasResponse = z.infer<typeof CanvasResponseSchema>;
export type Pool = z.infer<typeof PoolSchema>;
export type CanvasPoolPlacement = z.infer<typeof CanvasPoolPlacementSchema>;
export type PoolUpdate = z.infer<typeof PoolUpdateSchema>;
export type PoolMoved = z.infer<typeof PoolMovedSchema>;
export type UserDetails = z.infer<typeof UserDetailsSchema>;
export type CanvasListItem = z.infer<typeof CanvasListItemSchema>;
export type Activity = z.infer<typeof ActivityItemSchema>;
export type ActivityResponse = z.infer<typeof ActivityResponseSchema>;

// Socket Event Types
export type VersusParticipantsUpdate = z.infer<
  typeof VersusParticipantsUpdateSchema
>;
export type VersusSyncResponse = z.infer<typeof VersusSyncResponseSchema>;
export type VersusSeriesUpdate = z.infer<typeof VersusSeriesUpdateSchema>;
export type VersusError = z.infer<typeof VersusErrorSchema>;
export type DraftStateSync = z.infer<typeof DraftStateSyncSchema>;
export type DraftUpdate = z.infer<typeof DraftUpdateSchema>;
export type CanvasDraftUpdate = z.infer<typeof CanvasDraftUpdateSchema>;
export type DraftStarted = z.infer<typeof DraftStartedSchema>;
export type ReadyUpdate = z.infer<typeof ReadyUpdateSchema>;
export type GameSettingsUpdate = z.infer<typeof GameSettingsUpdateSchema>;
export type PauseRequested = z.infer<typeof PauseRequestedSchema>;
export type ResumeRequested = z.infer<typeof ResumeRequestedSchema>;
export type ResumeCountdownStarted = z.infer<
  typeof ResumeCountdownStartedSchema
>;
export type ResumeRejected = z.infer<typeof ResumeRejectedSchema>;
export type PickChangeRequested = z.infer<typeof PickChangeRequestedSchema>;
export type PickChangeResponse = z.infer<typeof PickChangeResponseSchema>;
export type VersusMessage = z.infer<typeof VersusMessageSchema>;
export type WinnerUpdate = z.infer<typeof WinnerUpdateSchema>;
export type DraftStatusUpdate = z.infer<typeof DraftStatusUpdateSchema>;
export type CanvasObjectMoved = z.infer<typeof CanvasObjectMovedSchema>;
export type VertexMoved = z.infer<typeof VertexMovedSchema>;
export type GroupMoved = z.infer<typeof GroupMovedSchema>;
export type GroupResized = z.infer<typeof GroupResizedSchema>;
export type CanvasMetaUpdated = z.infer<typeof CanvasMetaUpdatedSchema>;
export type CanvasDraftUpdated = z.infer<typeof CanvasDraftUpdatedSchema>;
export type CanvasGroupUpdated = z.infer<typeof CanvasGroupUpdatedSchema>;
export type SelectionMove = z.infer<typeof SelectionMoveSchema>;
export type SelectionMoved = z.infer<typeof SelectionMovedSchema>;
export type SelectionItem = z.infer<typeof SelectionItemSchema>;
export type SelectionPresence = z.infer<typeof SelectionPresenceSchema>;
export type SelectionPresenceEvent = z.infer<typeof SelectionPresenceEventSchema>;
export type InputFocusTarget = z.infer<typeof InputFocusTargetSchema>;
export type InputFocusPresence = z.infer<typeof InputFocusPresenceSchema>;
export type InputFocusPresenceEvent = z.infer<typeof InputFocusPresenceEventSchema>;
export type Heartbeat = z.infer<typeof HeartbeatSchema>;
export type RoleAvailable = z.infer<typeof RoleAvailableSchema>;

// =============================================================================
// Utility Functions
// =============================================================================

/**
 * Derives the effective side (blue/red) from a team-based role and the current
 * blueSideTeam assignment. Replaces all `role.includes("blue")` patterns.
 */
export function getEffectiveSide(
  role: string,
  blueSideTeam: number,
): "blue" | "red" {
  if (role === "team1_captain") return blueSideTeam === 1 ? "blue" : "red";
  if (role === "team2_captain") return blueSideTeam === 1 ? "red" : "blue";
  return "blue"; // fallback (spectators don't call this)
}

// =============================================================================
// SavedPool Schemas (Navigator)
// =============================================================================

export const SavedPoolSchema = z.object({
  id: z.string().uuid(),
  owner_id: z.string().uuid(),
  name: z.string().min(1).max(120),
  champions: RolePoolMapSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SavedPool = z.infer<typeof SavedPoolSchema>;

export const CreateSavedPoolPayloadSchema = z.object({
  name: z.string().min(1).max(120),
  champions: RolePoolMapSchema,
});
export type CreateSavedPoolPayload = z.infer<
  typeof CreateSavedPoolPayloadSchema
>;

export const UpdateSavedPoolPayloadSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  champions: RolePoolMapSchema.optional(),
});
export type UpdateSavedPoolPayload = z.infer<
  typeof UpdateSavedPoolPayloadSchema
>;

// =============================================================================
// Pool JSON Import Schema
// =============================================================================
//
// Shape accepted by the "Import JSON" modal. `name` is optional and used as
// the default when the user chooses "Save as SavedPool". All 5 role keys are
// required; empty arrays allowed. Champion names are resolved downstream by a
// case-insensitive / variant-tolerant matcher — this schema only checks shape.

export const PoolJsonImportSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  champions: z.object({
    top: z.array(z.string()),
    jungle: z.array(z.string()),
    mid: z.array(z.string()),
    adc: z.array(z.string()),
    support: z.array(z.string()),
  }),
});
export type PoolJsonImport = z.infer<typeof PoolJsonImportSchema>;

// =============================================================================
// Navigator Series Schemas
// =============================================================================

export const SeriesLengthSchema = z.union([
  z.literal(1),
  z.literal(3),
  z.literal(5),
  z.literal(7),
]);
export type SeriesLength = z.infer<typeof SeriesLengthSchema>;

export const SideSwapModeSchema = z.enum(["auto", "manual"]);
export type SideSwapMode = z.infer<typeof SideSwapModeSchema>;

export const OurSideOverrideSchema = z.enum(["blue", "red"]).nullable();
export type OurSideOverride = z.infer<typeof OurSideOverrideSchema>;

// =============================================================================
// Player Scouting Schemas (Team Scouting & Player-Derived Pools — Slice 1)
// =============================================================================

export const ChampionStatEntrySchema = z.object({
  championId: z.string(),
  role: z.enum(["top", "jungle", "mid", "adc", "support"]),
  games: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  lastPlayed: z.string().nullable(),
  recentWindowGames: z.number().int().nonnegative().nullable(),
});
export type ChampionStatEntry = z.infer<typeof ChampionStatEntrySchema>;

export const ChampionStatsEnvelopeSchema = z.object({
  provider: z.literal("ugg"),
  schemaVersion: z.literal(1),
  fetchedAt: z.string(),
  season: z.string(),
  queue: z.string(),
  entries: z.array(ChampionStatEntrySchema),
});
export type ChampionStatsEnvelope = z.infer<typeof ChampionStatsEnvelopeSchema>;

// Max players per multi-scout. Single source of truth for the cap (client +
// server). Lifting the cap later is a one-line change here.
export const MAX_SCOUT_PLAYERS = 5;

export const ScoutPlayerInputSchema = z.object({
  region: z.string(),
  gameName: z.string(),
  tagLine: z.string(),
});
export type ScoutPlayerInput = z.infer<typeof ScoutPlayerInputSchema>;

// Batch request: one shared region, 1..MAX players. `refresh` bypasses the
// backend's short-TTL response cache for every player in the batch — a
// deliberate refetch, not the default path.
export const ScoutPlayersRequestSchema = z.object({
  region: z.string().min(1),
  players: z
    .array(z.object({ gameName: z.string().min(1), tagLine: z.string().min(1) }))
    .min(1)
    .max(MAX_SCOUT_PLAYERS),
  refresh: z.boolean().optional(),
});
export type ScoutPlayersRequest = z.infer<typeof ScoutPlayersRequestSchema>;

// Per-player result: a discriminated union so one bad Riot ID never nukes the
// whole scout. Type-safe narrowing on `status` (no `as`).
export const PlayerScoutResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    input: ScoutPlayerInputSchema,
    envelope: ChampionStatsEnvelopeSchema,
  }),
  z.object({
    status: z.literal("error"),
    input: ScoutPlayerInputSchema,
    error: z.string(),
  }),
]);
export type PlayerScoutResult = z.infer<typeof PlayerScoutResultSchema>;

export const ScoutPlayersResponseSchema = z.object({
  results: z.array(PlayerScoutResultSchema),
});
export type ScoutPlayersResponse = z.infer<typeof ScoutPlayersResponseSchema>;

// =============================================================================
// esclub league mirror (S2) — /api/esclub
// =============================================================================
// Dates are ISO strings on the wire. No schema here carries player data: games
// expose picks, sides, winner and lanes (champion -> lane) only.

// Counts only, as the sync engine's summary builds them. Every key optional so
// a row written by an older or newer engine still parses. The route projects
// these fields before serialization, including nested lists and skip counts.
const EsclubCountSchema = z.number().int().nonnegative();
export const EsclubSyncSummarySchema = z.object({
  nameMemberLists: EsclubCountSchema.optional(),
  nameLookups: EsclubCountSchema.optional(),
  namesResolved: EsclubCountSchema.optional(),
  namesUnmatched: EsclubCountSchema.optional(),
  listLengths: z.array(EsclubCountSchema).optional(),
  seriesListed: EsclubCountSchema.optional(),
  seriesSkippedComplete: EsclubCountSchema.optional(),
  seriesFailed: EsclubCountSchema.optional(),
  seriesWritten: EsclubCountSchema.optional(),
  seriesNoTeams: EsclubCountSchema.optional(),
  gamesWritten: EsclubCountSchema.optional(),
  pending: EsclubCountSchema.optional(),
  failed: EsclubCountSchema.optional(),
  unmatched: EsclubCountSchema.optional(),
  teams: EsclubCountSchema.optional(),
  // Unknown reasons can contain upstream text; expose their count only.
  skipped: z.object({
    "names: request cap": EsclubCountSchema.optional(),
    "names: daily budget": EsclubCountSchema.optional(),
    "names: lookup limit": EsclubCountSchema.optional(),
    "names: EsclubProtocolChanged": EsclubCountSchema.optional(),
    EsclubProtocolChanged: EsclubCountSchema.optional(),
    EsclubNotFound: EsclubCountSchema.optional(),
    "roster not in the stage's roster list": EsclubCountSchema.optional(),
    "stored team not in the stage's roster list": EsclubCountSchema.optional(),
    other: EsclubCountSchema.optional(),
  }).optional(),
});
export type EsclubSyncSummary = z.infer<typeof EsclubSyncSummarySchema>;

export const EsclubSyncViewSchema = z.object({
  id: z.string(),
  kind: z.enum(["add", "league", "serie"]),
  status: z.enum(["running", "succeeded", "failed"]),
  tournamentId: z.string().nullable(),
  stageId: z.string().nullable(),
  seriesId: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  requestCount: z.number().int(),
  errorClass: z.string().nullable(),
  summary: EsclubSyncSummarySchema.nullable(),
});
export type EsclubSyncView = z.infer<typeof EsclubSyncViewSchema>;

export const EsclubSyncResponseSchema = z.object({
  sync: EsclubSyncViewSchema,
});
export type EsclubSyncResponse = z.infer<typeof EsclubSyncResponseSchema>;

export const EsclubTournamentViewSchema = z.object({
  tournament: z.object({
    id: z.string(),
    name: z.string(),
    region: z.string(),
    lastSyncedAt: z.string().nullable(),
  }),
  stages: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      lastSyncedAt: z.string().nullable(),
    }),
  ),
  sync: z.object({
    running: EsclubSyncViewSchema.nullable(),
    availableAt: z.string().nullable(),
    syncEnabled: z.boolean(),
    budgetPaused: z.boolean(),
  }),
});
export type EsclubTournamentView = z.infer<typeof EsclubTournamentViewSchema>;

export const EsclubTeamViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  acronym: z.string().nullable(),
  colors: z
    .object({
      primary: z.string().nullable().optional(),
      secondary: z.string().nullable().optional(),
    })
    .nullable(),
});
export type EsclubTeamView = z.infer<typeof EsclubTeamViewSchema>;

export const ESCLUB_SERIES_STATUSES = [
  "upcoming",
  "in_progress",
  "finished",
] as const;

export const EsclubSeriesItemSchema = z.object({
  id: z.string(),
  externalId: z.string(),
  stageId: z.string(),
  number: z.number().int(),
  startsAt: z.string().nullable(),
  // z.string(), not the enum: a read schema must not break on a new status.
  status: z.string(),
  complete: z.boolean(),
  bestOf: z.number().int(),
  draftType: z.string().nullable(),
  team1: EsclubTeamViewSchema.nullable(),
  team2: EsclubTeamViewSchema.nullable(),
  gameCount: z.number().int(),
  // Includes matches won by forfeit, which have no game (gameCount excludes them).
  wins: z.object({ team1: z.number().int(), team2: z.number().int() }),
  // Optional so a frontend deployed before the backend still parses.
  forfeit: z.boolean().optional(),
});
export type EsclubSeriesItem = z.infer<typeof EsclubSeriesItemSchema>;

export const EsclubSeriesListResponseSchema = z.object({
  series: z.array(EsclubSeriesItemSchema),
});
export type EsclubSeriesListResponse = z.infer<
  typeof EsclubSeriesListResponseSchema
>;

export const EsclubGameSchema = z.object({
  number: z.number().int(),
  playedAt: z.string().nullable(),
  picks: z.array(z.string()),
  firstPick: z.enum(["blue", "red"]),
  blueSideTeam: z.union([z.literal(1), z.literal(2)]),
  winner: z.enum(["blue", "red"]).nullable(),
  complete: z.boolean(),
  // champion -> lane; champions with no known lane are absent.
  lanes: z.record(z.string(), z.string()),
});
export type EsclubGame = z.infer<typeof EsclubGameSchema>;

export const EsclubSeriesDetailSchema = EsclubSeriesItemSchema.extend({
  esclubUrl: z.string(),
  games: z.array(EsclubGameSchema),
});
export type EsclubSeriesDetail = z.infer<typeof EsclubSeriesDetailSchema>;

export const EsclubSeriesDetailResponseSchema = z.object({
  series: EsclubSeriesDetailSchema,
});
export type EsclubSeriesDetailResponse = z.infer<
  typeof EsclubSeriesDetailResponseSchema
>;

// Action responses (POST /leagues, /tournaments/:id/refresh,
// /series/:id/refresh). 202 { sync } a sync started; 200 { sync } joined the
// running one; 200 { cooldown } nothing to do yet; 200 { known } (add only) the
// league was already mirrored; 409 / 429 { retryAfter } seconds; 503 { reason }.
export const EsclubKnownResponseSchema = z.object({
  known: z.object({ tournamentId: z.string(), stageId: z.string() }),
});
export const EsclubJoinedResponseSchema = EsclubSyncResponseSchema;
export const EsclubCooldownResponseSchema = z.object({
  cooldown: z.object({ availableAt: z.string() }),
});
export const EsclubRetryAfterResponseSchema = z.object({
  retryAfter: z.number().int(),
});
export const EsclubOffResponseSchema = z.object({
  reason: z.enum(["disabled", "budget"]),
  error: z.string(),
});
export const EsclubInvalidResponseSchema = z.object({
  error: z.string(),
  code: z.enum(["INVALID_URL", "INVALID_REGION"]),
});

export const EsclubActionResponseSchema = z.union([
  EsclubSyncResponseSchema,
  EsclubCooldownResponseSchema,
  EsclubKnownResponseSchema,
]);
export type EsclubActionResponse = z.infer<typeof EsclubActionResponseSchema>;
export type EsclubOffResponse = z.infer<typeof EsclubOffResponseSchema>;
export type EsclubRetryAfterResponse = z.infer<
  typeof EsclubRetryAfterResponseSchema
>;
export type EsclubInvalidResponse = z.infer<typeof EsclubInvalidResponseSchema>;
