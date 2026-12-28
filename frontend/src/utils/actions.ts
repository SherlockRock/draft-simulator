import { z } from "zod";
import {
    ApiError,
    apiGet,
    apiPost,
    apiPut,
    apiDelete,
    apiPatch,
    markAuthExpired
} from "./apiClient";
import { track } from "./analytics";
import {
    DraftLaneResponseSchema,
    EsclubActionResponseSchema,
    EsclubInvalidResponseSchema,
    EsclubOffResponseSchema,
    EsclubRetryAfterResponseSchema,
    EsclubSeriesListResponseSchema,
    EsclubSyncResponseSchema,
    EsclubTournamentViewSchema,
    LeagueRefreshResponseSchema,
    LeagueSendResponseSchema
} from "@draft-sim/shared-types";
import type { EsclubActionResult } from "./esclubSync";
import {
    DraftSchema,
    CanvasDraftSchema,
    CanvasGroupSchema,
    ConnectionSchema,
    VertexSchema,
    CanvasUserSchema,
    VersusDraftSchema,
    VersusDraftListItemSchema,
    CanvasResponseSchema,
    CanvasVersionResponseSchema,
    ShareLinkResponseSchema,
    UserDetailsSchema,
    CanvasListItemSchema,
    ActivityResponseSchema,
    SuccessSchema,
    UserExportSchema,
    CanvasJsonImportDataSchema,
    CanvasJsonImportResponseSchema,
    ImportSeriesResponseSchema,
    UpdateCanvasNameResponseSchema,
    ShareCanvasVerifySchema,
    CardLayoutSchema,
    TeamSchema,
    TeamListRowSchema,
    TeamsManageResponseSchema,
    BulkTeamsResponseSchema,
    TournamentArchiveResponseSchema,
    CanvasAnnotationSchema,
    CanvasPoolPlacementSchema
} from "./schemas";
import type {
    DraftLanes,
    Lane,
    BulkTeamAction,
    CanvasGroupMetadata,
    CanvasGroupMetadataUpdate,
    DraftPositionUpdate,
    GroupPositionUpdate,
    AnnotationPositionUpdate,
    AnnotationColor,
    AnnotationFontSize,
    GameType,
    RolePoolMap,
    RosterInput
} from "@draft-sim/shared-types";

// Re-export types for backward compatibility
export type { CanvasResponse as CanvasResposnse } from "./schemas";

export const BASE_URL =
    import.meta.env.VITE_ENVIRONMENT === "production"
        ? `${import.meta.env.VITE_API_URL}/api`
        : "/api";

// =============================================================================
// Draft Operations
// =============================================================================

export const postNewDraft = async (data: {
    name: string;
    public: boolean;
    picks?: string[];
    canvas_id?: string;
    positionX?: number;
    positionY?: number;
    group_id?: string;
    description?: string;
    lanes?: DraftLanes | null;
}) => {
    const result = await apiPost("/drafts", data, DraftSchema);
    track("draft_created");
    return result;
};

export const fetchDraft = async (id: string) => {
    return apiGet(`/drafts/${id}`, DraftSchema);
};

export const fetchDefaultDraft = async (id: string | null, canvasId?: string | null) => {
    if (!id || id === "oauth2callback") return null;
    const params = canvasId ? `?canvas_id=${canvasId}` : "";
    return apiGet(`/drafts/${id}${params}`, DraftSchema.nullable());
};

export const editDraft = async (
    id: string,
    data: {
        name?: string;
        description?: string;
        public?: boolean;
        icon?: string;
    },
    canvasId?: string
) => {
    const params = canvasId ? `?canvas_id=${canvasId}` : "";
    return apiPut(`/drafts/${id}${params}`, data, DraftSchema);
};

export const deleteDraftFromCanvas = async (data: { canvas: string; draft: string }) => {
    return apiDelete(`/canvas/${data.canvas}/draft/${data.draft}`, SuccessSchema);
};

export const copyDraftInCanvas = async (data: {
    canvasId: string;
    draftId: string;
    positionX?: number;
    positionY?: number;
    group_id?: string | null;
}) => {
    return apiPost(
        `/canvas/${data.canvasId}/draft/${data.draftId}/copy`,
        {
            positionX: data.positionX,
            positionY: data.positionY,
            group_id: data.group_id
        },
        z.object({ success: z.boolean(), canvasDraft: CanvasDraftSchema })
    );
};

