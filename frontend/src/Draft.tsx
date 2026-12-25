import {
    For,
    Index,
    onCleanup,
    createMemo,
    createSignal,
    createEffect,
    Resource,
    Setter,
    Suspense,
    Switch,
    Match,
    JSX,
    Show,
    untrack
} from "solid-js";
import {
    championCategories,
    champions,
    resolveChampion,
    resolveChampionId
} from "./utils/constants";
import { useNavigate, useParams } from "@solidjs/router";
import { useCanvasSocket } from "./providers/CanvasSocketProvider";
import { FilterBar } from "./components/FilterBar";
import { RoleFilter } from "./components/RoleFilter";
import {
    createDraggable,
    createDroppable,
    DragDropProvider,
    DragDropSensors,
    DragEventHandler,
    DragOverlay
} from "@thisbeyond/solid-dnd";
import type { Draft as DraftType } from "./utils/schemas";
import { CanvasDraftUpdateSchema, DraftSchema } from "./utils/schemas";
import BlankSquare from "/src/assets/BlankSquare.webp";
import { tileFetchPriority } from "./utils/championTilePriority";
import { SelectTheme } from "./utils/selectTheme";
import { useMultiFilterableItems } from "./hooks/useFilterableItems";

type draggableProps = {
    name: string;
    children: JSX.Element;
};
const DraggableWrapper = (props: draggableProps) => {
    const draggable = createDraggable(props.name);

    return (
        <div use:draggable class="draggable w-full">
            {props.children}
        </div>
    );
};

type droppableProps = {
    id: number;
    children: JSX.Element;
};
const Droppable = (props: droppableProps) => {
    const droppable = createDroppable(props.id);

    return (
        <div
            use:droppable
            class="droppable w-fit"
            classList={{ "!droppable-accept": droppable.isActiveDroppable }}
        >
            {props.children}
        </div>
    );
};

type props = {
    draft: Resource<DraftType | null | undefined>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mutate: Setter<any>;
    isLocked?: boolean;
    blueTeamName?: string;
    redTeamName?: string;
    theme?: SelectTheme;
    restrictedChampions?: () => string[];
    disabledChampions?: () => string[];
    restrictedChampionSourceMap?: () => Map<string, string>;
};

