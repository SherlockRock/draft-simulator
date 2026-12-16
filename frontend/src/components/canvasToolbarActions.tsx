import {
    Copy,
    Crosshair,
    ExternalLink,
    FilePlus,
    FolderInput,
    FolderOutput,
    Group as GroupIcon,
    Move,
    Pencil,
    RefreshCw,
    Save,
    SquarePen,
    Trash2,
    Users,
    ZoomIn
} from "lucide-solid";
import type { ToolbarAction, ToolbarMenuItem } from "./SelectionToolbar";
import { buildScoutLink, scoutLabelFor } from "../utils/scoutLink";
import type { SelectionItem } from "../utils/canvasSelection";
import type {
    CanvasAnnotation,
    CanvasDraft,
    CanvasGroup,
    CanvasPoolPlacement
} from "../utils/schemas";

const ICON = 15;
const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const MOD_KEY = isMac ? "⌘" : "Ctrl";

/** Everything the toolbar can do, supplied by Canvas. */
export type ToolbarContext = {
    canEdit: boolean;
    canSavePools: boolean;
    draft: (id: string) => CanvasDraft | undefined;
    group: (id: string) => CanvasGroup | undefined;
    annotation: (id: string) => CanvasAnnotation | undefined;
    pool: (id: string) => CanvasPoolPlacement | undefined;
    zoomTo: (items: readonly SelectionItem[]) => void;
    // Drafts
    openDraft: (draft: CanvasDraft) => void;
    renameDraft: (draft: CanvasDraft) => void;
    duplicateDraft: (draft: CanvasDraft) => void;
    deleteDraft: (draft: CanvasDraft) => void;
    // Groups
    newDraftIn: (group: CanvasGroup) => void;
    setTeamNames: (group: CanvasGroup) => void;
    groupSettings: (group: CanvasGroup) => void;
    moveToTopLevel: (group: CanvasGroup) => void;
    viewSeries: (group: CanvasGroup) => void;
    /** Opens /scout prefilled from the series' rostered teams. */
    scoutSeries: (group: CanvasGroup) => void;
    /** Opens the series' esclub page in a new tab. */
    openOnEsclub: (group: CanvasGroup) => void;
    refreshFromLeague: (group: CanvasGroup) => void;
    deleteGroup: (group: CanvasGroup) => void;
    // Notes
    editNote: (note: CanvasAnnotation) => void;
    duplicateNote: (note: CanvasAnnotation) => void;
    deleteNote: (note: CanvasAnnotation) => void;
    // Pools
    renamePool: (pool: CanvasPoolPlacement) => void;
    editPool: (pool: CanvasPoolPlacement) => void;
    savePool: (pool: CanvasPoolPlacement) => void;
    deletePool: (pool: CanvasPoolPlacement) => void;
    // Selection
    /** Press-and-drag on the Move handle moves the whole selection. */
    startSelectionDrag: (e: MouseEvent) => void;
    groupSelection: () => void;
    moveTargets: () => ToolbarMenuItem[];
    deleteSelection: () => void;
};

export type ToolbarModel = { heading: string | null; actions: ToolbarAction[] };

const zoomAction = (
    ctx: ToolbarContext,
    items: readonly SelectionItem[]
): ToolbarAction => ({
    id: "zoom",
    label: "Zoom to",
    icon: <ZoomIn size={ICON} />,
    onClick: () => ctx.zoomTo(items)
});

const deleteAction = (onClick: () => void, label = "Delete"): ToolbarAction => ({
    id: "delete",
    label,
    title: `${label} (Del)`,
    icon: <Trash2 size={ICON} />,
    danger: true,
    separatorBefore: true,
    onClick
});

const moveToGroupAction = (ctx: ToolbarContext, plural: boolean): ToolbarAction => ({
    id: "move-to-group",
    label: "Move to group",
    icon: <FolderInput size={ICON} />,
    showLabel: plural,
    menu: {
        heading: "Move to group",
        empty: plural ? "No group can take these" : "No group can take this",
        items: ctx.moveTargets
    }
});

const draftActions = (ctx: ToolbarContext, draft: CanvasDraft): ToolbarModel => {
    const parent = draft.group_id ? ctx.group(draft.group_id) : undefined;
    const seriesGame = parent?.type === "series";
    const actions: ToolbarAction[] = [
        {
            id: "open",
            label: "Open",
            icon: <ExternalLink size={ICON} />,
            showLabel: true,
            onClick: () => ctx.openDraft(draft)
        },
        zoomAction(ctx, [{ kind: "draft", id: draft.Draft.id }])
    ];
    if (ctx.canEdit) {
        if (!draft.is_locked)
            actions.push({
                id: "rename",
                label: "Rename",
                icon: <Pencil size={ICON} />,
                onClick: () => ctx.renameDraft(draft)
            });
        if (!seriesGame) actions.push(moveToGroupAction(ctx, false));
        if (!seriesGame)
            actions.push({
                id: "duplicate",
                label: "Duplicate",
                icon: <Copy size={ICON} />,
                onClick: () => ctx.duplicateDraft(draft)
            });
        if (!seriesGame) actions.push(deleteAction(() => ctx.deleteDraft(draft)));
    }
    return { heading: draft.Draft.name || "Untitled draft", actions };
};

