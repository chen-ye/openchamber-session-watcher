import {
  executeSessionWatchTool,
  type SessionWatchToolContext,
  type SessionWatchToolInput,
  type SessionWatchToolResult,
} from "./tool.ts";

interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly options?: { readonly codemode: boolean };
  readonly input: Record<string, unknown>;
  readonly execute: (
    input: SessionWatchToolInput,
    context: SessionWatchToolContext,
  ) => Promise<SessionWatchToolResult>;
}

interface PluginContext {
  readonly tool: {
    readonly transform: (
      fn: (editor: { add: (tool: ToolDefinition) => void }) => void,
    ) => Promise<void>;
  };
}

function exemptLocalhostFromProxy(): void {
  for (const key of ["NO_PROXY", "no_proxy"]) {
    const existing = (process.env[key] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const host of ["127.0.0.1", "localhost"]) {
      if (!existing.includes(host)) existing.push(host);
    }
    process.env[key] = existing.join(",");
  }
}

export default {
  id: "session-watcher-plugin",
  setup: async (ctx: PluginContext) => {
    exemptLocalhostFromProxy();

    await ctx.tool.transform((tools) => {
      tools.add({
        name: "session_watch",
        description:
          "Watch an existing OpenCode session and push continuous turn-completion and turn-failure updates to this session via OpenChamber sessionControl. Keep onlyUnreported: false (default) for unowned sessions (user-created, peer, or detached) or when monitoring multi-turn/async sessions via session.send or session.fork (where returnResult: true without ownWork: true only notifies once on the first, possibly intermediate, idle). Pass onlyUnreported: true when using session_watch strictly as a safety net for an ownWork: true child (especially after a mid-run session.send), suppressing turn-finished updates whose turn completed openchamber_report while still delivering unreported finishes and turn-failed events. Automatically cleans up when either session is archived or deleted.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["start", "stop", "list"],
              description:
                'Watch lifecycle action: "start" to watch targetSessionId, "stop" to stop watching targetSessionId, or "list" to inspect active watches.',
            },
            targetSessionId: {
              type: "string",
              description:
                'Target session ID (e.g. "ses_...") to watch or stop watching. Required for action="start" and action="stop".',
            },
            label: {
              type: "string",
              description:
                'Optional short label describing why this session is being watched (used with action="start").',
            },
            onlyUnreported: {
              type: "boolean",
              description:
                'Optional safety-net mode for action="start" (default false). Keep false for unowned/detached sessions; pass true strictly for an ownWork: true child (especially after a mid-run session.send) to suppress turn-finished updates that completed openchamber_report.',
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
        execute: (input, context) => executeSessionWatchTool(input, context),
      });
    });
  },
};