// =============================================================================
// Canvas Operations
// =============================================================================

export const fetchCanvas = async (canvasId: string) => {
    return apiGet(`/canvas/${canvasId}`, CanvasResponseSchema);
};

/** The canvas's broadcast version alone (gap check for a dropped last event). */
export const fetchCanvasVersion = async (canvasId: string) => {
    return apiGet(`/canvas/${canvasId}/version`, CanvasVersionResponseSchema);
};

/** "Changed since your last visit": these drafts were on screen at these edit times. */
export const markCanvasChangesSeen = async (
    canvasId: string,
    drafts: { id: string; at: string }[]
) => {
    return apiPost(`/canvas/${canvasId}/changes/seen`, { drafts }, SuccessSchema);
};

/** "Mark all seen": the cutoff moves to now; returns it. */
export const markAllCanvasChangesSeen = async (canvasId: string) => {
    return apiPost(
        `/canvas/${canvasId}/changes/seen-all`,
        {},
        z.object({ success: z.boolean(), since: z.string() })
    );
};

export const generateNewCanvas = async (draftId: string) => {
    return apiPost("/canvas/", { draftId }, CanvasResponseSchema);
};

export const createCanvas = async (data: {
    name: string;
    description?: string;
    icon?: string;
    cardLayout?: z.infer<typeof CardLayoutSchema>;
}) => {
    const result = await apiPost(
        "/canvas/",
        data,
        z.object({
            success: z.boolean(),
            canvas: z.object({
                id: z.string(),
                name: z.string(),
                description: z.string().optional(),
                cardLayout: CardLayoutSchema.optional(),
                drafts: z.array(z.unknown())
            })
        })
    );
    track("canvas_created");
    return result;
};

export const updateCanvasName = async (data: {
    canvasId: string;
    name: string;
    description?: string;
    icon?: string;
}) => {
    const result = await apiPatch(
        `/canvas/${data.canvasId}/name`,
        {
            name: data.name,
            description: data.description,
            icon: data.icon
        },
        UpdateCanvasNameResponseSchema
    );
    // The saved canvas row, so the caller can patch its cache in place
    // instead of refetching the whole canvas, with the version it is at.
    return { ...result.canvas, version: result.version };
};

export const updateCanvasCardLayout = async (data: {
    canvasId: string;
    cardLayout: z.infer<typeof CardLayoutSchema>;
}) => {
    return apiPatch(
        `/canvas/${data.canvasId}/card-layout`,
        { cardLayout: data.cardLayout },
        z.object({
            success: z.boolean(),
            message: z.string(),
            canvas: z.object({
                id: z.string(),
                cardLayout: CardLayoutSchema
            })
        })
    );
};

export const fetchCanvasList = async () => {
    return apiGet("/canvas", z.array(CanvasListItemSchema));
};

export const updateCanvasViewport = async (data: {
    canvasId: string;
    viewport: { x: number; y: number; zoom: number };
}) => {
    return apiPatch(`/canvas/${data.canvasId}/viewport`, data.viewport, SuccessSchema);
};

export const deleteCanvas = async (canvasId: string) => {
    return apiDelete(`/canvas/${canvasId}`, SuccessSchema);
};

export const updateCanvasDraftPosition = async (data: {
    canvasId: string;
    draftId: string;
    positionX: number;
    positionY: number;
}) => {
    const { canvasId, draftId, positionX, positionY } = data;
    return apiPut(
        `/canvas/${canvasId}/draft/${draftId}`,
        { positionX, positionY },
        SuccessSchema
    );
};

export const updateCanvasDraft = async (data: {
    canvasId: string;
    draftId: string;
    positionX?: number;
    positionY?: number;
    group_id?: string | null;
    winner?: "blue" | "red" | null;
    blueSideTeam?: 1 | 2;
    firstPick?: "blue" | "red";
    team1Name?: string;
    team2Name?: string;
}) => {
    return apiPut(
        `/canvas/${data.canvasId}/draft/${data.draftId}`,
        {
            positionX: data.positionX,
            positionY: data.positionY,
            group_id: data.group_id,
            winner: data.winner,
            blueSideTeam: data.blueSideTeam,
            firstPick: data.firstPick,
            team1Name: data.team1Name,
            team2Name: data.team2Name
        },
        SuccessSchema
    );
};

