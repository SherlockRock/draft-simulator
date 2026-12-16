// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { buildToolbarModel, type ToolbarContext } from "./canvasToolbarActions";
import type { CanvasDraft, CanvasGroup } from "../utils/schemas";

const draft = (id: string, over: Partial<CanvasDraft> = {}): CanvasDraft => ({
    draft_id: id,
    positionX: 0,
    positionY: 0,
    group_id: null,
    source_type: "canvas",
    Draft: { id, name: `Draft ${id}`, picks: Array(20).fill(""), type: "canvas" },
    ...over
});
const group = (id: string, over: Partial<CanvasGroup> = {}): CanvasGroup => ({
    id,
    canvas_id: "c",
    name: `Group ${id}`,
    type: "custom",
    positionX: 0,
    positionY: 0,
    parent_group_id: null,
    metadata: {},
    ...over
});

const ctxWith = (
    rows: { drafts?: CanvasDraft[]; groups?: CanvasGroup[] },
    canEdit = true
): ToolbarContext => {
    const fn = () => vi.fn();
    return {
        canEdit,
        canSavePools: true,
        draft: (id) => rows.drafts?.find((d) => d.Draft.id === id),
        group: (id) => rows.groups?.find((g) => g.id === id),
        annotation: () => undefined,
        pool: () => undefined,
        zoomTo: fn(),
        openDraft: fn(),
        renameDraft: fn(),
        duplicateDraft: fn(),
        deleteDraft: fn(),
        newDraftIn: fn(),
        setTeamNames: fn(),
        groupSettings: fn(),
        moveToTopLevel: fn(),
        viewSeries: fn(),
        refreshFromLeague: fn(),
        scoutSeries: fn(),
        openOnEsclub: fn(),
        deleteGroup: fn(),
        editNote: fn(),
        duplicateNote: fn(),
        deleteNote: fn(),
        renamePool: fn(),
        editPool: fn(),
        savePool: fn(),
        deletePool: fn(),
        startSelectionDrag: fn(),
        groupSelection: fn(),
        moveTargets: vi.fn(() => []),
        deleteSelection: fn()
    };
};
const ids = (model: ReturnType<typeof buildToolbarModel>) =>
    model?.actions.map((a) => a.id);

describe("buildToolbarModel", () => {
    it("a draft gets open/zoom/rename/move/duplicate/delete, named in the heading", () => {
        const model = buildToolbarModel(ctxWith({ drafts: [draft("d")] }), [
            { kind: "draft", id: "d" }
        ]);
        expect(model?.heading).toBe("Draft d");
        expect(ids(model)).toEqual([
            "open",
            "zoom",
            "rename",
            "move-to-group",
            "duplicate",
            "delete"
        ]);
    });

    it("view-only users only get navigation", () => {
        const model = buildToolbarModel(ctxWith({ drafts: [draft("d")] }, false), [
            { kind: "draft", id: "d" }
        ]);
        expect(ids(model)).toEqual(["open", "zoom"]);
    });

    it("a series game can't be duplicated or deleted on its own; a locked one can't be renamed", () => {
        const ctx = ctxWith({
            drafts: [draft("g", { group_id: "s", is_locked: true })],
            groups: [group("s", { type: "series" })]
        });
        expect(ids(buildToolbarModel(ctx, [{ kind: "draft", id: "g" }]))).toEqual([
            "open",
            "zoom"
        ]);
    });

    it("groups: custom actions, nested gets top-level, series gets view/remove", () => {
        const ctx = ctxWith({
            groups: [
                group("n", { parent_group_id: "p" }),
                group("s", {
                    type: "series",
                    versus_draft_id: "v",
                    metadata: { origin: "live" }
                })
            ]
        });
        expect(ids(buildToolbarModel(ctx, [{ kind: "group", id: "n" }]))).toEqual([
            "zoom",
            "edit",
            "new-draft",
            "team-names",
            "move-to-group",
            "top-level",
            "delete"
        ]);
        const series = buildToolbarModel(ctx, [{ kind: "group", id: "s" }]);
        expect(ids(series)).toEqual([
            "view-series",
            "zoom",
            "edit",
            "move-to-group",
            "delete"
        ]);
        expect(series?.actions.at(-1)?.label).toBe("Remove series");
    });

    it("a series gets Scout (rostered teams) and Open on esclub (league import), even read-only", () => {
        const rostered = {
            id: "t1",
            owner_id: "u",
            name: "Aurora",
            region: "euw",
            TeamPlayers: [
                {
                    id: "p",
                    team_id: "t1",
                    role: "mid",
                    gameName: "A",
                    tagLine: "1",
                    ordinal: 0
                }
            ]
        } as CanvasGroup["Team1"];
        const s = group("s", {
            type: "series",
            Team1: rostered,
            LeagueImport: {
                esclubUrl: "https://example.invalid/serie/1"
            } as CanvasGroup["LeagueImport"]
        });
        for (const canEdit of [true, false]) {
            const ctx = ctxWith({ groups: [s] }, canEdit);
            const model = buildToolbarModel(ctx, [{ kind: "group", id: "s" }]);
            expect(ids(model)?.slice(0, 3)).toEqual(["scout", "esclub", "zoom"]);
            expect(model?.actions[0].label).toBe("Scout Aurora");
            model?.actions[0].onClick?.();
            model?.actions[1].onClick?.();
            expect(ctx.scoutSeries).toHaveBeenCalledWith(s);
            expect(ctx.openOnEsclub).toHaveBeenCalledWith(s);
        }
        // Neither for a plain series.
        const plain = ctxWith({ groups: [group("p", { type: "series" })] });
        const ids2 = ids(buildToolbarModel(plain, [{ kind: "group", id: "p" }]));
        expect(ids2).not.toContain("scout");
        expect(ids2).not.toContain("esclub");
    });

    it("several items get zoom/group/move/delete; move targets resolve lazily", () => {
        const ctx = ctxWith({ drafts: [draft("a"), draft("b")] });
        const model = buildToolbarModel(ctx, [
            { kind: "draft", id: "a" },
            { kind: "draft", id: "b" }
        ]);
        expect(model?.heading).toBe("2 selected");
        expect(ids(model)).toEqual(["move", "zoom", "group", "move-to-group", "delete"]);
        // Move is an icon-only drag handle, not a click.
        const move = model!.actions.find((a) => a.id === "move")!;
        expect(move.onClick).toBeUndefined();
        expect(move.showLabel).toBeFalsy();
        expect(move.leading).toBe(true);
        const press = new MouseEvent("mousedown");
        move.onDragStart!(press);
        expect(ctx.startSelectionDrag).toHaveBeenCalledWith(press);
        expect(ctx.moveTargets).not.toHaveBeenCalled();
        model?.actions.find((a) => a.id === "move-to-group")?.menu?.items();
        expect(ctx.moveTargets).toHaveBeenCalledOnce();
    });

    it("nothing for an empty target or a row that's gone", () => {
        expect(buildToolbarModel(ctxWith({}), [])).toBeNull();
        expect(buildToolbarModel(ctxWith({}), [{ kind: "draft", id: "x" }])).toBeNull();
    });
});
