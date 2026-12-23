// src/discovery.ts
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
var DISCOVERY_FILENAME = "openchamber-session-watcher-service.json";
var DISCOVERY_ENV_KEY = "SESSION_WATCHER_DISCOVERY_FILE";
function discoveryFilePath(env = process.env) {
  const override = env[DISCOVERY_ENV_KEY]?.trim();
  if (override)
    return override;
  return path.join(os.tmpdir(), DISCOVERY_FILENAME);
}
function readServiceDiscovery(env = process.env) {
  const target = discoveryFilePath(env);
  if (!existsSync(target))
    return null;
  try {
    const raw = JSON.parse(readFileSync(target, "utf8"));
    if (typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port > 0 && typeof raw.token === "string" && raw.token.length > 0 && typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0 && typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt)) {
      return raw;
    }
  } catch {
    return null;
  }
  return null;
}

// plugin/src/tool.ts
async function executeSessionWatchTool(input, context, options) {
  const env = options?.env ?? process.env;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 1e4;
  const action = typeof input.action === "string" ? input.action.trim() : "";
  const callingSessionId = typeof context.sessionID === "string" ? context.sessionID.trim() : "";
  const targetSessionId = typeof input.targetSessionId === "string" ? input.targetSessionId.trim() : "";
  const label = typeof input.label === "string" ? input.label.trim() : undefined;
  if (!callingSessionId) {
    return {
      content: JSON.stringify({
        ok: false,
        error: "Calling session context (sessionID) is missing."
      })
    };
  }
  if (action !== "start" && action !== "stop" && action !== "list") {
    return {
      content: JSON.stringify({
        ok: false,
        error: 'action must be one of "start", "stop", or "list".'
      })
    };
  }
  if ((action === "start" || action === "stop") && !targetSessionId) {
    return {
      content: JSON.stringify({
        ok: false,
        error: `targetSessionId is required for action="${action}".`
      })
    };
  }
  if (action === "start" && input.onlyUnreported !== undefined && typeof input.onlyUnreported !== "boolean") {
    return {
      content: JSON.stringify({
        ok: false,
        error: "onlyUnreported must be a boolean when provided."
      })
    };
  }
  const discovery = readServiceDiscovery(env);
  if (!discovery) {
    return {
      content: JSON.stringify({
        ok: false,
        error: "Session Watcher service is not running. Enable and approve the Session Watcher extension in OpenChamber Settings -> Extensions."
      })
    };
  }
  const controller = new AbortController;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${discovery.token}`
  };
  try {
    if (action === "list") {
      const res = await fetchImpl(`http://127.0.0.1:${discovery.port}/watches`, {
        method: "GET",
        headers,
        signal
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.ok) {
        return {
          content: JSON.stringify({
            ok: false,
            error: payload?.error ?? `Session Watcher service returned HTTP ${res.status}`
          })
        };
      }
      const allWatches = Array.isArray(payload.watches) ? payload.watches : [];
      const watches = allWatches.filter((w) => w.callingSessionId === callingSessionId);
      const watchedBy = allWatches.filter((w) => w.targetSessionId === callingSessionId);
      return {
        content: JSON.stringify({
          ok: true,
          callingSessionId,
          watches,
          watchedBy,
          totalActiveWatches: allWatches.length
        })
      };
    }
    const endpoint = action === "start" ? "/watches/start" : "/watches/stop";
    const body = action === "start" ? {
      callingSessionId,
      targetSessionId,
      ...label ? { label } : {},
      ...typeof input.onlyUnreported === "boolean" ? { onlyUnreported: input.onlyUnreported } : {}
    } : {
      callingSessionId,
      targetSessionId
    };
    const res = await fetchImpl(`http://127.0.0.1:${discovery.port}${endpoint}`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json"
      },
      body: JSON.stringify(body),
      signal
    });
    const payload = await res.json().catch(() => null);
    if (!payload || typeof payload !== "object") {
      return {
        content: JSON.stringify({
          ok: false,
          error: `Session Watcher service returned HTTP ${res.status} with non-JSON body`
        })
      };
    }
    return { content: JSON.stringify(payload) };
  } catch (err) {
    return {
      content: JSON.stringify({
        ok: false,
        error: `Failed to reach Session Watcher service: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  } finally {
    clearTimeout(timer);
  }
}

// plugin/src/index.ts
function exemptLocalhostFromProxy() {
  for (const key of ["NO_PROXY", "no_proxy"]) {
    const existing = (process.env[key] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const host of ["127.0.0.1", "localhost"]) {
      if (!existing.includes(host))
        existing.push(host);
    }
    process.env[key] = existing.join(",");
  }
}
var src_default = {
  id: "session-watcher-plugin",
  setup: async (ctx) => {
    exemptLocalhostFromProxy();
    await ctx.tool.transform((tools) => {
      tools.add({
        name: "session_watch",
        description: "Watch an existing OpenCode session and push continuous turn-completion and turn-failure updates to this session via OpenChamber sessionControl. Keep onlyUnreported: false (default) for unowned sessions (user-created, peer, or detached) or when monitoring multi-turn/async sessions via session.send or session.fork (where returnResult: true without ownWork: true only notifies once on the first, possibly intermediate, idle). Pass onlyUnreported: true when using session_watch strictly as a safety net for an ownWork: true child (especially after a mid-run session.send), suppressing turn-finished updates whose turn completed openchamber_report while still delivering unreported finishes and turn-failed events. Automatically cleans up when either session is archived or deleted.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["start", "stop", "list"],
              description: 'Watch lifecycle action: "start" to watch targetSessionId, "stop" to stop watching targetSessionId, or "list" to inspect active watches.'
            },
            targetSessionId: {
              type: "string",
              description: 'Target session ID (e.g. "ses_...") to watch or stop watching. Required for action="start" and action="stop".'
            },
            label: {
              type: "string",
              description: 'Optional short label describing why this session is being watched (used with action="start").'
            },
            onlyUnreported: {
              type: "boolean",
              description: 'Optional safety-net mode for action="start" (default false). Keep false for unowned/detached sessions; pass true strictly for an ownWork: true child (especially after a mid-run session.send) to suppress turn-finished updates that completed openchamber_report.'
            }
          },
          required: ["action"],
          additionalProperties: false
        },
        execute: (input, context) => executeSessionWatchTool(input, context)
      });
    });
  }
};
export {
  src_default as default
};