export const updateCanvasDraftPositions = async (data: {
    canvasId: string;
    positions: DraftPositionUpdate[];
    annotations?: AnnotationPositionUpdate[];
    pools?: { id: string; positionX: number; positionY: number }[];
    /**
     * Group rows to move and/or reparent, absolute world (ADR-0006). The server
     * fans a container's delta out over its descendants, so a subtree move
     * carries ONE entry and the payload stays O(1) in subtree size.
     *
     * `parentId` absent leaves parentage alone, `null` moves to top level.
     */
    groups?: GroupPositionUpdate[];
    group?: {
        id: string;
        width?: number;
        height?: number;
        metadata?: Partial<CanvasGroupMetadata>;
    };
}) => {
    return apiPut(
        `/canvas/${data.canvasId}/draft-positions`,
        {
            positions: data.positions,
            ...(data.annotations ? { annotations: data.annotations } : {}),
            ...(data.pools ? { pools: data.pools } : {}),
            ...(data.groups ? { groups: data.groups } : {}),
            group: data.group
        },
        SuccessSchema
    );
};

export const importDraftToCanvas = async (data: {
    canvasId: string;
    draftId: string;
    positionX?: number;
    positionY?: number;
}) => {
    return apiPost(
        `/canvas/${data.canvasId}/import/draft`,
        {
            draftId: data.draftId,
            positionX: data.positionX,
            positionY: data.positionY
        },
        z.object({ success: z.boolean(), canvasDraft: CanvasDraftSchema })
    );
};

export const importSeriesToCanvas = async (data: {
    canvasId: string;
    versusDraftId: string;
    positionX?: number;
    positionY?: number;
}) => {
    const result = await apiPost(
        `/canvas/${data.canvasId}/import/series`,
        {
            versusDraftId: data.versusDraftId,
            positionX: data.positionX,
            positionY: data.positionY
        },
        ImportSeriesResponseSchema
    );
    track("versus_imported_to_canvas");
    return result;
};

export const convertGroupToSeries = async (data: {
    canvasId: string;
    groupId: string;
    name: string;
    blueTeamName: string;
    redTeamName: string;
    length: number;
    type: "standard" | "fearless" | "ironman";
    disabledChampions: string[];
    team1_id?: string | null;
    team2_id?: string | null;
    /** Classification chosen in the same dialog that triggers the conversion. */
    gameType?: GameType;
}) => {
    const result = await apiPost(
        `/canvas/${data.canvasId}/group/${data.groupId}/convert-to-series`,
        {
            name: data.name,
            blueTeamName: data.blueTeamName,
            redTeamName: data.redTeamName,
            length: data.length,
            type: data.type,
            disabledChampions: data.disabledChampions,
            ...(data.gameType !== undefined ? { gameType: data.gameType } : {}),
            // Omitted (not null) when absent so the server leaves links alone.
            ...(data.team1_id !== undefined ? { team1_id: data.team1_id } : {}),
            ...(data.team2_id !== undefined ? { team2_id: data.team2_id } : {})
        },
        z.object({
            success: z.boolean(),
            group: CanvasGroupSchema,
            // The canvas version the write committed at: the editor applies
            // this response through its version gate (newest wins).
            version: z.number().int().optional()
        })
    );
    track("group_converted_to_series");
    return result;
};

// =============================================================================
// Canvas Sharing/Users
// =============================================================================

export const generateCanvasShareLink = async (
    canvasId: string,
    permissions: "view" | "edit" = "view"
) => {
    const result = await apiPost(
        `/shares/${canvasId}/generate-canvas-link`,
        { permissions },
        ShareLinkResponseSchema
    );
    track("canvas_shared");
    return result.shareLink;
};

export const fetchCanvasUsers = async (canvasId: string) => {
    const result = await apiGet(
        `/canvas/${canvasId}/users`,
        z.object({ users: z.array(CanvasUserSchema) })
    );
    return result.users;
};

export const updateCanvasUserPermission = async (
    canvasId: string,
    userId: string,
    permissions: string
) => {
    return apiPut(`/canvas/${canvasId}/users/${userId}`, { permissions }, SuccessSchema);
};

export const removeUserFromCanvas = async (canvasId: string, userId: string) => {
    return apiDelete(`/canvas/${canvasId}/users/${userId}`, SuccessSchema);
};

// =============================================================================
// Connections/Vertices
// =============================================================================

type ConnectionEndpointInput =
    | { draftId: string; anchorType?: string }
    | { groupId: string; anchorType?: string }
    | { annotationId: string; anchorType?: string };