function Draft(props: props) {
    const params = useParams();
    const navigate = useNavigate();
    const {
        socket: socketAccessor,
        connectionStatus,
        pickSync,
        pickSyncVersion
    } = useCanvasSocket();
    const displayedDraft = createMemo(() => {
        pickSyncVersion();
        const draft = props.draft();
        return draft?.type === "canvas" ? pickSync.merge(draft) : draft;
    });
    createEffect(() => {
        pickSyncVersion();
        untrack(() => {
            const draft = props.draft();
            if (draft?.type === "canvas") props.mutate(pickSync.merge(draft));
        });
    });
    const activeDraftId = createMemo(() => props.draft()?.id);
    const [selectedChampion, setSelectedChampion] = createSignal("");
    const [currentDragged, setCurrentDragged] = createSignal("");
    const [anonDraft, setAnonDraft] = createSignal<boolean>(true);
    let filterInputRef: HTMLInputElement | undefined;
    const {
        searchText,
        setSearchText,
        selectedCategories,
        toggleCategory,
        filteredItems: filteredChampions,
        categories: championCategoryList,
        clearCategories
    } = useMultiFilterableItems({
        items: champions,
        categoryMap: championCategories
    });

    const handleSearchInput = (value: string) => {
        setSearchText(value);
    };

    const handleFilterKeyDown = (e: KeyboardEvent) => {
        const active = document.activeElement;
        if (
            active &&
            active !== filterInputRef &&
            (active.tagName === "INPUT" ||
                active.tagName === "TEXTAREA" ||
                active.tagName === "SELECT")
        ) {
            return;
        }

        if (e.key === "Escape") {
            if (searchText() !== "") {
                handleSearchInput("");
                filterInputRef?.blur();
                e.preventDefault();
            }
            return;
        }

        if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) {
            return;
        }

        if (document.activeElement === filterInputRef) return;

        e.preventDefault();
        handleSearchInput(searchText() + e.key);
        filterInputRef?.focus();
    };

    window.addEventListener("keydown", handleFilterKeyDown);
    onCleanup(() => window.removeEventListener("keydown", handleFilterKeyDown));

    createEffect(() => {
        const holdDraft = displayedDraft();
        if (holdDraft && anonDraft()) {
            setAnonDraft(false);
            navigate(`/canvas/${params.id}/draft/${holdDraft.id}`, { replace: true });
        }
    });

    // The provider receives draft updates and keys them by draft ID. This
    // view's memo overlays pending edits on that confirmed state.
    createEffect(() => {
        const socket = socketAccessor();
        if (!socket) return;
        const onDraftUpdate = (raw: unknown) => {
            const current = props.draft();
            const update = CanvasDraftUpdateSchema.safeParse(raw);
            if (!current || !update.success || update.data.id !== current.id) return;
            // Full responses also carry renamed metadata. Versus drafts keep
            // their existing live updates and do not use the canvas edit queue.
            const full = DraftSchema.safeParse(raw);
            const incoming = full.success ? full.data : { ...current, ...update.data };
            props.mutate(
                incoming.type === "canvas" ? pickSync.merge(incoming) : incoming
            );
        };
        socket.on("draftUpdate", onDraftUpdate);
        onCleanup(() => socket.off("draftUpdate", onDraftUpdate));
    });

    createEffect(() => {
        const socket = socketAccessor();
        const draftId = activeDraftId();
        if (!socket || !draftId || connectionStatus() !== "connected") return;
        socket.emit("joinRoom", draftId);
        onCleanup(() => {
            if (socket.connected) socket.emit("leaveRoom", draftId);
        });
    });

    const handlePick = (index: number, championId: string) => {
        if (props.isLocked) return;
        const currentDraft = displayedDraft();
        if (!currentDraft) return;
        const holdPicks = [
            ...currentDraft.picks.map((pick: string) =>
                resolveChampionId(pick) === championId ? "" : pick
            )
        ];
        if (index !== -1) {
            holdPicks[index] = championId;
        }
        const changes = holdPicks.flatMap((championId, index) =>
            championId === currentDraft.picks[index] ? [] : [{ index, championId }]
        );
        if (currentDraft.type === "canvas") {
            pickSync.edit(currentDraft, changes);
        } else {
            props.mutate({ ...currentDraft, picks: holdPicks });
            socketAccessor()?.emit("newDraft", { picks: holdPicks, id: currentDraft.id });
        }
        setSelectedChampion("");
        setCurrentDragged("");
    };

    const handleSelect = (index: number) => {
        const currentDraft = displayedDraft();
        if (!currentDraft) return;
        if (selectedChampion() !== "" || currentDraft.picks[index] !== "") {
            handlePick(index, selectedChampion());
        }
    };

    const onDragStart: DragEventHandler = (args) => {
        if (props.isLocked) return;
        setCurrentDragged(String(args.draggable.id).split("-")[1]);
    };

    // Clear activeChamp when drag ends
    const onDragEnd: DragEventHandler = (event) => {
        if (props.isLocked) return;
        if (event.droppable) {
            handlePick(Number(event.droppable.id), currentDragged());
        } else {
            setCurrentDragged("");
        }
    };

    const tableClass = (champId: string) => {
        if (
            (props.disabledChampions?.() ?? []).map(resolveChampionId).includes(champId)
        ) {
            return "block w-full border-2 border-black brightness-[30%] cursor-not-allowed";
        }
        if (
            (props.restrictedChampions?.() ?? []).map(resolveChampionId).includes(champId)
        ) {
            return "block w-full border-2 border-black brightness-[30%] cursor-not-allowed";
        }
        if (selectedChampion() === champId) {
            return "block w-full border-2 border-darius-purple-bright hover:cursor-move";
        } else if (displayedDraft()?.picks.map(resolveChampionId).includes(champId)) {
            return "block w-full border-2 border-gray-950 brightness-[30%]";
        }
        return "block w-full border-2 border-black hover:cursor-move";
    };

    const picksClasses = (champ: string, side: "team1" | "team2") => {
        const borderColor =
            side === "team1" ? "border-darius-crimson" : "border-darius-ember";
        return champ === "" && selectedChampion() === ""
            ? `aspect-square w-[min(8vw,120px)] border-2 ${borderColor}`
            : `aspect-square w-[min(8vw,120px)] border-2 ${borderColor} hover:cursor-pointer`;
    };
    const bansClasses = (champ: string, side: "team1" | "team2") => {
        const borderColor =
            side === "team1" ? "border-darius-crimson" : "border-darius-ember";
        return champ === "" && selectedChampion() === ""
            ? `aspect-square w-[min(6vw,120px)] border-2 ${borderColor}`
            : `aspect-square w-[min(6vw,120px)] border-2 ${borderColor} hover:cursor-pointer`;
    };

    const handleSelectedChamp = (champ: string) => {
        if (props.isLocked) return;
        if (unavailableSet().has(champ)) return;
        if (!displayedDraft()?.picks.map(resolveChampionId).includes(champ)) {
            setSelectedChampion(champ);
        }
    };

    const getDraftPositionText = (pickIndex: number): string => {
        if (pickIndex < 5) return `T1 B${pickIndex + 1}`;
        if (pickIndex < 10) return `T2 B${pickIndex - 4}`;
        if (pickIndex < 15) return `T1 P${pickIndex - 9}`;
        return `T2 P${pickIndex - 14}`;
    };

    const getChampionOverlayLabel = (champId: string): string | null => {
        const currentPickIndex =
            displayedDraft()?.picks.map(resolveChampionId).indexOf(champId) ?? -1;
        if (currentPickIndex >= 0) {
            return getDraftPositionText(currentPickIndex);
        }

        const restrictedSource = props.restrictedChampionSourceMap?.().get(champId);
        if (restrictedSource) {
            return restrictedSource;
        }

        if ((props.disabledChampions?.() ?? []).includes(champId)) {
            return "Disabled";
        }

        return null;
    };

    const championTileTitle = (champName: string, champId: string): string => {
        const currentPickIndex =
            displayedDraft()?.picks.map(resolveChampionId).indexOf(champId) ?? -1;
        if (currentPickIndex >= 0) {
            return `${champName} - ${getDraftPositionText(currentPickIndex)}`;
        }

        const restrictedSource = props.restrictedChampionSourceMap?.().get(champId);
        if (restrictedSource) {
            return `${champName} - Restricted by ${restrictedSource}`;
        }

        if ((props.disabledChampions?.() ?? []).includes(champId)) {
            return `${champName} - Disabled`;
        }

        return champName;
    };

    const champNumberToImg = (champ: string) => {
        return champ === "" ? "" : (resolveChampion(champ)?.img ?? "");
    };

    const unavailableSet = createMemo(() => {
        const set = new Set<string>();
        for (const id of props.restrictedChampions?.() ?? [])
            set.add(resolveChampionId(id));
        for (const id of props.disabledChampions?.() ?? [])
            set.add(resolveChampionId(id));
        return set;
    });

    const ChampionTile = (tileProps: {
        champId: string;
        champName: string;
        img: string;
        priority: "high" | "low";
        class?: string;
        className?: string;
        onClick: () => void;
    }) => (
        <div class="relative">
            <img
                class={tileProps.class ?? tileProps.className}
                src={tileProps.img}
                fetchpriority={tileProps.priority}
                decoding="async"
                onClick={tileProps.onClick}
                draggable="false"
                title={championTileTitle(tileProps.champName, tileProps.champId)}
            />
            <Show when={getChampionOverlayLabel(tileProps.champId)}>
                {(label) => (
                    <div class="pointer-events-none absolute inset-x-0 bottom-0 bg-darius-bg/85 px-1 py-0.5 text-center text-[10px] font-semibold leading-tight text-darius-text-primary">
                        <span class="block truncate">{label()}</span>
                    </div>
                )}
            </Show>
        </div>
    );

    return (
        <div class="flex h-full w-full flex-col px-2" draggable="false">
            <Suspense fallback={<div>Loading...</div>}>
                <DragDropProvider onDragEnd={onDragEnd} onDragStart={onDragStart}>
                    <Show when={currentDragged() !== ""}>
                        <DragOverlay>
                            <img
                                class="w-[min(8vw,120px)]"
                                src={champNumberToImg(currentDragged())}
                                onClick={() =>
                                    handleSelectedChamp(String(currentDragged()))
                                }
                                draggable="false"
                            />
                        </DragOverlay>
                    </Show>
                    <DragDropSensors />
                    <Switch>
                        <Match when={props.draft.error}>
                            <span>Error: {props.draft.error.message}</span>
                        </Match>
                        <Match when={displayedDraft()}>
                            <div class="mb-2 flex items-center justify-between rounded bg-darius-card-hover/50 px-4 py-2">
                                <span class="text-lg font-semibold text-darius-crimson">
                                    {props.blueTeamName ?? "Team 1"}
                                </span>
                                <Show when={props.isLocked}>
                                    <span
                                        class="cursor-help rounded bg-darius-border/30 px-2 py-1 text-sm text-darius-text-secondary"
                                        title="Imported from versus series. Cannot be edited."
                                    >
                                        Locked
                                    </span>
                                </Show>
                                <span class="text-lg font-semibold text-darius-ember">
                                    {props.redTeamName ?? "Team 2"}
                                </span>
                            </div>
                            <div class="flex w-full justify-center self-center pt-2">
                                <div
                                    class="flex w-full justify-between self-center"
                                    classList={{ "pointer-events-none": props.isLocked }}
                                >
                                    {/* All 10 bans */}
                                    <Index
                                        each={(displayedDraft()?.picks ?? []).slice(
                                            0,
                                            10
                                        )}
                                    >
                                        {(each, index) => {
                                            const side = index < 5 ? "team1" : "team2";
                                            const borderColor =
                                                side === "team1"
                                                    ? "border-darius-crimson"
                                                    : "border-darius-ember";
                                            return (
                                                <>
                                                    <Droppable id={index}>
                                                        <Show
                                                            when={each()}
                                                            keyed
                                                            fallback={
                                                                <div
                                                                    class={`aspect-square w-[min(6vw,120px)] border-2 ${borderColor}`}
                                                                >
                                                                    <img
                                                                        src={BlankSquare}
                                                                        draggable="false"
                                                                        onClick={() =>
                                                                            handleSelect(
                                                                                index
                                                                            )
                                                                        }
                                                                    />
                                                                </div>
                                                            }
                                                        >
                                                            <DraggableWrapper
                                                                name={`banned-${each()}`}
                                                            >
                                                                <div
                                                                    class={bansClasses(
                                                                        each(),
                                                                        side
                                                                    )}
                                                                    onClick={() =>
                                                                        handleSelect(
                                                                            index
                                                                        )
                                                                    }
                                                                >
                                                                    <img
                                                                        src={champNumberToImg(
                                                                            each()
                                                                        )}
                                                                        draggable="false"
                                                                    />
                                                                </div>
                                                            </DraggableWrapper>
                                                        </Show>
                                                    </Droppable>
                                                    {index === 4 && (
                                                        <div class="inline-block min-h-max w-0.5 self-stretch bg-darius-border" />
                                                    )}
                                                </>
                                            );
                                        }}
                                    </Index>
                                </div>
                            </div>
                            <div class="flex min-h-0 w-full flex-1 justify-evenly self-center pt-4">
                                <div
                                    class="flex flex-col justify-between gap-1 pb-8"
                                    classList={{ "pointer-events-none": props.isLocked }}
                                >
                                    {/* Blue Side Champions */}
                                    <Index
                                        each={(displayedDraft()?.picks ?? []).slice(
                                            10,
                                            15
                                        )}
                                    >
                                        {(each, index) => (
                                            <Droppable id={index + 10}>
                                                <Show
                                                    when={each()}
                                                    keyed
                                                    fallback={
                                                        <div class="aspect-square w-[min(8vw,120px)] border-2 border-darius-crimson">
                                                            <img
                                                                src={BlankSquare}
                                                                draggable="false"
                                                                onClick={() =>
                                                                    handleSelect(
                                                                        index + 10
                                                                    )
                                                                }
                                                            />
                                                        </div>
                                                    }
                                                >
                                                    <DraggableWrapper
                                                        name={`picked-${each()}`}
                                                    >
                                                        <div
                                                            class={picksClasses(
                                                                each(),
                                                                "team1"
                                                            )}
                                                            onClick={() =>
                                                                handleSelect(index + 10)
                                                            }
                                                        >
                                                            <img
                                                                src={champNumberToImg(
                                                                    each()
                                                                )}
                                                                draggable="false"
                                                            />
                                                        </div>
                                                    </DraggableWrapper>
                                                </Show>
                                            </Droppable>
                                        )}
                                    </Index>
                                </div>
                                <div class="flex min-h-0 w-[min(40vw,600px)] flex-col">
                                    <div class="rounded-t-md border-b border-darius-border bg-darius-card-hover px-4 py-3">
                                        <FilterBar
                                            searchText={searchText}
                                            onSearchChange={handleSearchInput}
                                            searchPlaceholder="Search champions..."
                                            accent={props.theme}
                                            inputRef={(el) => {
                                                filterInputRef = el;
                                            }}
                                        />
                                        <RoleFilter
                                            categories={championCategoryList}
                                            selectedCategories={selectedCategories}
                                            onToggle={toggleCategory}
                                            onClearAll={clearCategories}
                                            theme={props.theme}
                                        />
                                    </div>
                                    <div class="custom-scrollbar min-h-0 flex-1 overflow-auto">
                                        <Droppable id={-1}>
                                            <div
                                                class="grid grid-cols-5 gap-0"
                                                classList={{
                                                    "pointer-events-none opacity-60":
                                                        props.isLocked
                                                }}
                                            >
                                                {/* Table Search Results */}
                                                <For each={filteredChampions()}>
                                                    {({ item: champ }, index) => (
                                                        <>
                                                            <DraggableWrapper
                                                                name={`unpicked-${champ.id}`}
                                                            >
                                                                <ChampionTile
                                                                    champId={champ.id}
                                                                    champName={champ.name}
                                                                    img={champ.img}
                                                                    priority={tileFetchPriority(
                                                                        index()
                                                                    )}
                                                                    class={tableClass(
                                                                        champ.id
                                                                    )}
                                                                    onClick={() =>
                                                                        handleSelectedChamp(
                                                                            champ.id
                                                                        )
                                                                    }
                                                                />
                                                            </DraggableWrapper>
                                                        </>
                                                    )}
                                                </For>
                                            </div>
                                        </Droppable>
                                    </div>
                                </div>
                                <div
                                    class="flex flex-col justify-between gap-1 pb-8"
                                    classList={{ "pointer-events-none": props.isLocked }}
                                >
                                    {/* Red Side Champions */}
                                    <Index
                                        each={(displayedDraft()?.picks ?? []).slice(
                                            15,
                                            20
                                        )}
                                    >
                                        {(each, index) => (
                                            <Droppable id={index + 15}>
                                                <Show
                                                    when={each()}
                                                    keyed
                                                    fallback={
                                                        <div class="aspect-square w-[min(8vw,120px)] border-2 border-darius-ember">
                                                            <img
                                                                src={BlankSquare}
                                                                draggable="false"
                                                                onClick={() =>
                                                                    handleSelect(
                                                                        index + 15
                                                                    )
                                                                }
                                                            />
                                                        </div>
                                                    }
                                                >
                                                    <DraggableWrapper
                                                        name={`picked-${each()}`}
                                                    >
                                                        <div
                                                            class={picksClasses(
                                                                each(),
                                                                "team2"
                                                            )}
                                                            onClick={() =>
                                                                handleSelect(index + 15)
                                                            }
                                                        >
                                                            <img
                                                                src={champNumberToImg(
                                                                    each()
                                                                )}
                                                                draggable="false"
                                                            />
                                                        </div>
                                                    </DraggableWrapper>
                                                </Show>
                                            </Droppable>
                                        )}
                                    </Index>
                                </div>
                            </div>
                        </Match>
                    </Switch>
                </DragDropProvider>
            </Suspense>
        </div>
    );
}

export default Draft;
