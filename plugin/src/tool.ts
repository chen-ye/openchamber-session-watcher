import { readServiceDiscovery } from "../../src/discovery.ts";

export interface SessionWatchToolInput {
  readonly action?: unknown;
  readonly targetSessionId?: unknown;
  readonly label?: unknown;
  readonly onlyUnreported?: unknown;
}

export interface SessionWatchToolContext {
  readonly sessionID: string;
  readonly signal?: AbortSignal;
}

export interface SessionWatchToolResult {
  readonly content: string;
}

export async function executeSessionWatchTool(
  input: SessionWatchToolInput,
  context: SessionWatchToolContext,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  },
): Promise<SessionWatchToolResult> {
  const env = options?.env ?? process.env;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 10_000;

  const action = typeof input.action === "string" ? input.action.trim() : "";
  const callingSessionId =
    typeof context.sessionID === "string" ? context.sessionID.trim() : "";
  const targetSessionId =
    typeof input.targetSessionId === "string"
      ? input.targetSessionId.trim()
      : "";
  const label =
    typeof input.label === "string" ? input.label.trim() : undefined;

  if (!callingSessionId) {
    return {
      content: JSON.stringify({
        ok: false,
        error: "Calling session context (sessionID) is missing.",
      }),
    };
  }

  if (action !== "start" && action !== "stop" && action !== "list") {
    return {
      content: JSON.stringify({
        ok: false,
        error: 'action must be one of "start", "stop", or "list".',
      }),
    };
  }

  if ((action === "start" || action === "stop") && !targetSessionId) {
    return {
      content: JSON.stringify({
        ok: false,
        error: `targetSessionId is required for action="${action}".`,
      }),
    };
  }

  if (
    action === "start" &&
    input.onlyUnreported !== undefined &&
    typeof input.onlyUnreported !== "boolean"
  ) {
    return {
      content: JSON.stringify({
        ok: false,
        error: "onlyUnreported must be a boolean when provided.",
      }),
    };
  }

  const discovery = readServiceDiscovery(env);
  if (!discovery) {
    return {
      content: JSON.stringify({
        ok: false,
        error:
          "Session Watcher service is not running. Enable and approve the Session Watcher extension in OpenChamber Settings -> Extensions.",
      }),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = context.signal
    ? AbortSignal.any([context.signal, controller.signal])
    : controller.signal;

  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${discovery.token}`,
  };

  try {
    if (action === "list") {
      const res = await fetchImpl(
        `http://127.0.0.1:${discovery.port}/watches`,
        {
          method: "GET",
          headers,
          signal,
        },
      );
      const payload = (await res.json().catch(() => null)) as {
        ok?: boolean;
        watches?: Array<{
          callingSessionId?: string;
          targetSessionId?: string;
        }>;
        error?: string;
      } | null;
      if (!res.ok || !payload?.ok) {
        return {
          content: JSON.stringify({
            ok: false,
            error:
              payload?.error ??
              `Session Watcher service returned HTTP ${res.status}`,
          }),
        };
      }
      const allWatches = Array.isArray(payload.watches) ? payload.watches : [];
      const watches = allWatches.filter(
        (w) => w.callingSessionId === callingSessionId,
      );
      const watchedBy = allWatches.filter(
        (w) => w.targetSessionId === callingSessionId,
      );
      return {
        content: JSON.stringify({
          ok: true,
          callingSessionId,
          watches,
          watchedBy,
          totalActiveWatches: allWatches.length,
        }),
      };
    }

    const endpoint = action === "start" ? "/watches/start" : "/watches/stop";
    const body =
      action === "start"
        ? {
            callingSessionId,
            targetSessionId,
            ...(label ? { label } : {}),
            ...(typeof input.onlyUnreported === "boolean"
              ? { onlyUnreported: input.onlyUnreported }
              : {}),
          }
        : {
            callingSessionId,
            targetSessionId,
          };

    const res = await fetchImpl(
      `http://127.0.0.1:${discovery.port}${endpoint}`,
      {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
      },
    );
    const payload = await res.json().catch(() => null);
    if (!payload || typeof payload !== "object") {
      return {
        content: JSON.stringify({
          ok: false,
          error: `Session Watcher service returned HTTP ${res.status} with non-JSON body`,
        }),
      };
    }
    return { content: JSON.stringify(payload) };
  } catch (err) {
    return {
      content: JSON.stringify({
        ok: false,
        error: `Failed to reach Session Watcher service: ${err instanceof Error ? err.message : String(err)}`,
      }),
    };
  } finally {
    clearTimeout(timer);
  }
}
