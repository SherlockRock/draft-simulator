/**
 * When the canvas view must (re)seed its stores and version gate from a
 * canvas payload. Pure so the board-switch sequences are unit-tested.
 *
 * `gateBoardId` is the board the gate's count belongs to; `loadedId` the board
 * whose payload the stores were last seeded from.
 *
 * A board change forgets the gate AND clears `loadedId`. Clearing it is what
 * makes a quick A → B → A switch work: B's payload may never have loaded, so
 * the stores still hold A and `loadedId` still says A; without the clear,
 * returning to A forgot the gate again and then skipped the seed ("already
 * loaded"), leaving the gate unseeded for good: every later event buffered,
 * none applied.
 *
 * A payload seeds only when it is the active board's (`dataId`): a cached or
 * in-flight payload of the board just left must not seed the new one's count.
 */
export type CanvasBoardState = {
    gateBoardId: string | null;
    loadedId: string | null;
};

export type CanvasBoardInput = {
    currentId: string | null;
    /** The id of the payload at hand, if any. */
    dataId: string | undefined;
    /** Not loading and not fetching. */
    ready: boolean;
};

export type CanvasBoardStep = {
    state: CanvasBoardState;
    /** Forget the gate (the board changed). */
    forget: boolean;
    /** Seed the stores and reset the gate from the payload. */
    seed: boolean;
};

export function stepCanvasBoard(
    state: CanvasBoardState,
    input: CanvasBoardInput
): CanvasBoardStep {
    const forget = input.currentId !== state.gateBoardId;
    let next: CanvasBoardState = forget
        ? { gateBoardId: input.currentId, loadedId: null }
        : state;
    const seed =
        input.ready &&
        input.currentId !== null &&
        input.dataId === input.currentId &&
        next.loadedId !== input.currentId;
    if (seed) next = { ...next, loadedId: input.currentId };
    return { state: next, forget, seed };
}
