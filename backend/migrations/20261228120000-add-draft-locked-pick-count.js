"use strict";

// Versus restart recovery: how many picks of the draft have locked, kept apart
// from Drafts.picks (which also holds the pending, not yet locked selection).
// Written on every lock; versus state is rebuilt from it after a restart.
// No backfill: completed drafts are rebuilt at 20 from `completed`, and a
// draft in progress at deploy time restarts at pick 0, as it did before.

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn("Drafts", "lockedPickCount", {
      type: Sequelize.INTEGER,
      allowNull: false,
      defaultValue: 0,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn("Drafts", "lockedPickCount");
  },
};