export const createConnection = async (data: {
    canvasId: string;
    sourceDraftIds: Array<ConnectionEndpointInput>;
    targetDraftIds: Array<ConnectionEndpointInput>;
    style?: "solid" | "dashed" | "dotted";
    vertices?: Array<{ id: string; x: number; y: number }>;
}) => {
    return apiPost(
        `/canvas/${data.canvasId}/connections`,
        {
            sourceDraftIds: data.sourceDraftIds,
            targetDraftIds: data.targetDraftIds,
            style: data.style,
            vertices: data.vertices
        },
        z.object({ success: z.boolean(), connection: ConnectionSchema })
    );
};

export const updateConnection = async (data: {
    canvasId: string;
    connectionId: string;
    addSource?: ConnectionEndpointInput;
    addTarget?: ConnectionEndpointInput;
}) => {
    return apiPatch(
        `/canvas/${data.canvasId}/connections/${data.connectionId}`,
        {
            addSource: data.addSource,
            addTarget: data.addTarget
        },
        z.object({ success: z.boolean(), connection: ConnectionSchema })
    );
};

export const deleteConnection = async (data: {
    canvasId: string;
    connectionId: string;
}) => {
    return apiDelete(
        `/canvas/${data.canvasId}/connections/${data.connectionId}`,
        z.object({ success: z.boolean(), message: z.string() })
    );
};

export const createVertex = async (data: {
    canvasId: string;
    connectionId: string;
    x: number;
    y: number;
    insertAfterIndex?: number;
}) => {
    return apiPost(
        `/canvas/${data.canvasId}/connections/${data.connectionId}/vertices`,
        {
            x: data.x,
            y: data.y,
            insertAfterIndex: data.insertAfterIndex
        },
        z.object({
            success: z.boolean(),
            vertex: VertexSchema,
            connection: ConnectionSchema
        })
    );
};

export const updateVertex = async (data: {
    canvasId: string;
    connectionId: string;
    vertexId: string;
    x: number;
    y: number;
}) => {
    return apiPut(
        `/canvas/${data.canvasId}/connections/${data.connectionId}/vertices/${data.vertexId}`,
        { x: data.x, y: data.y },
        z.object({ success: z.boolean(), vertex: VertexSchema })
    );
};

export const deleteVertex = async (data: {
    canvasId: string;
    connectionId: string;
    vertexId: string;
}) => {
    return apiDelete(
        `/canvas/${data.canvasId}/connections/${data.connectionId}/vertices/${data.vertexId}`,
        z.object({
            success: z.boolean(),
            message: z.string(),
            connection: ConnectionSchema
        })
    );
};

// =============================================================================
// Groups
// =============================================================================

export const createCanvasGroup = async (data: {
    canvasId: string;
    name?: string;
    positionX: number;
    positionY: number;
    /**
     * Nests the new Group (design §9.1c). The position stays ABSOLUTE world
     * (ADR-0006) — unlike a Draft created inside a container, whose position is
     * rebased against the container origin.
     */
    parentId?: string | null;
    /**
     * What the Group is born with (design §10). Sent on the CREATE so a new
     * Group is never briefly `free` before a follow-up update makes it a grid.
     * Same write shape as `updateCanvasGroup`'s — the backend merges it through
     * the same `mergeGroupMetadata`.
     */
    metadata?: CanvasGroupMetadataUpdate;
    /**
     * The size to create it at. Omitted falls back to the server's 400x200 —
     * a grid container sends the size its configured rows and columns need.
     */
    width?: number;
    height?: number;
}) => {
    const result = await apiPost(
        `/canvas/${data.canvasId}/group`,
        {
            name: data.name,
            positionX: data.positionX,
            positionY: data.positionY,
            ...(data.parentId ? { parentId: data.parentId } : {}),
            ...(data.metadata ? { metadata: data.metadata } : {}),
            ...(data.width !== undefined ? { width: data.width } : {}),
            ...(data.height !== undefined ? { height: data.height } : {})
        },
        z.object({ success: z.boolean(), group: CanvasGroupSchema })
    );
    track("group_created");
    return result;
};