const groupActions = (ctx: ToolbarContext, group: CanvasGroup): ToolbarModel => {
    const series = group.type === "series";
    const actions: ToolbarAction[] = [];
    if (series && group.versus_draft_id && group.metadata.origin !== "manual")
        actions.push({
            id: "view-series",
            label: "View series",
            icon: <ExternalLink size={ICON} />,
            showLabel: true,
            onClick: () => ctx.viewSeries(group)
        });
    // Read-only, so not canEdit-gated: they were header buttons until the
    // header became information only (Rourke, 2026-12-13).
    if (series && buildScoutLink(group.Team1 ?? null, group.Team2 ?? null))
        actions.push({
            id: "scout",
            label: scoutLabelFor(group.Team1, group.Team2),
            icon: <Crosshair size={ICON} />,
            onClick: () => ctx.scoutSeries(group)
        });
    if (series && group.LeagueImport?.esclubUrl)
        actions.push({
            id: "esclub",
            label: "Open on esclub",
            icon: <ExternalLink size={ICON} />,
            onClick: () => ctx.openOnEsclub(group)
        });
    actions.push(zoomAction(ctx, [{ kind: "group", id: group.id }]));
    if (ctx.canEdit) {
        // One Edit for every group: the settings dialog holds the name along with
        // the rest (Rourke, 2026-12-12 — Rename only renamed inline).
        actions.push({
            id: "edit",
            label: series ? "Edit series" : "Edit group",
            icon: <SquarePen size={ICON} />,
            onClick: () => ctx.groupSettings(group)
        });
        if (!series) {
            actions.push(
                {
                    id: "new-draft",
                    label: "New draft here",
                    icon: <FilePlus size={ICON} />,
                    onClick: () => ctx.newDraftIn(group)
                },
                {
                    id: "team-names",
                    label: "Set team names",
                    icon: <Users size={ICON} />,
                    onClick: () => ctx.setTeamNames(group)
                }
            );
        }
        actions.push(moveToGroupAction(ctx, false));
        if (group.parent_group_id)
            actions.push({
                id: "top-level",
                label: "Move to top level",
                icon: <FolderOutput size={ICON} />,
                onClick: () => ctx.moveToTopLevel(group)
            });
        if (series && group.LeagueImport)
            actions.push({
                id: "refresh",
                label: "Refresh from league",
                icon: <RefreshCw size={ICON} />,
                onClick: () => ctx.refreshFromLeague(group)
            });
        actions.push(
            deleteAction(
                () => ctx.deleteGroup(group),
                series ? "Remove series" : "Delete"
            )
        );
    }
    return { heading: group.name || (series ? "Series" : "Group"), actions };
};

const noteActions = (ctx: ToolbarContext, note: CanvasAnnotation): ToolbarModel => {
    const actions: ToolbarAction[] = [
        zoomAction(ctx, [{ kind: "annotation", id: note.id }])
    ];
    if (ctx.canEdit)
        actions.push(
            {
                id: "edit",
                label: "Edit text",
                icon: <SquarePen size={ICON} />,
                onClick: () => ctx.editNote(note)
            },
            moveToGroupAction(ctx, false),
            {
                id: "duplicate",
                label: "Duplicate",
                icon: <Copy size={ICON} />,
                onClick: () => ctx.duplicateNote(note)
            },
            deleteAction(() => ctx.deleteNote(note))
        );
    return { heading: "Note", actions };
};

const poolActions = (ctx: ToolbarContext, pool: CanvasPoolPlacement): ToolbarModel => {
    const actions: ToolbarAction[] = [zoomAction(ctx, [{ kind: "pool", id: pool.id }])];
    if (ctx.canEdit) {
        actions.push(
            {
                id: "edit",
                label: "Edit pool",
                icon: <SquarePen size={ICON} />,
                onClick: () => ctx.editPool(pool)
            },
            {
                id: "rename",
                label: "Rename",
                icon: <Pencil size={ICON} />,
                onClick: () => ctx.renamePool(pool)
            }
        );
        if (ctx.canSavePools)
            actions.push({
                id: "save",
                label: "Save to My Pools",
                icon: <Save size={ICON} />,
                onClick: () => ctx.savePool(pool)
            });
        actions.push(deleteAction(() => ctx.deletePool(pool)));
    }
    return { heading: pool.Pool.name || "Pool", actions };
};

const multiActions = (
    ctx: ToolbarContext,
    items: readonly SelectionItem[]
): ToolbarModel => {
    // Move leads the row, ahead of the "N selected" heading too (Rourke,
    // 2026-12-15): a drag handle, icon only.
    const actions: ToolbarAction[] = [];
    if (ctx.canEdit)
        actions.push({
            id: "move",
            label: "Move",
            title: "Drag to move the whole selection",
            icon: <Move size={ICON} />,
            onDragStart: (e) => ctx.startSelectionDrag(e),
            leading: true
        });
    actions.push(zoomAction(ctx, items));
    if (ctx.canEdit)
        actions.push(
            {
                id: "group",
                label: "Group",
                title: `Group selection (${MOD_KEY}+G)`,
                icon: <GroupIcon size={ICON} />,
                showLabel: true,
                onClick: () => ctx.groupSelection()
            },
            moveToGroupAction(ctx, true),
            deleteAction(() => ctx.deleteSelection())
        );
    return { heading: `${items.length} selected`, actions };
};

/** The toolbar for these items, or null when there is nothing to show. */
export const buildToolbarModel = (
    ctx: ToolbarContext,
    items: readonly SelectionItem[]
): ToolbarModel | null => {
    if (items.length === 0) return null;
    if (items.length > 1) return multiActions(ctx, items);
    const [item] = items;
    if (item.kind === "draft") {
        const row = ctx.draft(item.id);
        return row ? draftActions(ctx, row) : null;
    }
    if (item.kind === "group") {
        const row = ctx.group(item.id);
        return row ? groupActions(ctx, row) : null;
    }
    if (item.kind === "annotation") {
        const row = ctx.annotation(item.id);
        return row ? noteActions(ctx, row) : null;
    }
    const row = ctx.pool(item.id);
    return row ? poolActions(ctx, row) : null;
};
