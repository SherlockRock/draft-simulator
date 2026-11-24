"use strict";

// S3b D1: champion-to-lane assignments and whether a hand edit owns them.
// NULL means no lanes. Mirror refresh follows lanes until lanesEdited is true.
// up adds both columns in one transaction; down removes both. No backfill.

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.addColumn("Drafts", "lanes", {
        type: Sequelize.JSONB,
        allowNull: true,
      }, { transaction });
      await queryInterface.addColumn("Drafts", "lanesEdited", {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      }, { transaction });
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.removeColumn("Drafts", "lanesEdited", { transaction });
      await queryInterface.removeColumn("Drafts", "lanes", { transaction });
    });
  },
};