export const updateCanvasGroup = async (data: {
    canvasId: string;
    groupId: string;
    name?: string;
    positionX?: number;
    positionY?: number;
    width?: number | null;
    height?: number | null;
    // The WRITE shape, not the read one: `gameType: null` means "delete this
    // key" (D3). Partial<CanvasGroupMetadata> infers gameType as
    // `GameType | undefined`, so null would not be assignable — and undefined
    // just drops out of the JSON payload, which cannot clear a stored value.
    // There is no request-side Zod schema stripping it, so null reaches the
    // backend intact.
    metadata?: CanvasGroupMetadataUpdate;
    team1_id?: string | null;
    team2_id?: string | null;
}) => {
    return apiPut(
        `/canvas/${data.canvasId}/group/${data.groupId}`,
        {
            name: data.name,
            positionX: data.positionX,
            positionY: data.positionY,
            width: data.width,
            height: data.height,
            metadata: data.metadata,
            // Only send team fields when linking is intended, so unrelated
            // group updates (move/resize) never touch the FKs.
            ...(data.team1_id !== undefined ? { team1_id: data.team1_id } : {}),
            ...(data.team2_id !== undefined ? { team2_id: data.team2_id } : {})
        },
        z.object({
            success: z.boolean(),
            group: CanvasGroupSchema,
            // The canvas version the write committed at: the editor applies
            // this response through its version gate (newest wins).
            version: z.number().int().optional()
        })
    );
};

export const deleteCanvasGroup = async (data: {
    canvasId: string;
    groupId: string;
    keepDrafts?: boolean;
}) => {
    const params = data.keepDrafts !== undefined ? `?keepDrafts=${data.keepDrafts}` : "";
    return apiDelete(
        `/canvas/${data.canvasId}/group/${data.groupId}${params}`,
        SuccessSchema
    );
};

const BulkDeleteResponseSchema = z.object({
    success: z.boolean(),
    deleted: z.number(),
    failed: z.array(z.object({ kind: z.string(), id: z.string(), status: z.number() }))
});

/**
 * The toolbar's delete in one request: the server runs the single-item deletes
 * in order (groups first) and broadcasts one canvasUpdate. Partial failure is
 * reported per item, not thrown.
 */
export const bulkDeleteCanvasItems = async (data: {
    canvasId: string;
    groups: string[];
    keepContents: boolean;
    drafts: string[];
    annotations: string[];
    pools: string[];
}) => {
    const { canvasId, ...body } = data;
    return apiPost(`/canvas/${canvasId}/bulk-delete`, body, BulkDeleteResponseSchema);
};

// =============================================================================
// Annotations
// =============================================================================

export const createAnnotation = async (data: {
    canvasId: string;
    positionX: number;
    positionY: number;
    width: number;
    height: number;
    manualWidth?: number | null;
    manualHeight?: number | null;
    text?: string;
    color?: AnnotationColor;
    fontSize?: AnnotationFontSize;
    group_id?: string | null;
}) => {
    const result = await apiPost(
        `/canvas/${data.canvasId}/annotations`,
        {
            positionX: data.positionX,
            positionY: data.positionY,
            width: data.width,
            height: data.height,
            manualWidth: data.manualWidth,
            manualHeight: data.manualHeight,
            text: data.text,
            color: data.color,
            fontSize: data.fontSize,
            ...(data.group_id !== undefined ? { group_id: data.group_id } : {})
        },
        z.object({ success: z.boolean(), annotation: CanvasAnnotationSchema })
    );
    track("annotation_created");
    return result;
};

export const updateAnnotation = async (data: {
    canvasId: string;
    annotationId: string;
    positionX?: number;
    positionY?: number;
    width?: number;
    height?: number;
    manualWidth?: number | null;
    manualHeight?: number | null;
    text?: string;
    color?: AnnotationColor;
    fontSize?: AnnotationFontSize;
    group_id?: string | null;
}) => {
    const { canvasId, annotationId, ...fields } = data;
    return apiPatch(
        `/canvas/${canvasId}/annotations/${annotationId}`,
        fields,
        z.object({ success: z.boolean(), annotation: CanvasAnnotationSchema })
    );
};

export const deleteAnnotation = async (data: {
    canvasId: string;
    annotationId: string;
}) =>
    apiDelete(`/canvas/${data.canvasId}/annotations/${data.annotationId}`, SuccessSchema);

export const copyAnnotation = async (data: {
    canvasId: string;
    annotationId: string;
    positionX: number;
    positionY: number;
    group_id: string | null;
}) =>
    apiPost(
        `/canvas/${data.canvasId}/annotations/${data.annotationId}/copy`,
        {
            positionX: data.positionX,
            positionY: data.positionY,
            group_id: data.group_id
        },
        z.object({ success: z.boolean(), annotation: CanvasAnnotationSchema })
    );

