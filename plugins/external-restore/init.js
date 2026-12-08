// Kept staged without a manifest. The private window capability is opt-in.
const plugin = require("@opencode/plugin");
const { registerNativeExternalRestore } = require("./dialog");

module.exports = plugin.defineWindow((ctx) => registerNativeExternalRestore(ctx));
