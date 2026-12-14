const UserToken = require("./UserToken");
const User = require("./User");
const Draft = require("./Draft");
const DraftShare = require("./DraftShare");
const { Canvas, UserCanvas, CanvasDraft, CanvasShare, CanvasGroup, CanvasAnnotation, CanvasPoolPlacement } = require("./Canvas");
const VersusDraft = require("./VersusDraft");
const VersusParticipant = require("./VersusParticipant");
const NavigatorSession = require("./NavigatorSession");
const NavigatorDraft = require("./NavigatorDraft");
const NavigatorEvent = require("./NavigatorEvent");
const NavigatorSnapshot = require("./NavigatorSnapshot");
const SavedPool = require("./SavedPool");
const Pool = require("./Pool");
const Team = require("./Team");
const TeamPlayer = require("./TeamPlayer");
const Tournament = require("./Tournament");
const UserTournament = require("./UserTournament");
const LeagueStage = require("./LeagueStage");
const LeagueSeries = require("./LeagueSeries");
const LeagueGame = require("./LeagueGame");
const LeaguePlayerName = require("./LeaguePlayerName");

const setupAssociations = () => {
  // The baseline migration creates UserTokens.user_id; without an explicit
  // foreignKey Sequelize would use "UserId", which only sync()-built DBs have.
  User.hasMany(UserToken, { foreignKey: "user_id" });
  UserToken.belongsTo(User, { foreignKey: "user_id" });

  User.hasMany(Draft, { foreignKey: "owner_id" });
  Draft.belongsTo(User, { as: "owner", foreignKey: "owner_id" });

  User.belongsToMany(Draft, {
    through: DraftShare,
    as: "SharedDrafts",
    foreignKey: "user_id",
    onDelete: "CASCADE",
  });
  Draft.belongsToMany(User, {
    through: DraftShare,
    as: "SharedWith",
    foreignKey: "draft_id",
    onDelete: "CASCADE",
  });

  User.belongsToMany(Canvas, {
    through: UserCanvas,
    foreignKey: "user_id",
    onDelete: "CASCADE",
  });
  Canvas.belongsToMany(User, {
    through: UserCanvas,
    foreignKey: "canvas_id",
    onDelete: "CASCADE",
  });

  // Direct UserCanvas associations (needed for queries from UserCanvas)
  UserCanvas.belongsTo(Canvas, { foreignKey: "canvas_id" });
  Canvas.hasMany(UserCanvas, { foreignKey: "canvas_id", onDelete: "CASCADE" });

  Canvas.hasMany(CanvasDraft, { foreignKey: "canvas_id", onDelete: "CASCADE" });
  CanvasDraft.belongsTo(Canvas, {
    foreignKey: "canvas_id",
    onDelete: "CASCADE",
  });

  Draft.hasMany(CanvasDraft, { foreignKey: "draft_id", onDelete: "CASCADE" });
  CanvasDraft.belongsTo(Draft, { foreignKey: "draft_id", onDelete: "CASCADE" });

  // CanvasGroup associations
  Canvas.hasMany(CanvasGroup, { foreignKey: "canvas_id", onDelete: "CASCADE" });
  CanvasGroup.belongsTo(Canvas, { foreignKey: "canvas_id", onDelete: "CASCADE" });

  CanvasGroup.belongsTo(VersusDraft, { foreignKey: "versus_draft_id" });

  // Team associations (user-owned Canvas Team entity)
  User.hasMany(Team, { foreignKey: "owner_id", onDelete: "CASCADE" });
  Team.belongsTo(User, { as: "owner", foreignKey: "owner_id" });

  Team.hasMany(TeamPlayer, {
    as: "TeamPlayers",
    foreignKey: "team_id",
    onDelete: "CASCADE",
  });
  TeamPlayer.belongsTo(Team, { foreignKey: "team_id" });

  CanvasGroup.belongsTo(Team, { as: "Team1", foreignKey: "team1_id" });
  CanvasGroup.belongsTo(Team, { as: "Team2", foreignKey: "team2_id" });

  // Tournaments. A tournament with teams cannot be deleted (RESTRICT).
  Tournament.hasMany(Team, { foreignKey: "tournament_id", onDelete: "RESTRICT" });
  Team.belongsTo(Tournament, {
    foreignKey: "tournament_id",
    onDelete: "RESTRICT",
  });
  Tournament.belongsTo(User, { as: "creator", foreignKey: "created_by" });
  User.belongsToMany(Tournament, {
    through: UserTournament,
    foreignKey: "user_id",
    otherKey: "tournament_id",
  });
  Tournament.belongsToMany(User, {
    through: UserTournament,
    foreignKey: "tournament_id",
    otherKey: "user_id",
  });
  UserTournament.belongsTo(Tournament, { foreignKey: "tournament_id" });
  UserTournament.belongsTo(User, { foreignKey: "user_id" });

  // League mirror (S2). Deleting a tournament removes its stages, series and
  // games; a Team a series points at cannot be deleted (RESTRICT).
  Tournament.hasMany(LeaguePlayerName, { foreignKey: "tournament_id", onDelete: "CASCADE" });
  LeaguePlayerName.belongsTo(Tournament, { foreignKey: "tournament_id", onDelete: "CASCADE" });
  Tournament.hasMany(LeagueStage, {
    foreignKey: "tournament_id",
    onDelete: "CASCADE",
  });
  LeagueStage.belongsTo(Tournament, {
    foreignKey: "tournament_id",
    onDelete: "CASCADE",
  });
  Tournament.hasMany(LeagueSeries, {
    foreignKey: "tournament_id",
    onDelete: "CASCADE",
  });
  LeagueSeries.belongsTo(Tournament, {
    foreignKey: "tournament_id",
    onDelete: "CASCADE",
  });
  LeagueStage.hasMany(LeagueSeries, {
    foreignKey: "stage_id",
    onDelete: "CASCADE",
  });
  LeagueSeries.belongsTo(LeagueStage, {
    as: "Stage",
    foreignKey: "stage_id",
    onDelete: "CASCADE",
  });
  LeagueSeries.belongsTo(Team, {
    as: "Team1",
    foreignKey: "team1_id",
    onDelete: "RESTRICT",
  });
  LeagueSeries.belongsTo(Team, {
    as: "Team2",
    foreignKey: "team2_id",
    onDelete: "RESTRICT",
  });
  LeagueSeries.hasMany(LeagueGame, {
    as: "Games",
    foreignKey: "series_id",
    onDelete: "CASCADE",
  });
  LeagueGame.belongsTo(LeagueSeries, {
    foreignKey: "series_id",
    onDelete: "CASCADE",
  });

  // Canvas series sent from the mirror (S3 D1). SET NULL: purging the mirror
  // keeps the canvas series and its cards; the series becomes plain manual.
  LeagueSeries.hasMany(VersusDraft, {
    foreignKey: "league_series_id",
    onDelete: "SET NULL",
  });
  VersusDraft.belongsTo(LeagueSeries, {
    as: "LeagueSeries",
    foreignKey: "league_series_id",
    onDelete: "SET NULL",
  });

  CanvasGroup.hasMany(CanvasDraft, { foreignKey: "group_id", onDelete: "SET NULL" });
  CanvasDraft.belongsTo(CanvasGroup, { foreignKey: "group_id", onDelete: "SET NULL" });

  // Annotation containment. Both onDelete values are declared EXPLICITLY:
  // Sequelize's default is NO ACTION, and `CanvasDraft` already needed the same
  // declaration for the same reason (design §2). Without the SET NULL, deleting
  // a Group that holds a note is a 500 and the Group becomes undeletable.
  Canvas.hasMany(CanvasAnnotation, {
    foreignKey: "canvas_id",
    onDelete: "CASCADE",
  });
  CanvasAnnotation.belongsTo(Canvas, {
    foreignKey: "canvas_id",
    onDelete: "CASCADE",
  });

  CanvasGroup.hasMany(CanvasAnnotation, {
    foreignKey: "group_id",
    onDelete: "SET NULL",
  });
  CanvasAnnotation.belongsTo(CanvasGroup, {
    foreignKey: "group_id",
    onDelete: "SET NULL",
  });

  // Self-referential nesting: null parent = top-level. No DB-level cascade —
  // recursive deletion is handled in app logic (promote-up).
  CanvasGroup.belongsTo(CanvasGroup, { as: "parent", foreignKey: "parent_group_id" });
  CanvasGroup.hasMany(CanvasGroup, { as: "children", foreignKey: "parent_group_id" });

  User.belongsToMany(Canvas, {
    through: CanvasShare,
    as: "SharedCanvases",
    foreignKey: "user_id",
    onDelete: "CASCADE",
  });
  Canvas.belongsToMany(User, {
    through: CanvasShare,
    as: "SharedWith",
    foreignKey: "canvas_id",
    onDelete: "CASCADE",
  });

  // Versus Draft associations
  User.hasMany(VersusDraft, { foreignKey: "owner_id" });
  VersusDraft.belongsTo(User, { as: "owner", foreignKey: "owner_id" });

  VersusDraft.hasMany(Draft, {
    as: "Drafts",
    foreignKey: "versus_draft_id",
    onDelete: "CASCADE",
  });
  Draft.belongsTo(VersusDraft, {
    foreignKey: "versus_draft_id",
    onDelete: "CASCADE",
  });

  VersusDraft.hasMany(VersusParticipant, {
    foreignKey: "versus_draft_id",
    onDelete: "CASCADE",
  });
  VersusParticipant.belongsTo(VersusDraft, {
    foreignKey: "versus_draft_id",
    onDelete: "CASCADE",
  });

  User.hasMany(VersusParticipant, { foreignKey: "user_id" });
  VersusParticipant.belongsTo(User, { foreignKey: "user_id" });

  // Navigator associations
  User.hasMany(NavigatorSession, { foreignKey: "user_id" });
  NavigatorSession.belongsTo(User, { as: "owner", foreignKey: "user_id" });

  NavigatorSession.hasMany(NavigatorDraft, { foreignKey: "session_id", onDelete: "CASCADE" });
  NavigatorDraft.belongsTo(NavigatorSession, { foreignKey: "session_id", onDelete: "CASCADE" });

  NavigatorDraft.hasMany(NavigatorEvent, { foreignKey: "navigator_draft_id", onDelete: "CASCADE" });
  NavigatorEvent.belongsTo(NavigatorDraft, { foreignKey: "navigator_draft_id", onDelete: "CASCADE" });

  NavigatorDraft.hasMany(NavigatorSnapshot, { foreignKey: "navigator_draft_id", onDelete: "CASCADE" });
  NavigatorSnapshot.belongsTo(NavigatorDraft, { foreignKey: "navigator_draft_id", onDelete: "CASCADE" });

  NavigatorDraft.belongsTo(Draft, { foreignKey: "draft_id" });

  // SavedPool associations: entry = (owner, pool). onDelete declared
  // EXPLICITLY (Sequelize defaults to NO ACTION — the annotation scar).
  User.hasMany(SavedPool, { foreignKey: "owner_id", onDelete: "CASCADE" });
  SavedPool.belongsTo(User, { as: "owner", foreignKey: "owner_id" });

  // Direct association so routes can include Pool FROM the entry (the
  // belongsToMany include-from-join gotcha).
  Pool.hasOne(SavedPool, { foreignKey: "pool_id", onDelete: "CASCADE" });
  SavedPool.belongsTo(Pool, { foreignKey: "pool_id", onDelete: "CASCADE" });

  // Canvas pool placements (design §1.3/§1.4). onDelete EXPLICIT throughout.
  Canvas.hasMany(CanvasPoolPlacement, { foreignKey: "canvas_id", onDelete: "CASCADE" });
  CanvasPoolPlacement.belongsTo(Canvas, { foreignKey: "canvas_id", onDelete: "CASCADE" });
  Pool.hasOne(CanvasPoolPlacement, { foreignKey: "pool_id", onDelete: "CASCADE" });
  CanvasPoolPlacement.belongsTo(Pool, { foreignKey: "pool_id", onDelete: "CASCADE" });
};

module.exports = setupAssociations;