// =============================================================================
// Pools
// =============================================================================

export const createCanvasPool = async (data: {
    canvasId: string;
    positionX: number;
    positionY: number;
    name?: string;
    champions?: RolePoolMap;
    sourceId?: string;
}) => {
    const result = await apiPost(
        `/canvas/${data.canvasId}/pools`,
        {
            positionX: data.positionX,
            positionY: data.positionY,
            ...(data.name !== undefined ? { name: data.name } : {}),
            ...(data.champions !== undefined ? { champions: data.champions } : {}),
            ...(data.sourceId !== undefined ? { sourceId: data.sourceId } : {})
        },
        z.object({ success: z.boolean(), pool: CanvasPoolPlacementSchema })
    );
    track("canvas_pool_created");
    return result;
};

export const updateCanvasPool = async (data: {
    canvasId: string;
    placementId: string;
    positionX?: number;
    positionY?: number;
    name?: string;
}) => {
    const { canvasId, placementId, ...fields } = data;
    return apiPatch(
        `/canvas/${canvasId}/pools/${placementId}`,
        fields,
        z.object({ success: z.boolean(), pool: CanvasPoolPlacementSchema })
    );
};

export const deleteCanvasPool = async (data: { canvasId: string; placementId: string }) =>
    apiDelete(`/canvas/${data.canvasId}/pools/${data.placementId}`, SuccessSchema);

// =============================================================================
// Versus Operations
// =============================================================================

export const generateVersusShareLink = async (versusDraftId: string) => {
    const versusDraft = await apiGet(
        `/versus-drafts/${versusDraftId}`,
        VersusDraftSchema
    );
    return `${window.location.origin}/versus/join/${versusDraft.shareLink}`;
};

export const fetchVersusDraft = async (id: string) => {
    return apiGet(`/versus-drafts/${id}`, VersusDraftSchema);
};

export const createVersusDraft = async (data: {
    name: string;
    blueTeamName: string;
    redTeamName: string;
    description?: string;
    length: number;
    competitive: boolean;
    icon: string;
    type: string;
    disabledChampions?: string[];
    blueSideTeam: 1 | 2;
    firstPick: "blue" | "red";
}) => {
    return apiPost("/versus-drafts", data, VersusDraftSchema);
};

export const editVersusDraft = async (
    versusDraftId: string,
    data: {
        name?: string;
        description?: string;
        blueTeamName?: string;
        redTeamName?: string;
        competitive?: boolean;
        icon?: string;
        type?: string;
        length?: number;
        disabledChampions?: string[];
    }
) => {
    return apiPut(`/versus-drafts/${versusDraftId}`, data, VersusDraftSchema);
};

export const fetchUserVersusSeries = async () => {
    return apiGet("/versus-drafts", z.array(VersusDraftListItemSchema));
};

// =============================================================================
// User/Auth
// =============================================================================

export const fetchUserDetails = async () => {
    const timeoutMs = 8000;
    const timeoutPromise = new Promise<never>((_, reject) => {
        window.setTimeout(() => {
            reject(new Error(`Auth bootstrap timed out after ${timeoutMs}ms`));
        }, timeoutMs);
    });

    try {
        const result = await Promise.race([
            apiGet("/auth/refresh-token", z.object({ user: UserDetailsSchema })),
            timeoutPromise
        ]);
        return result.user;
    } catch (error) {
        // Real auth failure — mark expired so refresh isn't retried
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
            markAuthExpired();
            return null;
        }
        // Network errors and timeouts are transient — let TanStack Query
        // surface them as isError instead of permanently marking auth expired
        throw error;
    }
};

export const handleRevoke = async () => {
    return fetch(`${BASE_URL}/auth/revoke`, {
        method: "POST",
        credentials: "include"
    });
};

