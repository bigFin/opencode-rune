// The private window capability is opt-in and the command checks the selected connection.
const plugin = require("@opencode/plugin");
const { registerNativeExternalRestore } = require("./dialog");

module.exports = plugin.defineWindow((ctx) => registerNativeExternalRestore(ctx));
