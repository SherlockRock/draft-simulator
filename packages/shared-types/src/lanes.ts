import { z } from "zod";

export const LANES = ["top", "jungle", "mid", "bot", "support"] as const;
export type Lane = (typeof LANES)[number];
export const LaneSchema = z.enum(LANES);
export type DraftLanes = Record<string, Lane>;
export const DraftLanesSchema = z.record(z.string(), LaneSchema);
// Import/export files: any string values, so one bad entry is dropped by
// sanitizeLanes on import instead of failing the whole map.
export const ImportedDraftLanesSchema = z.record(z.string(), z.string().nullable());
export const DraftLaneUpdateSchema = z.object({
  champion: z.string().min(1),
  lane: LaneSchema.nullable(),
});
export const DraftLaneResponseSchema = z.object({
  lanes: DraftLanesSchema.nullable(),
});

export const PICK_SLOTS = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];

/** Accepts JSON and typed maps; invalid values and stale champions are dropped. */
export function sanitizeLanes(
  raw: object | string | number | boolean | null | undefined,
  picks: readonly string[],
): DraftLanes | null {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const champions = new Set(PICK_SLOTS.map((slot) => picks[slot]).filter(Boolean));
    const entries: [string, Lane][] = [];
    for (const [champion, value] of Object.entries(raw)) {
      const lane = LaneSchema.safeParse(value);
      if (champion && champions.has(champion) && lane.success) {
        entries.push([champion, lane.data]);
      }
    }
    return entries.length ? Object.fromEntries(entries) : null;
  } catch {
    return null;
  }
}

export function laneOf(
  lanes: DraftLanes | null | undefined,
  picks: readonly string[],
  slotIndex: number,
): Lane | null {
  if (!PICK_SLOTS.includes(slotIndex)) return null;
  const champion = picks[slotIndex];
  return champion ? lanes?.[champion] ?? null : null;
}

export function setLane(
  lanes: DraftLanes | null | undefined,
  picks: readonly string[],
  champion: string,
  lane: Lane | null,
): DraftLanes | null {
  const next = { ...sanitizeLanes(lanes, picks) };
  const slot = PICK_SLOTS.find((index) => picks[index] === champion && champion !== "");
  if (slot === undefined) return sanitizeLanes(next, picks);
  const previous = next[champion];
  if (lane === null) {
    delete next[champion];
  } else {
    for (const index of PICK_SLOTS) {
      const teammate = picks[index];
      if (teammate && teammate !== champion && (index < 15) === (slot < 15) &&
          next[teammate] === lane) {
        if (previous) next[teammate] = previous;
        else delete next[teammate];
      }
    }
    next[champion] = lane;
  }
  return sanitizeLanes(next, picks);
}

export function sameLanes(
  a: DraftLanes | null | undefined,
  b: DraftLanes | null | undefined,
): boolean {
  const left = Object.entries(a ?? {});
  const right = Object.entries(b ?? {});
  return left.length === right.length &&
    left.every(([champion, lane]) => b?.[champion] === lane);
}