export const handleLogin = () => {
    const returnTo = window.location.pathname + window.location.search;
    const state = btoa(returnTo);
    const googleLoginURL = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${import.meta.env.VITE_GOOGLE_CLIENT_ID}&redirect_uri=${window.location.origin}/oauth2callback&response_type=code&scope=openid%20profile%20email&state=${encodeURIComponent(state)}`;
    window.location.href = googleLoginURL;
};

export const handleGoogleLogin = async (code: string, state: string) => {
    try {
        const result = await apiPost(
            "/auth/google/callback",
            { code, state },
            z.object({
                user: UserDetailsSchema,
                returnTo: z.string().optional(),
                isNewUser: z.boolean().optional()
            })
        );
        return {
            user: result.user,
            returnTo: result.returnTo,
            isNewUser: result.isNewUser
        };
    } catch {
        return null;
    }
};

export const exportUserData = async () => {
    return apiGet("/users/me/export", UserExportSchema);
};

export const importJsonToCanvas = async (data: {
    canvasId: string;
    data: z.infer<typeof CanvasJsonImportDataSchema>;
    options: {
        dedupeStrategy: "skip" | "rename" | "overwrite";
        basePositionX?: number;
        basePositionY?: number;
    };
}) => {
    return apiPost(
        `/users/me/import/canvas/${data.canvasId}`,
        {
            data: data.data,
            options: data.options
        },
        CanvasJsonImportResponseSchema
    );
};

export const updatePreferences = async (prefs: { keyboard_controls: boolean }) => {
    return apiPatch("/users/me/preferences", prefs, UserDetailsSchema);
};

export const updateDisplayName = async (displayName: string | null) => {
    const result = await apiPatch(
        "/users/me",
        { displayName },
        z.object({ user: UserDetailsSchema })
    );
    return result.user;
};

export const deleteUserAccount = async (confirmEmail: string) => {
    return apiDelete("/users/me", SuccessSchema, { confirmEmail });
};

// =============================================================================
// Other
// =============================================================================

export const verifyShareCanvasLink = async (token: string) => {
    return apiGet(`/shares/verify-canvas-link?token=${token}`, ShareCanvasVerifySchema);
};

export const fetchRecentActivity = async (
    page: number = 0,
    resourceType?: "draft" | "canvas" | "versus" | "navigator",
    search?: string,
    sort?: "recent" | "oldest" | "name_asc" | "name_desc"
) => {
    const params = new URLSearchParams({ page: page.toString() });
    if (resourceType) {
        params.append("resource_type", resourceType);
    }
    if (search) {
        params.append("search", search);
    }
    if (sort) {
        params.append("sort", sort);
    }
    return apiGet(`/activity/recent?${params}`, ActivityResponseSchema);
};

// =============================================================================
// Teams (user-owned Canvas Team entity)
// =============================================================================

export const fetchTeams = async () => apiGet(`/teams`, z.array(TeamListRowSchema));

export const createTeam = async (name: string) => {
    const team = await apiPost(`/teams`, { name }, TeamSchema);
    track("team_created");
    return team;
};

export const updateTeam = async (id: string, patch: { name?: string; region?: string }) =>
    apiPatch(`/teams/${id}`, patch, TeamSchema);

// region folds into the roster save so both persist in one backend transaction.
export const updateTeamRoster = async (
    id: string,
    players: RosterInput[],
    region?: string
) => apiPut(`/teams/${id}/roster`, { players, region }, TeamSchema);

export const deleteTeam = async (id: string) => apiDelete(`/teams/${id}`, SuccessSchema);

// The Teams page's read: pickup teams, leagues and use counts (archived included).
export const fetchTeamsManage = async () =>
    apiGet(`/teams/manage`, TeamsManageResponseSchema);

export const bulkTeams = async (action: BulkTeamAction, ids: string[]) =>
    apiPost(`/teams/bulk`, { action, ids }, BulkTeamsResponseSchema);

export const setTournamentArchived = async (id: string, archived: boolean) =>
    apiPut(
        `/teams/tournaments/${encodeURIComponent(id)}/archive`,
        { archived },
        TournamentArchiveResponseSchema
    );

// After a 401 on a POST that must not be replayed: refresh the session for the
// next press (and mark auth expired when that fails), but don't resend.
async function refreshSessionAfter401(): Promise<boolean> {
    let sessionRefreshed = false;
    try {
        const refresh = await fetch(`${BASE_URL}/auth/refresh-token`, {
            credentials: "include"
        });
        sessionRefreshed = refresh.ok;
    } catch {
        sessionRefreshed = false;
    }
    if (!sessionRefreshed) markAuthExpired();
    return sessionRefreshed;
}

// Retain D4 bodies and headers, but send each costly POST only once. In
// particular, fetchWithRefresh would replay a POST after a successful refresh.
async function postEsclubAction(
    path: string,
    body: { url: string; region: string } | Record<string, never>
): Promise<EsclubActionResult> {
    const response = await fetch(`${BASE_URL}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body)
    });
    switch (response.status) {
        case 401: {
            const sessionRefreshed = await refreshSessionAfter401();
            return { status: 401, sessionRefreshed };
        }
        case 200:
        case 202:
            return {
                status: response.status,
                body: EsclubActionResponseSchema.parse(await response.json())
            };
        case 409:
        case 429:
            return {
                status: response.status,
                body: EsclubRetryAfterResponseSchema.parse(await response.json()),
                retryAfter: response.headers.get("Retry-After")
            };
        case 503:
            return {
                status: 503,
                body: EsclubOffResponseSchema.parse(await response.json())
            };
        case 400:
            return {
                status: 400,
                body: EsclubInvalidResponseSchema.parse(await response.json())
            };
        default:
            throw new ApiError(response.status);
    }
}

