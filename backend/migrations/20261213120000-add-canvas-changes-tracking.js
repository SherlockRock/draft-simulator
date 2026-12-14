"use strict";

// "Changed since your last visit" on a canvas.
// - Drafts.last_edited_at / last_edited_by: when and by whom the draft's
//   content (picks, lanes, result, sides, names) last changed. A NULL editor
//   with a time set means a system write (league sync). Moves never stamp.
// - CanvasDrafts.added_by: who put the card on this canvas, so a co-coach
//   importing an existing draft counts as a change too.
// - UserCanvases.changesSeenAt: the member's cutoff (set on first open,
//   moved by "Mark all seen"); changesSeenDrafts: per draft, the edit time
//   the member last had on screen ({ [draftId]: ISO time }).
// No backfill: old rows have no edit time, so nothing lights up at first.

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.addColumn("Drafts", "last_edited_at", {
        type: Sequelize.DATE,
        allowNull: true,
      }, { transaction });
      await queryInterface.addColumn("Drafts", "last_edited_by", {
        type: Sequelize.UUID,
        allowNull: true,
        references: { model: "Users", key: "id" },
        onDelete: "SET NULL",
      }, { transaction });
      await queryInterface.addColumn("CanvasDrafts", "added_by", {
        type: Sequelize.UUID,
        allowNull: true,
        references: { model: "Users", key: "id" },
        onDelete: "SET NULL",
      }, { transaction });
      await queryInterface.addColumn("UserCanvases", "changesSeenAt", {
        type: Sequelize.DATE,
        allowNull: true,
      }, { transaction });
      await queryInterface.addColumn("UserCanvases", "changesSeenDrafts", {
        type: Sequelize.JSONB,
        allowNull: false,
        defaultValue: {},
      }, { transaction });
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.removeColumn("UserCanvases", "changesSeenDrafts", { transaction });
      await queryInterface.removeColumn("UserCanvases", "changesSeenAt", { transaction });
      await queryInterface.removeColumn("CanvasDrafts", "added_by", { transaction });
      await queryInterface.removeColumn("Drafts", "last_edited_by", { transaction });
      await queryInterface.removeColumn("Drafts", "last_edited_at", { transaction });
    });
  },
};
