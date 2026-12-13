/** Canvas picks array: blue picks are 10–14, red picks 15–19. */
const BLUE_FIRST_PICK = 10;
const RED_FIRST_PICK = 15;

/**
 * The picks-array index of a game's first pick. `firstPick` is a side, not a
 * team, and defaults to blue when unset.
 */
export const firstPickSlotIndex = (firstPick?: "blue" | "red" | null): number =>
    firstPick === "red" ? RED_FIRST_PICK : BLUE_FIRST_PICK;
