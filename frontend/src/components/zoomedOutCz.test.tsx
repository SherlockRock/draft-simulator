// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ZoomedOutNameHeader } from "./ZoomedOutCardName";
import { CanvasCardMosaic } from "./CanvasCardMosaic";
import { ZoomedOutBandName, ZoomedOutGroupBand } from "./ZoomedOutGroupBand";
import { ZOOMED_OUT_CZ_CLASS, zoomedOutCzRule } from "../utils/zoomedOutNames";

/**
 * `--cz` is set on a class (Canvas.tsx renders `zoomedOutCzRule`), not on the
 * world layer, so a zoom step restyles only the elements that read it. That is
 * only correct while every reader carries the class.
 */

afterEach(() => cleanup());

const SRC = join(__dirname, "..");

const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return sourceFiles(path);
        return /\.(ts|tsx|css)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });

const renderReaders = () =>
    render(() => (
        <div>
            <style>{zoomedOutCzRule(0.5)}</style>
            <ZoomedOutNameHeader name="Game 1" cardWidthPx={480} nativeHeaderPx={92} />
            <CanvasCardMosaic
                picks={Array(20).fill("")}
                isPickerTarget={() => false}
                winnerSlot={0}
            />
            <ZoomedOutGroupBand bandPx={60} widthPx={800}>
                <ZoomedOutBandName>Spring Split</ZoomedOutBandName>
            </ZoomedOutGroupBand>
        </div>
    ));

const readers = (root: HTMLElement): HTMLElement[] =>
    Array.from(root.querySelectorAll<HTMLElement>("[style]")).filter((el) =>
        (el.getAttribute("style") ?? "").includes("var(--cz")
    );

describe("--cz reaches its readers", () => {
    it("renders the rule for the quantised zoom", () => {
        expect(zoomedOutCzRule(0.42)).toBe(`.${ZOOMED_OUT_CZ_CLASS}{--cz:0.42}`);
    });

    it("puts the class on all three readers: card header, winner crown, group band", () => {
        const { container } = renderReaders();
        const found = readers(container);
        expect(
            found.map(
                (el) =>
                    el.getAttribute("data-zoomed-out-name") ??
                    el.getAttribute("data-winner-mark")
            )
        ).toEqual(["header", "tile", "band"]);
        for (const el of found) {
            expect(el.classList.contains(ZOOMED_OUT_CZ_CLASS)).toBe(true);
            expect(getComputedStyle(el).getPropertyValue("--cz").trim()).toBe("0.5");
        }
    });

    it("has no other reader in the source, and the world layer no longer sets it", () => {
        const readersInSource = sourceFiles(SRC)
            .filter((path) => readFileSync(path, "utf8").includes("var(--cz"))
            .map((path) => relative(SRC, path).replace(/\\/g, "/"))
            .sort();
        // A new reader must add ZOOMED_OUT_CZ_CLASS, then join this list.
        expect(readersInSource).toEqual([
            "components/CanvasCardMosaic.tsx",
            "components/ZoomedOutCardName.tsx",
            "utils/zoomedOutNames.ts"
        ]);
        const canvas = readFileSync(join(SRC, "Canvas.tsx"), "utf8");
        expect(canvas).not.toMatch(/"--cz"\s*:/);
        expect(canvas).toContain("<style>{zoomedOutCzRule(zoomedOutCz())}</style>");
    });
});
