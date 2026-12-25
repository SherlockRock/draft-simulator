"use strict";

// Canvases.version: a per-canvas counter every canvas broadcast carries.
// Each write that broadcasts bumps it with UPDATE ... RETURNING in the same
// transaction, so the row lock orders versions exactly as the writes commit.
// A client applies a delta only when it is the next version and refetches on a
// gap, so a dropped or reordered event can never leave it silently wrong.
// INTEGER, not BIGINT: pg returns BIGINT as a string. 2^31 bumps on one canvas
// is not a realistic bound.

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn("Canvases", "version", {
      type: Sequelize.INTEGER,
      allowNull: false,
      defaultValue: 0,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn("Canvases", "version");
  },
};
