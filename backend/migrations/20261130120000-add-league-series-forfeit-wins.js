"use strict";

// Forfeited matches: esclub marks the match Finished and scores it 1-0 with no
// game played. They have no LeagueGames row (no draft, no players), so the
// series keeps a count of the matches each team won this way. Records and
// series completeness add them to the played wins. Default 0, no backfill:
// the next league refresh fills them for series that are not complete.

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const column of ["forfeit_wins_team1", "forfeit_wins_team2"]) {
        await queryInterface.addColumn("LeagueSeries", column, {
          type: Sequelize.INTEGER,
          allowNull: false,
          defaultValue: 0,
        }, { transaction });
      }
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.removeColumn("LeagueSeries", "forfeit_wins_team2", { transaction });
      await queryInterface.removeColumn("LeagueSeries", "forfeit_wins_team1", { transaction });
    });
  },
};
