/**
 * Who won a series game, for the canvas accents (Rourke, 2026-12-13): a crown
 * after the winner's name, and a crown on the winning half of the zoomed-out
 * card.
 */

/**
 * The card column the winner sits in. Columns are sides (blue left, red
 * right), and `winner` is a side, so no team mapping is needed. Null while the
 * game has no winner (unplayed or in progress).
 */
export const winnerColumn = (winner?: "blue" | "red" | null): "left" | "right" | null =>
    winner === "blue" ? "left" : winner === "red" ? "right" : null;
