import { defineBundledChannelEntry } from "openclaw/plugin-sdk/channel-entry-contract";
import { registerChannelSummaryMethod } from "./src/channel-summary.js";
import { registerDashboardMethod } from "./src/dashboard-method.js";
import { registerLogCommands } from "./src/log-commands.js";

export default defineBundledChannelEntry({
  id: "meshcore",
  name: "MeshCore",
  description: "MeshCore mesh channel plugin via TCP transport",
  importMetaUrl: import.meta.url,
  plugin: {
    specifier: "./channel-plugin-api.js",
    exportName: "meshcorePlugin",
  },
  runtime: {
    specifier: "./runtime-api.js",
    exportName: "setMeshcoreRuntime",
  },
  registerFull(api) {
    registerLogCommands(api);
    registerChannelSummaryMethod(api);
  },
  // Runs in full mode (the gateway) and in discovery mode, in which the
  // OpenClaw CLI loads the plugin for `openclaw message send`. The host
  // refuses the whole plugin when a method declared under
  // dashboard.dataBindings in openclaw.plugin.json is not registered.
  registerCapabilities(api) {
    registerDashboardMethod(api);
  },
});
