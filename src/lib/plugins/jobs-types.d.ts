export type PluginJobMessage = { kind: "plugin.job"; pluginId: string; job: string; payload: unknown };
/** Shared across all messages of one Worker queue invocation, so one built-in app stays under D1's query budget. */
export type PluginJobBudget = { statements: number; maxStatements: number; deferred?: boolean };