// The esclub actions return every outcome as a value; count only accepted runs.
function trackEsclubAccepted(
    result: EsclubActionResult,
    event: string,
    properties?: Record<string, string>
): EsclubActionResult {
    if (result.status === 200 || result.status === 202) track(event, properties);
    return result;
}

export const addEsclubLeague = async (data: { url: string; region: string }) =>
    trackEsclubAccepted(
        await postEsclubAction("/esclub/leagues", data),
        "esclub_league_added",
        { region: data.region }
    );

export const refreshEsclubLeague = async (id: string) =>
    trackEsclubAccepted(
        await postEsclubAction(
            `/esclub/tournaments/${encodeURIComponent(id)}/refresh`,
            {}
        ),
        "esclub_league_refreshed"
    );

export const refreshEsclubSeries = async (id: string) =>
    trackEsclubAccepted(
        await postEsclubAction(`/esclub/series/${encodeURIComponent(id)}/refresh`, {}),
        "esclub_series_refreshed"
    );

export const fetchEsclubTournament = (id: string) =>
    apiGet(`/esclub/tournaments/${encodeURIComponent(id)}`, EsclubTournamentViewSchema);

export const fetchEsclubSync = (id: string) =>
    apiGet(`/esclub/syncs/${encodeURIComponent(id)}`, EsclubSyncResponseSchema);

/** A league's series, optionally one team's (`?team=`), date order. */
export const fetchEsclubTournamentSeries = (
    tournamentId: string,
    teamId: string | null
) =>
    apiGet(
        `/esclub/tournaments/${encodeURIComponent(tournamentId)}/series${
            teamId ? `?team=${encodeURIComponent(teamId)}` : ""
        }`,
        EsclubSeriesListResponseSchema
    );

// A canvas POST sent once: on a 401 the session is refreshed for the next
// press but the request is not replayed (unlike apiPost). Throws ApiError on
// any non-2xx status.
async function postCanvasLeague<T>(path: string, body: object, schema: z.ZodType<T>) {
    const response = await fetch(`${BASE_URL}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body)
    });
    if (response.status === 401) {
        await refreshSessionAfter401();
        throw new ApiError(401);
    }
    if (!response.ok) throw new ApiError(response.status);
    return schema.parse(await response.json());
}

/** Send league series to a canvas as series groups, in a column (S3 D5). */
export const sendLeagueSeriesToCanvas = async (data: {
    canvasId: string;
    leagueSeriesIds: string[];
    positionX: number;
    positionY: number;
    rowStep: number;
}) => {
    const result = await postCanvasLeague(
        `/canvas/${encodeURIComponent(data.canvasId)}/import/league-series`,
        {
            leagueSeriesIds: data.leagueSeriesIds,
            positionX: data.positionX,
            positionY: data.positionY,
            rowStep: data.rowStep
        },
        LeagueSendResponseSchema
    );
    track("league_series_sent_to_canvas", { series_count: data.leagueSeriesIds.length });
    return result;
};

/** Step 2 of "Refresh from league": apply the mirror to the group (S3 D6). */
export const applyLeagueRefresh = async (data: { canvasId: string; groupId: string }) => {
    const result = await postCanvasLeague(
        `/canvas/${encodeURIComponent(data.canvasId)}/group/${encodeURIComponent(
            data.groupId
        )}/league-refresh`,
        {},
        LeagueRefreshResponseSchema
    );
    track("league_refresh_applied");
    return result;
};

export const putDraftLane = (
    canvasId: string,
    draftId: string,
    body: { champion: string; lane: Lane | null }
) => apiPut(`/canvas/${canvasId}/draft/${draftId}/lanes`, body, DraftLaneResponseSchema);
