import { Show } from "solid-js";
import { EscapeKeyHint, ReturnKeyHint } from "./Dialog";
import type { BulkDeleteSummary } from "../utils/canvasBulkActions";

const plural = (n: number, one: string, many = `${one}s`) =>
    `${n} ${n === 1 ? one : many}`;

/** "3 drafts, 2 notes and 1 group" */
export const bulkDeleteLabel = (counts: BulkDeleteSummary["counts"]): string => {
    const parts = [
        counts.drafts && plural(counts.drafts, "draft"),
        counts.groups && plural(counts.groups, "group"),
        counts.annotations && plural(counts.annotations, "note"),
        counts.pools && plural(counts.pools, "pool")
    ].filter((part): part is string => !!part);
    if (parts.length <= 1) return parts[0] ?? "nothing";
    return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
};

type BulkDeleteDialogProps = {
    summary: BulkDeleteSummary;
    /** Series games in the selection that stay (they leave with their series only). */
    seriesGames: number;
    /** `keepContents` only matters when groups with contents are selected. */
    onConfirm: (keepContents: boolean) => void;
    onCancel: () => void;
};

/** Body for <Dialog>: counts, and the keep/delete-contents choice when groups have any. */
export const BulkDeleteDialog = (props: BulkDeleteDialogProps) => {
    const asksAboutContents = () =>
        props.summary.counts.groups > 0 && props.summary.groupContents > 0;
    return (
        <div>
            <h3 class="mb-4 text-lg font-bold text-darius-text-primary">
                Delete {bulkDeleteLabel(props.summary.counts)}?
            </h3>
            <Show
                when={asksAboutContents()}
                fallback={
                    <p class="mb-6 text-darius-text-primary">
                        This removes them from this canvas.
                    </p>
                }
            >
                <p class="mb-3 text-darius-text-primary">
                    This removes them from this canvas.
                </p>
                <p class="mb-6 text-sm text-darius-text-secondary">
                    The selected groups contain{" "}
                    {plural(props.summary.groupContents, "more item")}. You can keep those
                    on the canvas or delete them with their groups.
                </p>
            </Show>
            <Show when={props.seriesGames > 0}>
                <p class="-mt-3 mb-6 text-sm text-darius-text-secondary">
                    {plural(props.seriesGames, "series game")} will stay: a game is
                    removed with its series.
                </p>
            </Show>
            <div class="flex justify-end gap-3">
                <button
                    onClick={() => props.onCancel()}
                    class="flex items-center gap-2 rounded-md bg-darius-ember px-4 py-2 text-darius-text-primary transition-[filter] hover:brightness-110"
                >
                    <span>Cancel</span>
                    <EscapeKeyHint />
                </button>
                <Show
                    when={asksAboutContents()}
                    fallback={
                        <button
                            onClick={() => props.onConfirm(false)}
                            class="flex items-center gap-2 rounded-md bg-darius-crimson px-4 py-2 text-darius-text-primary transition-[filter] hover:brightness-110"
                        >
                            <span>Delete</span>
                            <ReturnKeyHint />
                        </button>
                    }
                >
                    <button
                        onClick={() => props.onConfirm(true)}
                        class="flex items-center gap-2 rounded-md bg-darius-ember px-4 py-2 text-darius-text-primary transition-[filter] hover:brightness-110"
                    >
                        <span>Keep Contents</span>
                        <ReturnKeyHint />
                    </button>
                    <button
                        onClick={() => props.onConfirm(false)}
                        class="rounded-md bg-darius-crimson px-4 py-2 text-darius-text-primary transition-[filter] hover:brightness-110"
                    >
                        Delete Everything
                    </button>
                </Show>
            </div>
        </div>
    );
};
