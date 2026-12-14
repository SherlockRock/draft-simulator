import { For, Show, createMemo, createSignal, Accessor, JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import {
    ArrowLeftRight,
    Crown,
    Crosshair,
    ExternalLink,
    Check,
    Trash2,
    Settings,
    Trophy,
    RefreshCw
} from "lucide-solid";
import { buildScoutLink, scoutLinkPath } from "../utils/scoutLink";
import {
    canEditSeriesGames,
    importedHeaderLabel,
    refreshButtonTitle,
    seriesGameControlTitle
} from "../utils/leagueImport";
import { CanvasDraft, CanvasGroup, AnchorType } from "../utils/schemas";
import {
    GROUP_BORDER_WIDTH,
    getSeriesGroupDimensions,
    SERIES_CARD_GAP,
    SERIES_HEADER_HEIGHT,
    SERIES_PADDING_X,
    SERIES_PADDING_Y
} from "../utils/helpers";
import { sortedSeriesDrafts } from "../utils/canvasWorldPosition";
import { GroupAnchorPoints } from "./CustomGroupContainer";
import { GameTypeChip } from "./GameTypeChip";
import {
    ZoomedOutBandDetail,
    ZoomedOutBandName,
    ZoomedOutGroupBand
} from "./ZoomedOutGroupBand";
import { groupInsetPx } from "../utils/canvasTree";
import type { CardLayout } from "../utils/canvasCardLayout";
import { scaledStrokePx } from "../utils/viewport";

type SeriesGroupContainerProps = {
    isSelected?: () => boolean;
    group: CanvasGroup;
    drafts: CanvasDraft[];
    zoom: Accessor<number>;
    /** Zoomed out: a name band replaces the header + panels (utils/zoomedOutNames.ts). */
    zoomedOutName?: Accessor<boolean>;
    isPanning: boolean;
    onGroupMouseDown: (groupId: string, e: MouseEvent) => void;
    onBodyMouseDown: (e: MouseEvent) => void;
    onDeleteGroup: (groupId: string) => void;
    onEditDisabledChampions: (groupId: string) => void;
    canEdit: () => boolean;
    isConnectionMode: boolean;
    cardLayout: () => CardLayout;
    onUpdateDraftMetadata: (
        draftId: string,
        metadata: {
            winner?: "blue" | "red" | null;
            blueSideTeam?: 1 | 2;
            firstPick?: "blue" | "red";
        }
    ) => void;
    /** "Refresh from league" on an imported series (S3 D6); Canvas runs it. */
    onRefreshFromLeague: (groupId: string) => void;
    /** True while that group's league refresh runs (spinner, no second press). */
    isLeagueRefreshing: (groupId: string) => boolean;
    // Pass-through for CanvasCard rendering
    renderDraftCard: (draft: CanvasDraft) => JSX.Element;
    // Connection anchor props
    onSelectAnchor?: (groupId: string, anchorType: AnchorType) => void;
    isGroupSelected?: boolean;
    sourceAnchor?: { type: AnchorType } | null;
};

export const SeriesGroupContainer = (props: SeriesGroupContainerProps) => {
    const navigate = useNavigate();

    // The order the games actually paint in — the flexbox below follows DOM
    // order. This was a fourth verbatim copy of the same comparator; the panel's
    // copy had drifted to `seriesIndex ?? 0`, which sorts an index-less game
    // first here and last everywhere else.
    const sortedDrafts = createMemo(() => sortedSeriesDrafts(props.drafts));

    const zoomedOut = () => props.zoomedOutName?.() ?? false;

    const groupDimensions = createMemo(() =>
        getSeriesGroupDimensions(props.drafts.length, props.cardLayout())
    );

    const seriesDrafts = createMemo(() =>
        props.drafts.filter(
            (d) => d.Draft.seriesIndex !== undefined && d.Draft.seriesIndex !== null
        )
    );

    const teamScore = createMemo(() => {
        let team1Wins = 0;
        let team2Wins = 0;
        seriesDrafts().forEach((d) => {
            if (!d.Draft.winner) return;
            const bst = d.Draft.blueSideTeam || 1;
            const team1Won =
                (d.Draft.winner === "blue" && bst === 1) ||
                (d.Draft.winner === "red" && bst === 2);
            if (team1Won) team1Wins++;
            else team2Wins++;
        });
        return { blue: team1Wins, red: team2Wins };
    });

    const isCompleted = createMemo(() => {
        const drafts = seriesDrafts();
        return drafts.length > 0 && drafts.every((d) => d.Draft.completed);
    });

    const versusTypeLabel = createMemo(() => {
        const type = props.group.metadata.seriesType;
        if (!type) return null;
        // Capitalize first letter
        return type.charAt(0).toUpperCase() + type.slice(1);
    });

    const supportsLiveSeries = createMemo(
        () => props.group.versus_draft_id && props.group.metadata.origin !== "manual"
    );
    // "Scout this team" — prefill /scout from the linked Team entities' rosters.
    // Null (no rostered team linked) hides the button entirely. Keyed on
    // non-empty roster count so the sole rostered team scouts single-team.
    const scoutLink = createMemo(() =>
        buildScoutLink(props.group.Team1 ?? null, props.group.Team2 ?? null)
    );
    const scoutLabel = createMemo(() => {
        const t1Rostered = (props.group.Team1?.TeamPlayers?.length ?? 0) > 0;
        const t2Rostered = (props.group.Team2?.TeamPlayers?.length ?? 0) > 0;
        if (t1Rostered && t2Rostered) return "Scout matchup";
        const name = t1Rostered ? props.group.Team1?.name : props.group.Team2?.name;
        return `Scout ${name ?? "team"}`;
    });
    const teamOneName = () => props.group.metadata.blueTeamName ?? "Team 1";
    const teamTwoName = () => props.group.metadata.redTeamName ?? "Team 2";
    const teamNameForTeam = (team: 1 | 2) => (team === 1 ? teamOneName() : teamTwoName());
    const otherSide = (side: "blue" | "red"): "blue" | "red" =>
        side === "blue" ? "red" : "blue";
    // Which side a team currently sits on.
    const teamSide = (draft: CanvasDraft, team: 1 | 2): "blue" | "red" =>
        (draft.Draft.blueSideTeam ?? 1) === team ? "blue" : "red";
    const firstPickTeam = (draft: CanvasDraft): 1 | 2 =>
        (draft.Draft.firstPick ?? "blue") === teamSide(draft, 1) ? 1 : 2;
    const winnerTeam = (draft: CanvasDraft): 1 | 2 | null => {
        if (!draft.Draft.winner) return null;
        return draft.Draft.winner === teamSide(draft, 1) ? 1 : 2;
    };
    // S3 Q3 A: on a series sent from the league, esclub owns each game's
    // sides, first pick and winner (the server refuses edits); they show
    // read-only. Lifts when LeagueImport goes null (purge).
    const leagueImport = () => props.group.LeagueImport ?? null;
    const canEditGames = () => canEditSeriesGames(props.canEdit(), leagueImport());
    const gameControlTitle = (title: string) =>
        seriesGameControlTitle(title, leagueImport());
    const isRefreshing = () => props.isLeagueRefreshing(props.group.id);
    // firstPick and winner are stored as sides, so swapping which team is on
    // blue must flip them too to keep them pinned to the same team.
    const handleSwapSides = (draft: CanvasDraft) => {
        if (!canEditGames()) return;
        const metadata: {
            blueSideTeam: 1 | 2;
            firstPick: "blue" | "red";
            winner?: "blue" | "red";
        } = {
            blueSideTeam: (draft.Draft.blueSideTeam ?? 1) === 1 ? 2 : 1,
            firstPick: otherSide(draft.Draft.firstPick ?? "blue")
        };
        if (draft.Draft.winner) metadata.winner = otherSide(draft.Draft.winner);
        props.onUpdateDraftMetadata(draft.Draft.id, metadata);
    };
    const handleSetFirstPick = (draft: CanvasDraft, team: 1 | 2) => {
        if (!canEditGames()) return;
        props.onUpdateDraftMetadata(draft.Draft.id, {
            firstPick: teamSide(draft, team)
        });
    };
    const handleToggleWinner = (draft: CanvasDraft, team: 1 | 2) => {
        if (!canEditGames()) return;
        const winner = teamSide(draft, team);
        props.onUpdateDraftMetadata(draft.Draft.id, {
            winner: draft.Draft.winner === winner ? null : winner
        });
    };

    return (
        <div
            data-group-id={props.group.id}
            class="group-container absolute z-20 rounded-xl border-2 border-darius-border bg-darius-card/90 shadow-xl"
            style={{
                // World coordinates — .canvas-world applies the viewport transform.
                left: `${props.group.positionX}px`,
                top: `${props.group.positionY}px`,
                // The arithmetic IS the width, not a prediction of it. With
                // SERIES_PADDING_X at 0 the header's intrinsic width would
                // otherwise widen this shrink-to-fit frame past what
                // getSeriesGroupDimensions reports, and footprintOf would then
                // allocate the series too few columns — a silent overlap.
                width: `${groupDimensions().width}px`,
                outline: props.isSelected?.()
                    ? `${scaledStrokePx(3, props.zoom())}px solid rgb(155 80 192)`
                    : undefined
            }}
        >
            {/* Zoomed out, one band covers the header AND the per-game panels:
                the whole strip above the cards, which is unreadable there
                anyway. Both stay mounted but `invisible` underneath. */}
            <Show when={zoomedOut()}>
                <ZoomedOutGroupBand
                    bandPx={groupInsetPx(props.group) - GROUP_BORDER_WIDTH}
                    widthPx={groupDimensions().width}
                    onMouseDown={(e) => props.onGroupMouseDown(props.group.id, e)}
                >
                    <ZoomedOutBandName>{props.group.name}</ZoomedOutBandName>
                    <ZoomedOutBandDetail class="font-semibold text-darius-purple-bright">
                        {props.group.metadata.blueTeamName ?? "Team 1"}
                    </ZoomedOutBandDetail>
                    <span class="shrink-0 text-[0.75em] font-bold text-darius-text-primary">
                        {teamScore().blue}–{teamScore().red}
                    </span>
                    <ZoomedOutBandDetail class="font-semibold text-darius-crimson">
                        {props.group.metadata.redTeamName ?? "Team 2"}
                    </ZoomedOutBandDetail>
                    <ZoomedOutBandDetail
                        class={
                            isCompleted()
                                ? "text-darius-purple-bright"
                                : "text-darius-ember"
                        }
                    >
                        {isCompleted() ? "✓ Completed" : "● In progress"}
                    </ZoomedOutBandDetail>
                </ZoomedOutGroupBand>
            </Show>
            {/* Header */}
            <div
                class="flex items-center justify-between overflow-hidden rounded-t-xl border-b border-darius-border/80 bg-darius-bg/70 px-4"
                classList={{ invisible: zoomedOut() }}
                style={{
                    height: `${SERIES_HEADER_HEIGHT}px`,
                    cursor: props.canEdit() ? "move" : "default"
                }}
                onMouseDown={(e) => props.onGroupMouseDown(props.group.id, e)}
            >
                <div class="flex min-w-0 items-center gap-3">
                    <span class="min-w-0 truncate font-semibold text-darius-text-primary">
                        {props.group.name}
                    </span>

                    {/* Navigate to Series Overview */}
                    <Show when={supportsLiveSeries()}>
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                navigate(`/versus/${props.group.versus_draft_id}`);
                            }}
                            class="rounded p-1 text-darius-ember transition-colors hover:bg-darius-card-hover hover:text-darius-text-primary"
                            title="Go to series overview"
                        >
                            <ExternalLink size={16} />
                        </button>
                    </Show>

                    {/* Team Score */}
                    <div class="flex items-center gap-2 text-sm">
                        <span class="text-darius-purple-bright">
                            {props.group.metadata.blueTeamName ?? "Team 1"}
                        </span>
                        <span class="font-bold text-darius-text-primary">
                            {teamScore().blue} - {teamScore().red}
                        </span>
                        <span class="text-darius-crimson">
                            {props.group.metadata.redTeamName ?? "Team 2"}
                        </span>
                    </div>

                    {/*
                      Sent from the league (S3 D7): one truncating chip on the
                      header's single row. A second row would make the frame
                      taller than getSeriesGroupDimensions says, and a bulk-sent
                      column (rowStepFor) would overlap.
                    */}
                    <Show when={leagueImport()}>
                        {(imported) => (
                            <a
                                href={imported().esclubUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onMouseDown={(e) => e.stopPropagation()}
                                class="min-w-0 max-w-[18rem] shrink truncate rounded border border-darius-purple-bright/40 bg-darius-purple/20 px-2 py-0.5 text-xs text-darius-purple-bright transition-colors hover:bg-darius-purple/35 hover:text-darius-text-primary"
                                title="Open this series on esclub"
                            >
                                {importedHeaderLabel(imported())}
                            </a>
                        )}
                    </Show>
                </div>

                <div class="flex shrink-0 items-center gap-2">
                    {/* Versus Type Badge */}
                    <Show when={versusTypeLabel()}>
                        <span
                            class="rounded px-2 py-0.5 text-xs"
                            classList={{
                                "bg-darius-card-hover text-darius-text-secondary":
                                    props.group.metadata.seriesType === "standard",
                                "bg-darius-ember/20 text-darius-ember":
                                    props.group.metadata.seriesType === "fearless",
                                "bg-darius-crimson/20 text-darius-crimson":
                                    props.group.metadata.seriesType === "ironman"
                            }}
                        >
                            {versusTypeLabel()}
                        </span>
                    </Show>

                    {/*
                      Game type chip (D9), replacing the old Scrim/Competitive
                      badge. The old !isManualSeries() wrapper is gone on
                      purpose: manual series were excluded from that badge and
                      now show a chip like everything else.
                    */}
                    <GameTypeChip gameType={props.group.metadata.gameType} />

                    {/* Status Indicator */}
                    <Show
                        when={isCompleted()}
                        fallback={
                            <span class="flex items-center gap-1 text-xs text-darius-ember">
                                <span class="h-2 w-2 rounded-full bg-darius-ember" />
                                In Progress
                            </span>
                        }
                    >
                        <span class="flex items-center gap-1 text-xs text-darius-purple-bright">
                            {/* TODO: DRA-40 - Review: was filled icon */}
                            <Check size={12} />
                            Completed
                        </span>
                    </Show>

                    {/* Scout this team / matchup — read-only, so not canEdit-gated */}
                    <Show when={scoutLink()}>
                        {(link) => (
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    navigate(scoutLinkPath(link()));
                                }}
                                class="rounded p-1 text-darius-purple-bright transition-colors hover:bg-darius-card-hover hover:text-darius-text-primary"
                                title={scoutLabel()}
                            >
                                <Crosshair size={16} />
                            </button>
                        )}
                    </Show>

                    {/* Settings + Delete Buttons */}
                    <Show when={props.canEdit()}>
                        <Show when={leagueImport()}>
                            {(imported) => (
                                <button
                                    type="button"
                                    disabled={isRefreshing()}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        props.onRefreshFromLeague(props.group.id);
                                    }}
                                    class="rounded p-1 text-darius-purple-bright transition-colors hover:bg-darius-card-hover hover:text-darius-text-primary disabled:cursor-wait disabled:opacity-70"
                                    title={refreshButtonTitle(imported(), isRefreshing())}
                                    aria-label={refreshButtonTitle(
                                        imported(),
                                        isRefreshing()
                                    )}
                                >
                                    <RefreshCw
                                        size={16}
                                        class={isRefreshing() ? "animate-spin" : ""}
                                    />
                                </button>
                            )}
                        </Show>
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                props.onEditDisabledChampions(props.group.id);
                            }}
                            class="rounded p-1 text-darius-purple-bright transition-colors hover:bg-darius-card-hover hover:text-darius-text-primary"
                            title="Disabled champions"
                        >
                            <Settings size={16} />
                        </button>
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                props.onDeleteGroup(props.group.id);
                            }}
                            class="rounded p-1 text-darius-text-secondary transition-colors hover:bg-darius-card-hover hover:text-darius-crimson"
                            title="Remove series from canvas"
                        >
                            <Trash2 size={16} />
                        </button>
                    </Show>
                </div>
            </div>

            {/* Draft Cards Container - uses flexbox for layout */}
            <div
                class="flex items-start"
                classList={{
                    "cursor-grab": !props.isPanning,
                    "cursor-grabbing": props.isPanning
                }}
                style={{
                    padding: `${SERIES_PADDING_Y}px ${SERIES_PADDING_X}px`,
                    gap: `${SERIES_CARD_GAP}px`
                }}
                onMouseDown={(e) => {
                    const target = e.target;
                    if (
                        !(target instanceof Element) ||
                        !target.closest(
                            '[data-canvas-slot-root="true"], [data-canvas-drag-root="true"], input, button, select, textarea'
                        )
                    ) {
                        props.onBodyMouseDown(e);
                    }
                }}
            >
                <For each={sortedDrafts()}>
                    {(draft) => {
                        const [isSwapHovered, setIsSwapHovered] = createSignal(false);
                        // One tinted team panel (blue/red follows current side),
                        // owning that team's first-pick + winner toggles.
                        const panel = (team: 1 | 2) => {
                            const isBlue = () => teamSide(draft, team) === "blue";
                            const hasFirstPick = () => firstPickTeam(draft) === team;
                            const isWinner = () => winnerTeam(draft) === team;
                            return (
                                // Reorder via CSS `order` (blue-side left, red-side
                                // right) so the panels are never recreated on swap —
                                // recreating DOM under the cursor leaves the swap
                                // button's :hover/cursor stale until the next move.
                                <div
                                    class={`flex min-w-0 flex-1 flex-col gap-1.5 rounded-lg border p-2 transition-colors ${
                                        isBlue()
                                            ? "order-1 border-blue-500/40 bg-blue-500/10"
                                            : "order-3 border-red-500/40 bg-red-500/10"
                                    }`}
                                >
                                    <div class="flex items-center justify-between gap-1">
                                        <span
                                            class={`min-w-0 truncate text-xs font-bold ${
                                                isBlue()
                                                    ? "text-blue-200"
                                                    : "text-red-200"
                                            }`}
                                        >
                                            {teamNameForTeam(team)}
                                        </span>
                                        <Show when={isWinner()}>
                                            <Crown
                                                size={13}
                                                class="shrink-0 text-darius-ember"
                                            />
                                        </Show>
                                    </div>
                                    <span
                                        class={`text-[9px] font-semibold uppercase tracking-wider ${
                                            isBlue()
                                                ? "text-blue-400/80"
                                                : "text-red-400/80"
                                        }`}
                                    >
                                        {isBlue() ? "Blue side" : "Red side"}
                                    </span>
                                    <div class="mt-0.5 flex gap-1">
                                        <button
                                            type="button"
                                            disabled={!canEditGames()}
                                            onClick={() =>
                                                handleSetFirstPick(draft, team)
                                            }
                                            onMouseDown={(e) => e.stopPropagation()}
                                            class={`flex flex-1 items-center justify-center gap-1 rounded border px-1.5 py-1 text-[10px] font-semibold transition-colors disabled:cursor-not-allowed ${
                                                hasFirstPick()
                                                    ? "border-darius-crimson/70 bg-darius-crimson/15 text-darius-text-primary"
                                                    : "border-darius-border bg-darius-card/60 text-darius-text-secondary enabled:hover:border-darius-crimson/40"
                                            }`}
                                            title={gameControlTitle(
                                                `${teamNameForTeam(team)} first pick`
                                            )}
                                        >
                                            1st pick
                                        </button>
                                        <button
                                            type="button"
                                            disabled={!canEditGames()}
                                            onClick={() =>
                                                handleToggleWinner(draft, team)
                                            }
                                            onMouseDown={(e) => e.stopPropagation()}
                                            class={`flex flex-1 items-center justify-center gap-1 rounded border px-1.5 py-1 text-[10px] font-semibold transition-colors disabled:cursor-not-allowed ${
                                                isWinner()
                                                    ? "border-darius-ember/70 bg-darius-ember/20 text-darius-ember"
                                                    : "border-darius-border bg-darius-card/60 text-darius-text-secondary enabled:hover:border-darius-ember/40"
                                            }`}
                                            title={gameControlTitle(
                                                `Set ${teamNameForTeam(team)} as winner`
                                            )}
                                        >
                                            <Trophy size={11} />
                                            Won
                                        </button>
                                    </div>
                                </div>
                            );
                        };
                        return (
                            <div class="flex flex-col gap-2">
                                <div
                                    class="flex items-stretch gap-1.5"
                                    classList={{ invisible: zoomedOut() }}
                                    onMouseDown={(e) => e.stopPropagation()}
                                >
                                    {panel(1)}
                                    <div class="order-2 flex shrink-0 items-center">
                                        <button
                                            type="button"
                                            disabled={!canEditGames()}
                                            onClick={() => {
                                                setIsSwapHovered(false);
                                                handleSwapSides(draft);
                                            }}
                                            onMouseDown={(e) => {
                                                e.stopPropagation();
                                                // Don't let the click focus the button —
                                                // keeps it from sticking highlighted.
                                                e.preventDefault();
                                            }}
                                            onPointerEnter={() =>
                                                setIsSwapHovered(canEditGames())
                                            }
                                            onPointerMove={() =>
                                                setIsSwapHovered(canEditGames())
                                            }
                                            onPointerDown={() => setIsSwapHovered(false)}
                                            onPointerUp={() => setIsSwapHovered(false)}
                                            onPointerLeave={() => setIsSwapHovered(false)}
                                            onPointerCancel={() =>
                                                setIsSwapHovered(false)
                                            }
                                            class="cursor-pointer rounded-full border border-darius-border bg-darius-card p-1.5 text-darius-text-secondary transition-colors focus:outline-none focus-visible:border-darius-ember/60 focus-visible:text-darius-ember disabled:cursor-not-allowed disabled:opacity-50"
                                            classList={{
                                                "border-darius-ember/60 text-darius-ember":
                                                    isSwapHovered() && canEditGames()
                                            }}
                                            title={gameControlTitle("Swap sides")}
                                        >
                                            <ArrowLeftRight size={14} />
                                        </button>
                                    </div>
                                    {panel(2)}
                                </div>
                                {props.renderDraftCard(draft)}
                            </div>
                        );
                    }}
                </For>
            </div>

            {/* Group anchor points for connections */}
            <Show when={props.isConnectionMode && props.onSelectAnchor}>
                <GroupAnchorPoints
                    groupId={props.group.id}
                    width={groupDimensions().width}
                    height={groupDimensions().height}
                    zoom={props.zoom()}
                    onSelectAnchor={props.onSelectAnchor!}
                    isSelected={props.isGroupSelected ?? false}
                    sourceAnchor={props.sourceAnchor ?? null}
                />
            </Show>
        </div>
    );
};
