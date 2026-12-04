export const projectFields = {
  machine: {
    label: "Machine ID",
    default: "",
    description:
      "Leave blank to use the project’s default checkout. Find machine IDs with bb machine list.",
  },
  remote: {
    label: "Git remote",
    default: "origin",
    description: "Remote to fetch before creating a clone.",
  },
  branch: {
    label: "Source branch",
    default: "",
    description:
      "Leave blank to use the branch in Clove’s configured base. The source checkout must be on this branch.",
  },
  allowCopiedFiles: {
    label: "Allow copied files",
    default: false,
    description:
      "Allow the local files recorded in the golden image to be copied into clones. These can include ignored files.",
  },
  runSetup: {
    label: "Run setup scripts on clone creation or restore (optional)",
    default: false,
    description:
      "Turn this on only for trusted repositories and branches. Setup scripts run as the machine user and can access its files and credentials.",
  },
  configFile: {
    label: "Clove config file",
    default: "",
    description: "Path on the checkout’s machine. Leave blank to use Clove’s normal configuration.",
  },
  executable: {
    label: "Clove executable",
    default: "",
    description:
      "Path to the separately installed Clove CLI on the checkout machine. Leave blank if the BB machine service can find clove on its PATH.",
  },
};
