const { DataTypes, Sequelize } = require("sequelize");
const { LANES } = require("@draft-sim/shared-types");
const sequelize = require("../config/database");

const Draft = sequelize.define("Draft", {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  name: {
    type: DataTypes.STRING,
    defaultValue: "New Draft",
  },
  public: {
    type: DataTypes.BOOLEAN,
    defaultValue: true,
  },
  type: {
    type: DataTypes.STRING,
    defaultValue: "canvas",
    allowNull: false,
    validate: {
      isIn: [["canvas", "versus"]],
    },
  },
  description: {
    type: DataTypes.TEXT,
    allowNull: false,
    defaultValue: "",
  },
  icon: {
    type: DataTypes.TEXT,
    allowNull: false,
    defaultValue: "",
  },
  // Future: Folder support per canvas
  // parent_folder_id: {
  //   type: DataTypes.UUID,
  //   allowNull: true,
  //   references: { model: 'Folders', key: 'id' },
  // },
  picks: {
    type: DataTypes.ARRAY(Sequelize.TEXT),
    defaultValue: [
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
    ],
  },
  lanes: {
    type: DataTypes.JSONB,
    allowNull: true,
    defaultValue: null,
    validate: {
      validLanes(value) {
        if (value === null) return;
        if (
          typeof value !== "object" ||
          Array.isArray(value) ||
          ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
          !Object.values(value).every((lane) => LANES.includes(lane))
        ) {
          throw new Error("lanes must be a plain champion-to-lane object or null");
        }
      },
    },
  },
  lanesEdited: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  picksVersion: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 0,
  },
  // Versus: picks locked so far (the next pick's index). `picks` also holds
  // the pending selection, so restart recovery reads progress from here.
  lockedPickCount: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 0,
  },
  lastPickMutationId: {
    type: DataTypes.UUID,
    allowNull: true,
    defaultValue: null,
  },
  // When and by whom this draft's content last changed ("changed since your
  // last visit"). A time with a NULL editor is a system write (league sync).
  // Stamped through services/draftEdits.js; moves never stamp.
  last_edited_at: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
  last_edited_by: {
    type: DataTypes.UUID,
    allowNull: true,
    defaultValue: null,
    references: { model: "Users", key: "id" },
  },
  versus_draft_id: {
    type: DataTypes.UUID,
    allowNull: true,
    references: {
      model: "VersusDrafts",
      key: "id",
    },
  },
  seriesIndex: {
    type: DataTypes.INTEGER,
    allowNull: true,
  },
  completed: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
  completedAt: {
    type: DataTypes.DATE,
    allowNull: true,
    defaultValue: null,
  },
  winner: {
    type: DataTypes.STRING,
    allowNull: true,
    validate: {
      isIn: [["blue", "red", null]],
    },
  },
  firstPick: {
    type: DataTypes.STRING,
    allowNull: false,
    defaultValue: "blue",
    validate: {
      isIn: [["blue", "red"]],
    },
  },
  blueSideTeam: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 1,
    validate: {
      isIn: [[1, 2]],
    },
  },
});

module.exports = Draft;
