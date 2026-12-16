import {
    batch,
    createEffect,
    createMemo,
    createSignal,
    onCleanup,
    type Accessor
} from "solid-js";
import {
    childCardsOf,
    childGroupsOf,
    nodeSize,
    rootGroupsOf,
    type CanvasTree
} from "../utils/canvasTree";
import type { CardLayout } from "../utils/canvasCardLayout";
import { getDraftWorldPosition } from "../utils/canvasWorldPosition";
import { cardHeight, cardWidth } from "../utils/helpers";
import type { CanvasAnnotation, CanvasPoolPlacement } from "../utils/schemas";
import {
    commitPayload,
    frameUpdate,
    parentsToRefit,
    planMultiDrag,
    relayPayload,
    type MultiDragCommitPayload,
    type MultiDragPlan,
    type MultiDragRelayPayload
} from "../utils/canvasMultiDrag";
import {
    EMPTY_SELECTION,
    addItems,
    exceedsDragThreshold,
    isItemSelected,
    marqueeHits,
    pruneMissing,
    rectFromCorners,
    selectOnly,
    selectionItems,
    selectionSize,
    toggleItem,
    unionRect,
    type CanvasSelection,
    type SelectionItem,
    type WorldPoint,
    type WorldRect
} from "../utils/canvasSelection";

export type SelectionScreenRect = {
    left: number;
    top: number;
    width: number;
    height: number;
};

type SelectionDeps = {
    tree: Accessor<CanvasTree>;
    pools: Accessor<readonly CanvasPoolPlacement[]>;
    annotationSize: (annotation: CanvasAnnotation) => { width: number; height: number };
    poolSize: (id: string) => { width: number; height: number } | null;
    isAnnotationPinned: (id: string) => boolean;
    cardLayout: Accessor<CardLayout>;
    viewport: Accessor<{ x: number; y: number; zoom: number }>;
    screenToWorld: (x: number, y: number) => WorldPoint;
    canEdit: Accessor<boolean>;
    isConnectionMode: Accessor<boolean>;
    isLocalMode: Accessor<boolean>;
    writeDraft: (id: string, position: { positionX: number; positionY: number }) => void;
    writeAnnotation: (
        id: string,
        position: { positionX: number; positionY: number }
    ) => void;
    writePool: (id: string, position: { positionX: number; positionY: number }) => void;
    moveGroup: (id: string, dx: number, dy: number) => void;
    commit: (payload: MultiDragCommitPayload) => void;
    /**
     * Resolve where each dragged root lands (grid cell, free group, top level)
     * and persist it. When given, replaces `commit` + `resyncGroupSize` on drop.
     */
    commitDrop?: (plan: MultiDragPlan) => void;
    resyncGroupSize: (id: string) => void;
    // Rollbacks must bypass the frame throttle so observers cannot miss cancellation.
    emitSelectionMove: (payload: MultiDragRelayPayload, immediate?: boolean) => void;
    onSelect?: () => void;
    onFirstMarquee: () => void;
};

type Marquee = {
    startClient: WorldPoint;
    startWorld: WorldPoint;
    currentWorld: WorldPoint;
    base: CanvasSelection;
    scopeGroupId: string | null;
    active: boolean;
};
type MultiDrag = {
    pressed: SelectionItem;
    startClient: WorldPoint;
    startWorld: WorldPoint;
    plan: MultiDragPlan;
    applied: WorldPoint;
    moved: boolean;
    /** Started from the toolbar's Move handle: a click without a drag keeps
     *  the whole selection instead of narrowing it to the pressed item. */
    keepSelection?: boolean;
};

