/**
 * Draft picks (`draftUpdate`, Drafts.picksVersion) and pool champions
 * (`poolUpdate`, Pool.version) keep their own per-row revisions rather than
 * the canvas version, so the canvas version poll alone cannot notice a
 * dropped LAST event of those streams. GET /canvas/:id/version also returns
 * the server's sums of those revisions over the canvas's rows.
 *
 * Only compared when the client is at the server's canvas version: then both
 * hold the same rows, and revisions only grow, so a larger server sum means
 * some row here is behind and the canvas must be refetched. A smaller one
 * (a payload read a moment before a commit) is never acted on.
 *
 * Pure so it is unit-tested directly.
 */
export type RowRevisions = { picks: number; pools: number };

export function sumRowRevisions(
    drafts: readonly { Draft: { picksVersion?: number | null } }[],
    pools: readonly { Pool: { version?: number | null } }[]
): RowRevisions {
    let picks = 0;
    for (const draft of drafts) picks += draft.Draft.picksVersion ?? 0;
    let poolsSum = 0;
    for (const pool of pools) poolsSum += pool.Pool.version ?? 0;
    return { picks, pools: poolsSum };
}

export function rowRevisionsBehind(
    local: RowRevisions,
    remote: { picksRevision?: number; poolsRevision?: number }
): boolean {
    return (
        (remote.picksRevision !== undefined && remote.picksRevision > local.picks) ||
        (remote.poolsRevision !== undefined && remote.poolsRevision > local.pools)
    );
}
