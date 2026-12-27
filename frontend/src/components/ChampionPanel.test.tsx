// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { batch, createMemo, createSignal } from "solid-js";
import { ChampionPanel } from "./ChampionPanel";
import { champions } from "../utils/constants";
import type { draft } from "../utils/schemas";

vi.mock("lucide-solid", () => ({ X: () => null }));

afterEach(cleanup);

function makeDraft(picks: string[]): draft {
    return {
        id: "d1",
        name: "Game 1",
        public: false,
        picks,
        owner_id: null,
        type: "versus",
        seriesIndex: 0,
        firstPick: "blue",
        blueSideTeam: 1
    };
}

// Mirrors VersusDraftView: every draft update replaces the picks array and
// recomputes restrictedChampions as a fresh array, even when nothing in it
// changed.
function renderPanel() {
    const [picks, setPicks] = createSignal<string[]>(Array(20).fill(""));
    const [restrictedSource, setRestrictedSource] = createSignal<string[]>([]);
    const result = render(() => {
        const restricted = createMemo(() => restrictedSource().slice());
        return (
            <ChampionPanel
                restrictionGroups={() => []}
                restrictedChampions={restricted}
                restrictedChampionMap={() => new Map()}
                disabledChampions={() => []}
                draft={() => makeDraft(picks())}
                showBansInRestrictions={() => false}
                isMyTurn={() => true}
                isPaused={() => false}
                getCurrentPendingChampion={() => null}
                onChampionSelect={() => {}}
            />
        );
    });
    const pick = (slot: number, id: string) => {
        const next = picks().slice();
        next[slot] = id;
        batch(() => {
            setPicks(next);
            setRestrictedSource(restrictedSource().slice());
        });
    };
    return { ...result, pick, setRestrictedSource };
}

function championButton(container: HTMLElement, name: string): HTMLButtonElement {
    const img = container.querySelector(`button > img[alt="${CSS.escape(name)}"]`);
    const button = img?.parentElement;
    if (!(button instanceof HTMLButtonElement)) throw new Error(`no button for ${name}`);
    return button;
}

describe("ChampionPanel available grid", () => {
    it("keeps every champion button and image node across a pick", () => {
        const { container, pick } = renderPanel();
        const before = champions.map((c) => championButton(container, c.name));
        const imgsBefore = before.map((b) => b.querySelector("img"));
        expect(before).toHaveLength(champions.length);

        const picked = champions[3];
        pick(0, picked.id);

        const after = champions.map((c) => championButton(container, c.name));
        after.forEach((button, i) => {
            expect(button).toBe(before[i]);
            expect(button.querySelector("img")).toBe(imgsBefore[i]);
        });
        // The pick itself still renders: the picked champion is greyed out.
        expect(after[3].className).toContain("cursor-not-allowed");
        expect(after[3].title).toContain("Team 1 Ban 1");
        expect(after[4].className).not.toContain("cursor-not-allowed");
    });

    it("removes only the newly restricted champion and keeps the rest", () => {
        const { container, setRestrictedSource } = renderPanel();
        const keep = championButton(container, champions[1].name);
        const gone = champions[0];

        setRestrictedSource([gone.id]);

        expect(
            container.querySelector(`button > img[alt="${CSS.escape(gone.name)}"]`)
        ).toBeNull();
        expect(championButton(container, champions[1].name)).toBe(keep);

        setRestrictedSource([]);
        expect(championButton(container, gone.name)).toBeInstanceOf(HTMLButtonElement);
        expect(championButton(container, champions[1].name)).toBe(keep);
    });

    it("keeps result nodes while typing in the filter", () => {
        const { container } = renderPanel();
        const input = container.querySelector("input");
        if (!input) throw new Error("no filter input");

        fireEvent.input(input, { target: { value: "a" } });
        const target = champions.find((c) => c.name.toLowerCase().includes("ar"));
        if (!target) throw new Error("fixture: no champion containing 'ar'");
        const node = championButton(container, target.name);

        fireEvent.input(input, { target: { value: "ar" } });
        expect(championButton(container, target.name)).toBe(node);

        fireEvent.input(input, { target: { value: "a" } });
        expect(championButton(container, target.name)).toBe(node);
    });
});