/** Canvas-wide selection. Store and persistence writes remain owned by Canvas. */
export const useCanvasSelection = (deps: SelectionDeps) => {
    const [rawSelection, setRawSelection] =
        createSignal<CanvasSelection>(EMPTY_SELECTION);
    const [marquee, setMarquee] = createSignal<Marquee | null>(null);
    const [multiDrag, setMultiDrag] = createSignal<MultiDrag | null>(null);
    const draftsById = createMemo(
        () => new Map(deps.tree().drafts.map((d) => [d.Draft.id, d]))
    );
    const groupsById = createMemo(
        () => new Map(deps.tree().groups.map((g) => [g.id, g]))
    );
    const draft = (id: string) => draftsById().get(id);
    const group = (id: string) => groupsById().get(id);
    const annotationsById = createMemo(
        () => new Map(deps.tree().annotations.map((a) => [a.id, a]))
    );
    const poolsById = createMemo(() => new Map(deps.pools().map((p) => [p.id, p])));
    const annotation = (id: string) => annotationsById().get(id);
    const pool = (id: string) => poolsById().get(id);
    const selection = createMemo(() => {
        if (deps.isConnectionMode()) return EMPTY_SELECTION;
        const drafts = draftsById();
        const groups = groupsById();
        const annotations = annotationsById();
        const pools = poolsById();
        return pruneMissing(
            rawSelection(),
            (id) => drafts.has(id),
            (id) => groups.has(id),
            (id) => annotations.has(id),
            (id) => pools.has(id)
        );
    });
    // Persist pruning so a later reuse of a deleted id cannot revive selection.
    createEffect(() => {
        const next = selection();
        setRawSelection(next);
        if (deps.isConnectionMode()) {
            setMarquee(null);
            setMultiDrag(null);
        }
    });
    const setSelection = (next: CanvasSelection) => {
        if (deps.isConnectionMode()) return;
        if (selectionSize(next)) deps.onSelect?.();
        setRawSelection(next);
    };
    const clearSelection = () => setRawSelection(EMPTY_SELECTION);
    const parentOf = (item: SelectionItem): string | null =>
        item.kind === "draft"
            ? (draft(item.id)?.group_id ?? null)
            : item.kind === "annotation"
              ? (annotation(item.id)?.group_id ?? null)
              : item.kind === "group"
                ? (group(item.id)?.parent_group_id ?? null)
                : null;
    const originOf = (item: SelectionItem): WorldPoint | null => {
        const row = current[item.kind](item.id);
        return row ? { x: row.positionX, y: row.positionY } : null;
    };
    const itemWorldRect = (item: SelectionItem): WorldRect | null => {
        if (item.kind === "annotation") {
            const row = annotation(item.id);
            if (!row) return null;
            const parent = row.group_id ? group(row.group_id) : undefined;
            const { width, height } = deps.annotationSize(row);
            return {
                x: row.positionX + (parent?.positionX ?? 0),
                y: row.positionY + (parent?.positionY ?? 0),
                width,
                height
            };
        }
        if (item.kind === "pool") {
            const row = pool(item.id);
            const size = deps.poolSize(item.id);
            return row && size ? { x: row.positionX, y: row.positionY, ...size } : null;
        }
        if (item.kind === "draft") {
            const row = draft(item.id);
            if (!row) return null;
            const parent = row.group_id ? group(row.group_id) : undefined;
            return {
                ...getDraftWorldPosition(
                    row,
                    parent,
                    parent?.type === "series" ? childCardsOf(deps.tree(), parent.id) : [],
                    deps.cardLayout()
                ),
                width: cardWidth(deps.cardLayout()),
                height: cardHeight(deps.cardLayout())
            };
        }
        const row = group(item.id);
        return row
            ? {
                  x: row.positionX,
                  y: row.positionY,
                  ...nodeSize(
                      deps.tree(),
                      { kind: "group", id: row.id, group: row },
                      deps.cardLayout()
                  )
              }
            : null;
    };
    const toScreen = (rect: WorldRect): SelectionScreenRect => {
        const vp = deps.viewport();
        return {
            left: (rect.x - vp.x) * vp.zoom,
            top: (rect.y - vp.y) * vp.zoom,
            width: rect.width * vp.zoom,
            height: rect.height * vp.zoom
        };
    };
    const items = createMemo(() => selectionItems(selection()));
    const isGestureActive = () => marquee() !== null || multiDrag() !== null;
    // Toolbar seam: bounds are unavailable during gestures, when the toolbar hides.
    const selectionWorldBounds = createMemo(() =>
        isGestureActive()
            ? null
            : unionRect(
                  items().flatMap((item) => {
                      const rect = itemWorldRect(item);
                      return rect ? [rect] : [];
                  })
              )
    );
    const selectionScreenBounds = createMemo(() => {
        const rect = selectionWorldBounds();
        return rect ? toScreen(rect) : null;
    });
    const marqueeScreenBounds = createMemo(() => {
        const state = marquee();
        return state?.active
            ? toScreen(rectFromCorners(state.startWorld, state.currentWorld))
            : null;
    });
    const current = {
        draft: (id: string) => draft(id) ?? null,
        group: (id: string) => group(id) ?? null,
        annotation: (id: string) => annotation(id) ?? null,
        pool: (id: string) => pool(id) ?? null
    };
    const handleSelectPress = (item: SelectionItem, e: MouseEvent): boolean => {
        if (e.button !== 0 || deps.isConnectionMode()) return false;
        deps.onSelect?.();
        const selected = selection();
        if (e.shiftKey) {
            e.preventDefault();
            setSelection(toggleItem(selected, item));
            return true;
        }
        if (!isItemSelected(selected, item)) {
            setSelection(selectOnly(item));
            return !deps.canEdit();
        }
        if (selectionSize(selected) === 1) return !deps.canEdit();
        e.preventDefault();
        beginMultiDrag(item, e, false);
        return true;
    };
    const beginMultiDrag = (
        item: SelectionItem,
        e: MouseEvent,
        keepSelection: boolean
    ) => {
        const plan = planMultiDrag(selection(), {
            originOf,
            ancestorGroupIds: (root) => {
                const ancestors: string[] = [];
                const seen = new Set<string>();
                let parent = parentOf(root);
                while (parent && !seen.has(parent)) {
                    ancestors.push(parent);
                    seen.add(parent);
                    parent = group(parent)?.parent_group_id ?? null;
                }
                return ancestors;
            },
            isPinned: (root) => {
                const parentId = parentOf(root);
                const parent = parentId ? group(parentId) : undefined;
                return (
                    !deps.canEdit() ||
                    (root.kind === "annotation" && deps.isAnnotationPinned(root.id)) ||
                    // Only series games stay put; everything else moves and
                    // the drop decides where it lands (`commitDrop`).
                    (!!parent && root.kind === "draft" && parent.type === "series")
                );
            }
        });
        setMultiDrag({
            pressed: item,
            startClient: { x: e.clientX, y: e.clientY },
            startWorld: deps.screenToWorld(e.clientX, e.clientY),
            plan,
            applied: { x: 0, y: 0 },
            moved: false,
            keepSelection
        });
    };
    /**
     * The toolbar's Move handle: drags the whole selection from a press on the
     * handle, the same gesture as pressing one of the selected items. False
     * when there is nothing to move.
     */
    const startSelectionDrag = (e: MouseEvent): boolean => {
        if (e.button !== 0 || deps.isConnectionMode() || !deps.canEdit()) return false;
        const [first] = selectionItems(selection());
        if (!first) return false;
        e.preventDefault();
        beginMultiDrag(first, e, true);
        return true;
    };
    const startMarquee = (e: MouseEvent) => {
        if (e.button !== 0 || deps.isConnectionMode()) return;
        e.preventDefault();
        deps.onSelect?.();
        const target = e.target instanceof Element ? e.target : null;
        const world = deps.screenToWorld(e.clientX, e.clientY);
        setMarquee({
            startClient: { x: e.clientX, y: e.clientY },
            startWorld: world,
            currentWorld: world,
            base: e.shiftKey ? selection() : EMPTY_SELECTION,
            scopeGroupId:
                target?.closest("[data-group-id]")?.getAttribute("data-group-id") ?? null,
            active: false
        });
    };
    const onMouseMove = (e: MouseEvent): boolean => {
        if (isGestureActive() && (e.buttons & 1) === 0) return finishGesture(e.shiftKey);
        const mq = marquee();
        if (mq) {
            if (
                !mq.active &&
                !exceedsDragThreshold(mq.startClient, { x: e.clientX, y: e.clientY }, 4)
            )
                return true;
            if (!mq.active) deps.onFirstMarquee();
            const world = deps.screenToWorld(e.clientX, e.clientY);
            const candidates: { item: SelectionItem; rect: WorldRect }[] = [];
            const tree = deps.tree();
            const scoped = [
                ...(mq.scopeGroupId === null
                    ? rootGroupsOf(tree)
                    : childGroupsOf(tree, mq.scopeGroupId)
                ).map((g): SelectionItem => ({ kind: "group", id: g.id })),
                ...tree.drafts
                    .filter((d) => (d.group_id ?? null) === mq.scopeGroupId)
                    .map((d): SelectionItem => ({ kind: "draft", id: d.Draft.id })),
                ...tree.annotations
                    .filter((a) => (a.group_id ?? null) === mq.scopeGroupId)
                    .map((a): SelectionItem => ({ kind: "annotation", id: a.id })),
                ...(mq.scopeGroupId === null
                    ? deps.pools().map((p): SelectionItem => ({ kind: "pool", id: p.id }))
                    : [])
            ];
            for (const item of scoped) {
                const rect = itemWorldRect(item);
                if (rect) candidates.push({ item, rect });
            }
            setMarquee({ ...mq, currentWorld: world, active: true });
            setSelection(
                addItems(
                    mq.base,
                    marqueeHits(candidates, rectFromCorners(mq.startWorld, world))
                )
            );
            return true;
        }
        const md = multiDrag();
        if (!md) return false;
        if (
            !exceedsDragThreshold(md.startClient, { x: e.clientX, y: e.clientY }, 4) &&
            !md.moved
        )
            return true;
        if (!deps.canEdit() || !md.plan.items.length) {
            setMultiDrag({ ...md, moved: true });
            return true;
        }
        const world = deps.screenToWorld(e.clientX, e.clientY);
        const delta = { x: world.x - md.startWorld.x, y: world.y - md.startWorld.y };
        const frame = frameUpdate(md.plan, delta, md.applied);
        batch(() => {
            for (const row of frame.drafts)
                if (draft(row.id)) {
                    deps.writeDraft(row.id, {
                        positionX: row.positionX,
                        positionY: row.positionY
                    });
                }
            for (const row of frame.groups) {
                const stored = group(row.id);
                if (!stored) continue;
                deps.moveGroup(row.id, row.frameDx, row.frameDy);
            }
            for (const row of frame.annotations)
                if (annotation(row.id)) deps.writeAnnotation(row.id, row);
            for (const row of frame.pools) if (pool(row.id)) deps.writePool(row.id, row);
            setMultiDrag({ ...md, applied: delta, moved: true });
        });
        if (!deps.isLocalMode()) deps.emitSelectionMove(relayPayload(md.plan, current));
        return true;
    };
    const finishGesture = (shiftKey = false): boolean => {
        const mq = marquee();
        if (mq) {
            setMarquee(null);
            if (!mq.active && !shiftKey) clearSelection();
            return true;
        }
        const md = multiDrag();
        if (!md) return false;
        setMultiDrag(null);
        if (!md.moved) {
            if (!md.keepSelection) setSelection(selectOnly(md.pressed));
        } else if (deps.canEdit() && deps.commitDrop) {
            deps.commitDrop(md.plan);
        } else if (deps.canEdit()) {
            const payload = commitPayload(md.plan, current);
            if (
                payload.positions.length ||
                payload.groups.length ||
                payload.annotations?.length ||
                payload.pools?.length
            ) {
                deps.commit(payload);
                for (const id of parentsToRefit(md.plan, parentOf))
                    deps.resyncGroupSize(id);
            }
        }
        return true;
    };
    const onMouseUp = (e: MouseEvent): boolean =>
        e.button === 0 ? finishGesture(e.shiftKey) : false;
    const onBlur = () => finishGesture();
    window.addEventListener("blur", onBlur);
    onCleanup(() => window.removeEventListener("blur", onBlur));
    const cancelGesture = () => {
        const mq = marquee();
        const md = multiDrag();
        batch(() => {
            if (mq) setSelection(mq.base);
            if (md?.moved) {
                for (const { item, originX, originY } of md.plan.items) {
                    if (item.kind === "draft" && draft(item.id)) {
                        deps.writeDraft(item.id, {
                            positionX: originX,
                            positionY: originY
                        });
                    } else if (item.kind === "group" && group(item.id)) {
                        deps.moveGroup(item.id, -md.applied.x, -md.applied.y);
                    } else if (item.kind === "annotation" && annotation(item.id)) {
                        deps.writeAnnotation(item.id, {
                            positionX: originX,
                            positionY: originY
                        });
                    } else if (item.kind === "pool" && pool(item.id)) {
                        deps.writePool(item.id, {
                            positionX: originX,
                            positionY: originY
                        });
                    }
                }
            }
            setMarquee(null);
            setMultiDrag(null);
        });
        if (deps.canEdit() && !deps.isLocalMode() && md?.moved && md.plan.items.length)
            deps.emitSelectionMove(relayPayload(md.plan, current), true);
    };
    const isDragging = (item: SelectionItem): boolean => {
        const state = multiDrag();
        return (
            !!state &&
            state.plan.items.some(
                ({ item: root }) => root.kind === item.kind && root.id === item.id
            )
        );
    };
    return {
        selection,
        selectionItems: items,
        selectionWorldBounds,
        selectionScreenBounds,
        worldRectOf: itemWorldRect,
        isGestureActive,
        setSelection,
        clearSelection,
        cancelGesture,
        handleSelectPress,
        startSelectionDrag,
        startMarquee,
        onMouseMove,
        onMouseUp,
        marqueeScreenBounds,
        isDragging
    };
};
