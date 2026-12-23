import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  SESSION_EVENTS_PATH,
  SESSION_EVENTS_WIRE_VERSION,
  SERVICE_HOST_PATH,
  type GuestSessionEventRequest,
} from "@openchamber/sdk";
import {
  guestStatusViewSchema,
  serviceHostCallSchema,
} from "@openchamber/sdk/schemas";
import { executeSessionWatchTool } from "../plugin/src/tool.ts";
import { DISCOVERY_ENV_KEY, readServiceDiscovery } from "../src/discovery.ts";
import { isWatchDeliveryPrompt } from "../src/formatter.ts";
import {
  createSessionWatcherService,
  type RunningSessionWatcherService,
} from "../src/watcher-service.ts";

interface MockOpenCodeSession {
  id: string;
  title: string;
  directory: string;
  parentId?: string | null;
  metadata?: Record<string, unknown>;
  archived?: boolean;
  recordsNewestFirst: Array<Record<string, unknown>>;
}

interface TestHarness {
  service: RunningSessionWatcherService;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  discoveryFile: string;
  sentPrompts: Array<{ sessionId: string; prompt: string }>;
  sessionStatuses: Map<string, "idle" | "busy" | "waiting">;
  opencodeSessions: Map<string, MockOpenCodeSession>;
  advanceClock: (deltaMs: number) => void;
  restartService: () => Promise<RunningSessionWatcherService>;
  setSendError: (
    fn:
      | ((
          sessionId: string,
        ) => { status: number; code: string; message: string } | null)
      | null,
  ) => void;
  postSessionEvent: (req: GuestSessionEventRequest) => Promise<Response>;
  close: () => Promise<void>;
}

const harnesses: TestHarness[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync("/tmp/opencode/sw-int-");
  tempDirs.push(dir);
  return dir;
}

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function createTestHarness(options?: {
  withOpenCode?: boolean;
  subagentSettleMs?: number;
}): Promise<TestHarness> {
  const dataDir = makeTempDir();
  const discoveryFile = path.join(dataDir, "discovery.json");
  const serviceToken = "test-service-token";
  let clockMs = 1_700_000_000_000;
  const now = () => {
    clockMs += 1;
    return clockMs;
  };

  const sentPrompts: Array<{ sessionId: string; prompt: string }> = [];
  const sessionStatuses = new Map<string, "idle" | "busy" | "waiting">();
  const opencodeSessions = new Map<string, MockOpenCodeSession>();
  let sendErrorHook:
    | ((
        sessionId: string,
      ) => { status: number; code: string; message: string } | null)
    | null = null;

  // Real HTTP callback listener simulating OpenChamber's /service/call
  const callbackServer = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${serviceToken}`) {
      res.writeHead(401, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: { code: "UNAUTHORIZED", message: "bad token" },
        }),
      );
      return;
    }
    if (req.url !== SERVICE_HOST_PATH || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsedBody = JSON.parse(body) as unknown;
      const schemaResult = serviceHostCallSchema.safeParse(parsedBody);
      if (!schemaResult.success) {
        res.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              code: "BAD_REQUEST",
              message:
                schemaResult.error.issues[0]?.message ?? "Invalid host call",
            },
          }),
        );
        return;
      }
      const parsed = schemaResult.data;
      if (parsed.method === "sessions.status") {
        const status = sessionStatuses.get(parsed.input.sessionId) ?? "idle";
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ result: { status } }));
        return;
      }
      if (parsed.method === "sessions.send") {
        const customErr = sendErrorHook?.(parsed.input.sessionId) ?? null;
        if (customErr) {
          res
            .writeHead(customErr.status, { "content-type": "application/json" })
            .end(
              JSON.stringify({
                error: { code: customErr.code, message: customErr.message },
              }),
            );
          return;
        }
        const { sessionId, prompt } = parsed.input;
        sentPrompts.push({ sessionId, prompt });
        // Simulate OpenCode recording the sent message in target session history
        const target = opencodeSessions.get(sessionId);
        if (target) {
          target.recordsNewestFirst.unshift(
            {
              id: `idle_${Date.now()}`,
              type: "idle",
              time: { created: Date.now() },
            },
            {
              id: `asst_${Date.now()}`,
              type: "assistant",
              time: { created: Date.now() },
            },
            {
              id: `usr_${Date.now()}`,
              type: "user",
              text: prompt,
              time: { created: Date.now() },
            },
          );
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ result: { sent: true } }));
        return;
      }
      res.writeHead(400, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: {
            code: "UNSUPPORTED",
            message: `Unexpected method ${parsed.method}`,
          },
        }),
      );
    });
  });

  const callbackPort = await listenServer(callbackServer);

  let opencodeServer: http.Server | null = null;
  let opencodePort = 0;
  if (options?.withOpenCode !== false) {
    opencodeServer = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${serviceToken}`) {
        res
          .writeHead(403, { "content-type": "application/json" })
          .end(JSON.stringify({ error: "forbidden" }));
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/session/active") {
        const active: Record<string, { type: string }> = {};
        for (const [sid, st] of sessionStatuses.entries()) {
          if (st === "busy" || st === "waiting") {
            active[sid] = { type: st };
          }
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ data: active }));
        return;
      }

      const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (sessionMatch?.[1]) {
        const id = decodeURIComponent(sessionMatch[1]);
        const session = opencodeSessions.get(id);
        if (!session) {
          res
            .writeHead(404, { "content-type": "application/json" })
            .end(JSON.stringify({ error: "not found" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            data: {
              id: session.id,
              title: session.title,
              location: { directory: session.directory },
              ...(session.parentId ? { parentID: session.parentId } : {}),
              ...(session.metadata ? { metadata: session.metadata } : {}),
              time: session.archived ? { archived: 1_700_000_000 } : {},
            },
          }),
        );
        return;
      }

      const msgMatch = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
      if (msgMatch?.[1]) {
        const id = decodeURIComponent(msgMatch[1]);
        const session = opencodeSessions.get(id);
        if (!session) {
          res
            .writeHead(404, { "content-type": "application/json" })
            .end(JSON.stringify({ error: "not found" }));
          return;
        }
        const limitRaw = Number(url.searchParams.get("limit") ?? "50");
        const limit =
          Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 50;
        const offsetRaw = Number(url.searchParams.get("cursor") ?? "0");
        const offset =
          Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;
        const slice = session.recordsNewestFirst.slice(offset, offset + limit);
        const nextOffset =
          offset + limit < session.recordsNewestFirst.length
            ? String(offset + limit)
            : null;
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            data: slice,
            cursor: { next: nextOffset },
          }),
        );
        return;
      }

      res.writeHead(404).end();
    });
    opencodePort = await listenServer(opencodeServer);
  }

  const env: NodeJS.ProcessEnv = {
    OPENCHAMBER_SERVICE_TOKEN: serviceToken,
    OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
    OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${callbackPort}`,
    ...(opencodeServer
      ? { OPENCHAMBER_OPENCODE_URL: `http://127.0.0.1:${opencodePort}` }
      : {}),
    [DISCOVERY_ENV_KEY]: discoveryFile,
  };

  const spawnService = () =>
    createSessionWatcherService({
      env,
      port: 0,
      token: serviceToken,
      dataDir,
      now,
      deferredIntervalMs: 60_000,
      reconcileIntervalMs: 60_000,
      ...(options?.subagentSettleMs !== undefined
        ? { subagentSettleMs: options.subagentSettleMs }
        : {}),
    });

  let activeService = await spawnService();

  const harness: TestHarness = {
    get service() {
      return activeService;
    },
    env,
    dataDir,
    discoveryFile,
    sentPrompts,
    sessionStatuses,
    opencodeSessions,
    advanceClock: (deltaMs: number) => {
      clockMs += deltaMs;
    },
    restartService: async () => {
      await activeService.close();
      activeService = await spawnService();
      return activeService;
    },
    setSendError: (fn) => {
      sendErrorHook = fn;
    },
    postSessionEvent: async (evtReq) => {
      const res = await fetch(
        `http://127.0.0.1:${activeService.port}${SESSION_EVENTS_PATH}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${serviceToken}`,
          },
          body: JSON.stringify(evtReq),
        },
      );
      await activeService.drain();
      return res;
    },
    close: async () => {
      await activeService.close();
      await closeServer(callbackServer);
      if (opencodeServer) await closeServer(opencodeServer);
    },
  };

  harnesses.push(harness);
  return harness;
}

function makeTurnEvent(input: {
  id: string;
  type:
    "turn-finished" | "turn-failed" | "session-archived" | "session-deleted";
  sessionId: string;
  directory?: string | null;
  title?: string | null;
  reply?: string;
  error?: { type: string; message: string };
}): GuestSessionEventRequest {
  const baseEvent: GuestSessionEventRequest["event"] = {
    id: input.id,
    type: input.type,
    at: 1_700_000_010_000,
    session: { id: input.sessionId, parentId: null },
    project: {
      directory:
        input.directory !== undefined ? input.directory : "/tmp/opencode/proj",
    },
    linked: [],
  };
  if (input.type === "turn-finished") {
    return {
      v: SESSION_EVENTS_WIRE_VERSION,
      requestId: `req_${input.id}`,
      event: baseEvent,
      content: {
        type: "turn-finished",
        sessionTitle: input.title ?? null,
        reply: input.reply ?? "Completed turn.",
        replyTruncated: false,
      },
    };
  }
  if (input.type === "turn-failed") {
    return {
      v: SESSION_EVENTS_WIRE_VERSION,
      requestId: `req_${input.id}`,
      event: baseEvent,
      content: {
        type: "turn-failed",
        sessionTitle: input.title ?? null,
        error: input.error ?? {
          type: "RuntimeError",
          message: "Command exited 1",
        },
      },
    };
  }
  return {
    v: SESSION_EVENTS_WIRE_VERSION,
    requestId: `req_${input.id}`,
    event: baseEvent,
    content: {
      type: input.type,
      sessionTitle: input.title ?? null,
    },
  };
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const h = harnesses.pop();
    if (h) await h.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionWatcher integration", () => {
  it("enforces Bearer auth, exposes /health and discovery file, and cleans up on close", async () => {
    const h = await createTestHarness();
    expect(existsSync(h.discoveryFile)).toBe(true);
    expect(readServiceDiscovery(h.env)?.port).toBe(h.service.port!);

    const unauth = await fetch(`http://127.0.0.1:${h.service.port}/health`);
    expect(unauth.status).toBe(401);

    const health = await fetch(`http://127.0.0.1:${h.service.port}/health`, {
      headers: { authorization: `Bearer ${h.service.token}` },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    await h.close();
    harnesses.pop();
    expect(existsSync(h.discoveryFile)).toBe(false);
  });

  it("supports plugin tool start/list/stop, rejects self-watch, missing, and archived sessions", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_lead", {
      id: "ses_lead",
      title: "Lead Orchestrator",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_worker", {
      id: "ses_worker",
      title: "Worker Agent",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_archived", {
      id: "ses_archived",
      title: "Old Task",
      directory: "/tmp/opencode/proj",
      archived: true,
      recordsNewestFirst: [],
    });

    // Self-watch rejected
    const selfRes = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "start", targetSessionId: "ses_lead" },
          { sessionID: "ses_lead" },
          { env: h.env },
        )
      ).content,
    ) as { ok: boolean; error?: string };
    expect(selfRes.ok).toBe(false);
    expect(selfRes.error).toContain("Cannot watch self");

    // Missing target rejected
    const missingRes = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "start", targetSessionId: "ses_missing" },
          { sessionID: "ses_lead" },
          { env: h.env },
        )
      ).content,
    ) as { ok: boolean; error?: string };
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error).toContain("not found");

    // Archived target rejected
    const archRes = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "start", targetSessionId: "ses_archived" },
          { sessionID: "ses_lead" },
          { env: h.env },
        )
      ).content,
    ) as { ok: boolean; error?: string };
    expect(archRes.ok).toBe(false);
    expect(archRes.error).toContain("archived");

    // Valid start
    const startRes = JSON.parse(
      (
        await executeSessionWatchTool(
          {
            action: "start",
            targetSessionId: "ses_worker",
            label: "DB refactor",
          },
          { sessionID: "ses_lead" },
          { env: h.env },
        )
      ).content,
    ) as {
      ok: boolean;
      created: boolean;
      watch: { targetTitle: string; label: string };
    };
    expect(startRes.ok).toBe(true);
    expect(startRes.created).toBe(true);
    expect(startRes.watch.targetTitle).toBe("Worker Agent");
    expect(startRes.watch.label).toBe("DB refactor");

    // List
    const listRes = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "list" },
          { sessionID: "ses_lead" },
          { env: h.env },
        )
      ).content,
    ) as {
      ok: boolean;
      watches: Array<{ targetSessionId: string }>;
      totalActiveWatches: number;
    };
    expect(listRes.ok).toBe(true);
    expect(listRes.watches.map((w) => w.targetSessionId)).toEqual([
      "ses_worker",
    ]);
    expect(listRes.totalActiveWatches).toBe(1);

    // Stop
    const stopRes = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "stop", targetSessionId: "ses_worker" },
          { sessionID: "ses_lead" },
          { env: h.env },
        )
      ).content,
    ) as { ok: boolean; removed: boolean };
    expect(stopRes.ok).toBe(true);
    expect(stopRes.removed).toBe(true);

    const listAfter = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "list" },
          { sessionID: "ses_lead" },
          { env: h.env },
        )
      ).content,
    ) as { ok: boolean; watches: unknown[] };
    expect(listAfter.watches).toHaveLength(0);
  });

  it("pushes continuous turn-finished and turn-failed updates to callingSessionId", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_lead", {
      id: "ses_lead",
      title: "Lead",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_worker", {
      id: "ses_worker",
      title: "Worker",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });

    await h.service.startWatch({
      callingSessionId: "ses_lead",
      targetSessionId: "ses_worker",
      label: "continuous",
    });

    // Turn 1: turn-finished
    h.opencodeSessions.get("ses_worker")!.recordsNewestFirst.unshift(
      { id: "idle_1", type: "idle", time: { created: 300 } },
      { id: "asst_1", type: "assistant", time: { created: 200 } },
      {
        id: "usr_1",
        type: "user",
        text: "Run step 1",
        time: { created: 100 },
      },
    );
    const res1 = await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_t1",
        type: "turn-finished",
        sessionId: "ses_worker",
        title: "Worker",
        reply: "Step 1 done",
      }),
    );
    expect(res1.status).toBe(200);
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.sentPrompts[0]?.sessionId).toBe("ses_lead");
    expect(h.sentPrompts[0]?.prompt).toContain(
      '<session-watch sessionID="ses_worker" title="Worker" state="completed">',
    );
    expect(h.sentPrompts[0]?.prompt).toContain("Step 1 done");

    // Duplicate event.id is ignored
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_t1",
        type: "turn-finished",
        sessionId: "ses_worker",
        title: "Worker",
        reply: "Step 1 done",
      }),
    );
    expect(h.sentPrompts).toHaveLength(1);

    // Turn 2: turn-failed (continuous watch stays active!)
    h.opencodeSessions.get("ses_worker")!.recordsNewestFirst.unshift(
      { id: "asst_2", type: "assistant", time: { created: 500 } },
      {
        id: "usr_2",
        type: "user",
        text: "Run step 2",
        time: { created: 400 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_t2",
        type: "turn-failed",
        sessionId: "ses_worker",
        title: "Worker",
        error: { type: "ToolError", message: "Disk full" },
      }),
    );
    expect(h.sentPrompts).toHaveLength(2);
    expect(h.sentPrompts[1]?.prompt).toContain(
      '<session-watch sessionID="ses_worker" title="Worker" state="failed">',
    );
    expect(h.sentPrompts[1]?.prompt).toContain("Error (ToolError):\nDisk full");

    // Turn 3: another turn-finished
    h.opencodeSessions.get("ses_worker")!.recordsNewestFirst.unshift(
      { id: "idle_3", type: "idle", time: { created: 800 } },
      { id: "asst_3", type: "assistant", time: { created: 700 } },
      {
        id: "usr_3",
        type: "user",
        text: "Retry step 2",
        time: { created: 600 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_t3",
        type: "turn-finished",
        sessionId: "ses_worker",
        title: "Worker",
        reply: "Step 2 fixed",
      }),
    );
    expect(h.sentPrompts).toHaveLength(3);
    expect(h.service.store.listWatches()[0]?.deliveryCount).toBe(3);
  });

  it("prevents infinite loops on mutual watches (including subagent reactions) and suppresses idle compaction", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_a", {
      id: "ses_a",
      title: "Session A",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_b", {
      id: "ses_b",
      title: "Session B",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });

    // Mutual watch: A watches B, and B watches A
    await h.service.startWatch({
      callingSessionId: "ses_a",
      targetSessionId: "ses_b",
    });
    await h.service.startWatch({
      callingSessionId: "ses_b",
      targetSessionId: "ses_a",
    });

    // Real user turn on B -> notifies A (and mock callback appends <session-watch> message to A)
    h.opencodeSessions.get("ses_b")!.recordsNewestFirst.unshift(
      { id: "idle_b1", type: "idle", time: { created: 200 } },
      { id: "asst_b1", type: "assistant", time: { created: 150 } },
      {
        id: "usr_b1",
        type: "user",
        text: "Real human prompt on B",
        time: { created: 100 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_b1",
        type: "turn-finished",
        sessionId: "ses_b",
        title: "Session B",
        reply: "B finished",
      }),
    );
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.sentPrompts[0]?.sessionId).toBe("ses_a");
    expect(isWatchDeliveryPrompt(h.sentPrompts[0]?.prompt)).toBe(true);

    // Suppose A also spawns an Explore subagent while reacting to <session-watch> and finishes after subagent completion:
    // MUST STILL NOT bounce back to B!
    h.opencodeSessions.get("ses_a")!.recordsNewestFirst.unshift(
      { id: "idle_a2", type: "idle", time: { created: 360 } },
      {
        id: "asst_a2",
        type: "assistant",
        finish: "stop",
        time: { created: 350 },
      },
      {
        id: "syn_a_sub",
        type: "synthetic",
        metadata: { source: "subagent", state: "completed" },
        text: '<subagent sessionID="ses_sub" state="completed">\nChecked\n</subagent>',
        time: { created: 340 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_a1",
        type: "turn-finished",
        sessionId: "ses_a",
        title: "Session A",
        reply: "A acknowledged after subagent check",
      }),
    );
    expect(h.sentPrompts).toHaveLength(1);

    // Automatic +330s idle compaction on B ([idle, compaction, idle]) -> MUST NOT re-send B's stale reply to A!
    h.opencodeSessions.get("ses_b")!.recordsNewestFirst.unshift(
      { id: "idle_b_cmp", type: "idle", time: { created: 530 } },
      {
        id: "cmp_b",
        type: "compaction",
        metadata: { keepID: "usr_b1" },
        time: { created: 500 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_b_cmp",
        type: "turn-finished",
        sessionId: "ses_b",
        title: "Session B",
        reply: "B finished",
      }),
    );
    expect(h.sentPrompts).toHaveLength(1);
  });

  it("breaks 3-hop watch cycles (A -> B -> C -> A) and clears pending tokens after steered human turns", async () => {
    const h = await createTestHarness();
    for (const id of ["ses_a", "ses_b", "ses_c"]) {
      h.opencodeSessions.set(id, {
        id,
        title: id.toUpperCase(),
        directory: "/tmp/opencode/proj",
        recordsNewestFirst: [],
      });
    }

    // 3-hop cycle: A watches B, B watches C, C watches A
    await h.service.startWatch({
      callingSessionId: "ses_a",
      targetSessionId: "ses_b",
    });
    await h.service.startWatch({
      callingSessionId: "ses_b",
      targetSessionId: "ses_c",
    });
    await h.service.startWatch({
      callingSessionId: "ses_c",
      targetSessionId: "ses_a",
    });

    // Human prompts C -> notifies B (<session-watch> pushed to B)
    h.opencodeSessions.get("ses_c")!.recordsNewestFirst.unshift(
      { id: "idle_c1", type: "idle", time: { created: 200 } },
      {
        id: "asst_c1",
        type: "assistant",
        finish: "stop",
        time: { created: 150 },
      },
      {
        id: "usr_c1",
        type: "user",
        text: "Start work on C",
        time: { created: 100 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_c1",
        type: "turn-finished",
        sessionId: "ses_c",
        reply: "C completed",
      }),
    );
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.sentPrompts[0]?.sessionId).toBe("ses_b");

    // B reacts to C's <session-watch> -> suppressed (does NOT propagate to A!)
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_b_react",
        type: "turn-finished",
        sessionId: "ses_b",
        reply: "B saw C",
      }),
    );
    expect(h.sentPrompts).toHaveLength(1);

    // Now C finishes a 2nd turn -> pushes a fresh pending token onto B (<session-watch> steered while B is busy),
    // and a human prompt is steered into that SAME turn on B (remove the mock callback's trailing idle so both
    // <session-watch> and the human prompt belong to one slice -> origin === "user").
    h.opencodeSessions.get("ses_c")!.recordsNewestFirst.unshift(
      { id: "idle_c2", type: "idle", time: { created: 300 } },
      {
        id: "asst_c2",
        type: "assistant",
        finish: "stop",
        time: { created: 280 },
      },
      {
        id: "usr_c2",
        type: "user",
        text: "Second task on C",
        time: { created: 250 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_c2",
        type: "turn-finished",
        sessionId: "ses_c",
        reply: "C completed step 2",
      }),
    );
    expect(h.sentPrompts).toHaveLength(2);
    expect(h.sentPrompts[1]?.sessionId).toBe("ses_b");

    // Remove the mock callback's leading idle on ses_b so usr_b_human steers into the SAME turn as evt_c2's <session-watch>
    h.opencodeSessions.get("ses_b")!.recordsNewestFirst.shift();
    h.opencodeSessions.get("ses_b")!.recordsNewestFirst.unshift(
      { id: "idle_b_human", type: "idle", time: { created: 400 } },
      {
        id: "asst_b_human",
        type: "assistant",
        finish: "stop",
        time: { created: 350 },
      },
      {
        id: "usr_b_human",
        type: "user",
        text: "Human steer on B",
        time: { created: 320 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_b_steered",
        type: "turn-finished",
        sessionId: "ses_b",
        reply: "B finished human steer",
      }),
    );
    expect(h.sentPrompts).toHaveLength(3);
    expect(h.sentPrompts[2]?.sessionId).toBe("ses_a");

    // A's pure reaction to B's delivery is also suppressed (does NOT bounce back to C!)
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_a_react",
        type: "turn-finished",
        sessionId: "ses_a",
        reply: "A saw B",
      }),
    );
    expect(h.sentPrompts).toHaveLength(3);

    // Remove ses_b from mock OpenCode server so classifyLatestTurn("ses_b") returns "unavailable" (404 on /message):
    // because evt_c2's pending token on ses_b was cleared when evt_b_steered confirmed "user", B's next real turn still delivers to A!
    h.opencodeSessions.delete("ses_b");
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_b_unavail",
        type: "turn-finished",
        sessionId: "ses_b",
        reply: "B turn during transient OpenCode outage",
      }),
    );
    expect(h.sentPrompts).toHaveLength(4);
    expect(h.sentPrompts[3]?.sessionId).toBe("ses_a");
  });

  it("delivers multi-project orchestrator turns resumed by subagents and handovers even across >50-step pagination", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_caller", {
      id: "ses_caller",
      title: "Coordinate multi-project release",
      directory: "/tmp/opencode/project-a",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_worker_a", {
      id: "ses_worker_a",
      title: "Worker A orchestrator",
      directory: "/tmp/opencode/project-a",
      recordsNewestFirst: [
        {
          id: "idle_a_0",
          type: "idle",
          outcome: "succeeded",
          time: { created: 200 },
        },
        {
          id: "asst_a_0",
          type: "assistant",
          finish: "stop",
          time: { created: 150 },
        },
        {
          id: "usr_a_0",
          type: "user",
          metadata: {
            openchamber: { promptedBy: { sessionID: "ses_caller" } },
          },
          text: "Please implement the Backend half of the shared API contract.",
          time: { created: 100 },
        },
      ],
    });
    h.opencodeSessions.set("ses_worker_b", {
      id: "ses_worker_b",
      title: "Worker B orchestrator",
      directory: "/tmp/opencode/project-b",
      recordsNewestFirst: [
        {
          id: "idle_b_0",
          type: "idle",
          outcome: "succeeded",
          time: { created: 210 },
        },
        {
          id: "asst_b_0",
          type: "assistant",
          finish: "stop",
          time: { created: 160 },
        },
        {
          id: "usr_b_0",
          type: "user",
          metadata: {
            openchamber: { promptedBy: { sessionID: "ses_caller" } },
          },
          text: "Please implement the Frontend half of the shared API contract.",
          time: { created: 110 },
        },
      ],
    });

    await executeSessionWatchTool(
      {
        action: "start",
        targetSessionId: "ses_worker_a",
        label: "Backend contract",
      },
      { sessionID: "ses_caller" },
      { env: h.env },
    );
    await executeSessionWatchTool(
      {
        action: "start",
        targetSessionId: "ses_worker_b",
        label: "Frontend contract",
      },
      { sessionID: "ses_caller" },
      { env: h.env },
    );

    // 1. Worker B finishes a Reviewer-subagent resumed turn in /tmp/opencode/project-b
    h.opencodeSessions.get("ses_worker_b")!.recordsNewestFirst.unshift(
      {
        id: "idle_b_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 996 },
      },
      ...Array.from({ length: 7 }, (_, idx) => ({
        id: `asst_b_1_${7 - idx}`,
        type: "assistant",
        finish: idx === 0 ? "stop" : "tool-calls",
        time: { created: 980 - idx },
      })),
      {
        id: "syn_b_rev",
        type: "synthetic",
        metadata: {
          source: "subagent",
          childID: "ses_rev_b",
          agent: "Reviewer",
          state: "completed",
        },
        text: '<subagent sessionID="ses_rev_b" state="completed">\nLGTM\n</subagent>',
        time: { created: 896 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_worker_b_1",
        type: "turn-finished",
        sessionId: "ses_worker_b",
        directory: "/tmp/opencode/project-b",
        title: "Worker B orchestrator",
        reply: "Worker B API contract implementation verified.",
      }),
    );

    // Watcher is now busy processing Worker B's notification when Worker A finishes 1.6s later with 61 assistant messages (> 1 page)
    h.sessionStatuses.set("ses_caller", "busy");
    h.opencodeSessions.get("ses_worker_a")!.recordsNewestFirst.unshift(
      {
        id: "idle_a_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 998 },
      },
      ...Array.from({ length: 61 }, (_, idx) => ({
        id: `asst_a_1_${61 - idx}`,
        type: "assistant",
        finish: idx === 0 ? "stop" : "tool-calls",
        time: { created: 990 - idx },
      })),
      {
        id: "syn_a_exp",
        type: "synthetic",
        metadata: {
          source: "subagent",
          childID: "ses_exp_a",
          agent: "Explore",
          state: "completed",
        },
        text: '<subagent sessionID="ses_exp_a" state="completed">\nExplored\n</subagent>',
        time: { created: 785 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_worker_a_1",
        type: "turn-finished",
        sessionId: "ses_worker_a",
        directory: "/tmp/opencode/project-a",
        title: "Worker A orchestrator",
        reply: "Worker A API contract implementation verified.",
      }),
    );

    expect(h.sentPrompts).toHaveLength(2);
    expect(h.sentPrompts[0]?.sessionId).toBe("ses_caller");
    expect(h.sentPrompts[0]?.prompt).toContain(
      "directory: /tmp/opencode/project-b",
    );
    expect(h.sentPrompts[0]?.prompt).toContain(
      "Worker B API contract implementation verified.",
    );
    expect(h.sentPrompts[1]?.sessionId).toBe("ses_caller");
    expect(h.sentPrompts[1]?.prompt).toContain(
      "directory: /tmp/opencode/project-a",
    );
    expect(h.sentPrompts[1]?.prompt).toContain(
      "Worker A API contract implementation verified.",
    );

    // 2. Worker B later receives an openchamber-lead-handover + openchamber-session completion -> also delivered
    h.opencodeSessions.get("ses_worker_b")!.recordsNewestFirst.unshift(
      {
        id: "idle_b_3",
        type: "idle",
        outcome: "succeeded",
        time: { created: 1_800 },
      },
      {
        id: "asst_b_3",
        type: "assistant",
        finish: "stop",
        time: { created: 1_790 },
      },
      {
        id: "syn_b_sess",
        type: "synthetic",
        metadata: {
          source: "openchamber-session",
          sessionID: "ses_child_worker",
          state: "completed",
        },
        text: '<openchamber-session sessionID="ses_child_worker" state="completed" title="Child">\nDone\n</openchamber-session>',
        time: { created: 1_750 },
      },
      {
        id: "idle_b_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 1_600 },
      },
      {
        id: "asst_b_2",
        type: "assistant",
        finish: "stop",
        time: { created: 1_590 },
      },
      {
        id: "syn_b_handover",
        type: "synthetic",
        metadata: {
          source: "openchamber-lead-handover",
          sessionID: "ses_child_worker",
        },
        text: "The user handed you the session ses_child_worker.",
        time: { created: 1_550 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_worker_b_2",
        type: "turn-finished",
        sessionId: "ses_worker_b",
        directory: "/tmp/opencode/project-b",
        title: "Worker B orchestrator",
        reply: "Follow-up handover completed.",
      }),
    );

    expect(h.sentPrompts).toHaveLength(3);
    const listRes = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "list" },
          { sessionID: "ses_caller" },
          { env: h.env },
        )
      ).content,
    ) as {
      ok: boolean;
      watches: Array<{
        id: string;
        deliveryCount: number;
        createdAt: number;
        updatedAt: number;
      }>;
    };
    expect(listRes.ok).toBe(true);
    const workerAWatch = listRes.watches.find(
      (w) => w.id === "ses_caller::ses_worker_a",
    );
    const workerBWatch = listRes.watches.find(
      (w) => w.id === "ses_caller::ses_worker_b",
    );
    expect(workerAWatch?.deliveryCount).toBe(1);
    expect(workerBWatch?.deliveryCount).toBe(2);
  });

  it("prevents mutual bounce loops via pending-delivery guard even when OpenCode API is absent", async () => {
    const h = await createTestHarness({ withOpenCode: false });
    await h.service.startWatch({
      callingSessionId: "ses_a",
      targetSessionId: "ses_b",
    });
    await h.service.startWatch({
      callingSessionId: "ses_b",
      targetSessionId: "ses_a",
    });

    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_no_oc_1",
        type: "turn-finished",
        sessionId: "ses_b",
        reply: "B real reply",
      }),
    );
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.sentPrompts[0]?.sessionId).toBe("ses_a");

    // Next turn completion on ses_a consumes the pending watch-delivery guard and is suppressed
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_no_oc_2",
        type: "turn-finished",
        sessionId: "ses_a",
        reply: "A reaction",
      }),
    );
    expect(h.sentPrompts).toHaveLength(1);
  });

  it("automatically cleans up watches when either target or calling session is archived or deleted, and on startup reconcile", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_lead_1", {
      id: "ses_lead_1",
      title: "L1",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_lead_2", {
      id: "ses_lead_2",
      title: "L2",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_w1", {
      id: "ses_w1",
      title: "W1",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_w2", {
      id: "ses_w2",
      title: "W2",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_w3", {
      id: "ses_w3",
      title: "W3",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });

    await h.service.startWatch({
      callingSessionId: "ses_lead_1",
      targetSessionId: "ses_w1",
    });
    await h.service.startWatch({
      callingSessionId: "ses_lead_1",
      targetSessionId: "ses_w2",
    });
    await h.service.startWatch({
      callingSessionId: "ses_lead_2",
      targetSessionId: "ses_w2",
    });
    await h.service.startWatch({
      callingSessionId: "ses_lead_2",
      targetSessionId: "ses_w3",
    });

    // Target archived -> removes both watches targeting ses_w2
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_arch",
        type: "session-archived",
        sessionId: "ses_w2",
      }),
    );
    expect(h.service.store.listWatches().map((w) => w.id)).toEqual([
      "ses_lead_1::ses_w1",
      "ses_lead_2::ses_w3",
    ]);

    // Calling session deleted -> removes watch owned by ses_lead_1
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_del",
        type: "session-deleted",
        sessionId: "ses_lead_1",
      }),
    );
    expect(h.service.store.listWatches().map((w) => w.id)).toEqual([
      "ses_lead_2::ses_w3",
    ]);

    // Offline archive + startup reconcile removes ses_lead_2::ses_w3
    h.opencodeSessions.get("ses_w3")!.archived = true;
    const pruned = await h.service.reconcileWithOpenCode();
    expect(pruned).toBe(1);
    expect(h.service.store.listWatches()).toHaveLength(0);
  });

  it("defers deliveries while watcher is in waiting state and flushes once idle", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_lead", {
      id: "ses_lead",
      title: "Lead",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_worker", {
      id: "ses_worker",
      title: "Worker",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });

    await h.service.startWatch({
      callingSessionId: "ses_lead",
      targetSessionId: "ses_worker",
    });
    h.sessionStatuses.set("ses_lead", "waiting");

    h.opencodeSessions
      .get("ses_worker")!
      .recordsNewestFirst.unshift(
        { id: "idle_1", type: "idle", time: { created: 200 } },
        { id: "asst_1", type: "assistant", time: { created: 150 } },
        { id: "usr_1", type: "user", text: "Do task", time: { created: 100 } },
      );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_wait_1",
        type: "turn-finished",
        sessionId: "ses_worker",
        title: "Worker",
        reply: "Deferred result",
      }),
    );
    expect(h.sentPrompts).toHaveLength(0);

    // Watcher finishes answering user form -> before deferredTimer runs, a 2nd turn finishes!
    // sendUpdateToWatcher must drain Turn 1 FIFO BEFORE sending Turn 2, leaving afterIdleId at idle_2 (no backward rewind or duplicate reconcile!).
    h.sessionStatuses.set("ses_lead", "idle");
    h.opencodeSessions.get("ses_worker")!.recordsNewestFirst.unshift(
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 400 },
      },
      {
        id: "asst_2",
        type: "assistant",
        finish: "stop",
        content: [{ type: "text", text: "Immediate second result" }],
        time: { created: 350 },
      },
      { id: "usr_2", type: "user", text: "Do task 2", time: { created: 300 } },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_wait_2",
        type: "turn-finished",
        sessionId: "ses_worker",
        title: "Worker",
        reply: "Immediate second result",
      }),
    );

    expect(h.sentPrompts).toHaveLength(2);
    expect(h.sentPrompts[0]?.prompt).toContain("Deferred result");
    expect(h.sentPrompts[1]?.prompt).toContain("Immediate second result");
    expect(h.service.store.getWatch("ses_lead::ses_worker")?.afterIdleId).toBe(
      "idle_2",
    );

    await h.service.flushDeferredDeliveries();
    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(2);
  });

  it("prunes stale watches if sessions.send returns 404", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_lead", {
      id: "ses_lead",
      title: "Lead",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_worker", {
      id: "ses_worker",
      title: "Worker",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [
        { id: "usr_1", type: "user", text: "Go", time: { created: 100 } },
      ],
    });

    await h.service.startWatch({
      callingSessionId: "ses_lead",
      targetSessionId: "ses_worker",
    });
    h.setSendError((sessionId) =>
      sessionId === "ses_lead"
        ? { status: 404, code: "SESSION_FAILED", message: "Session not found" }
        : null,
    );

    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_404",
        type: "turn-finished",
        sessionId: "ses_worker",
        reply: "Done",
      }),
    );
    expect(h.service.store.listWatches()).toHaveLength(0);
  });

  it("builds valid GuestStatusView matching SDK schema and handles Work Status Stop button", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_lead", {
      id: "ses_lead",
      title: "Lead",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_worker", {
      id: "ses_worker",
      title: "Worker",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });

    await h.service.startWatch({
      callingSessionId: "ses_lead",
      targetSessionId: "ses_worker",
      label: "build",
    });

    const statusRes = await fetch(`http://127.0.0.1:${h.service.port}/status`, {
      headers: { authorization: `Bearer ${h.service.token}` },
    });
    expect(statusRes.status).toBe(200);
    const view = await statusRes.json();
    const parsed = guestStatusViewSchema.safeParse(view);
    expect(parsed.success).toBe(true);

    const rows = (view as { rows: Array<{ actions?: Array<{ id: string }> }> })
      .rows;
    const stopActionId = rows.find((r) => r.actions && r.actions.length > 0)
      ?.actions?.[0]?.id;
    expect(stopActionId).toBeDefined();

    const postStop = await fetch(`http://127.0.0.1:${h.service.port}/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${h.service.token}`,
      },
      body: JSON.stringify({ id: stopActionId }),
    });
    expect(postStop.status).toBe(200);
    const afterView = await postStop.json();
    expect(guestStatusViewSchema.safeParse(afterView).success).toBe(true);
    expect(h.service.store.listWatches()).toHaveLength(0);
  });

  it("reports targetStatus (idle, busy, waiting, and active child subagents) and guidance note on start", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_caller", {
      id: "ses_caller",
      title: "Caller",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_already_idle", {
      id: "ses_already_idle",
      title: "Fast Worker",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [
        {
          id: "idle_done",
          type: "idle",
          outcome: "succeeded",
          time: { created: 200 },
        },
        {
          id: "asst_done",
          type: "assistant",
          finish: "stop",
          content: [{ type: "text", text: "Already finished." }],
          time: { created: 150 },
        },
        {
          id: "usr_done",
          type: "user",
          text: "Quick task",
          time: { created: 100 },
        },
      ],
    });
    h.opencodeSessions.set("ses_waiting_target", {
      id: "ses_waiting_target",
      title: "Waiting Worker",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.sessionStatuses.set("ses_waiting_target", "waiting");

    h.opencodeSessions.set("ses_parent_idle_with_child", {
      id: "ses_parent_idle_with_child",
      title: "Orchestrator Waiting on Subagent",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [
        {
          id: "idle_p1",
          type: "idle",
          outcome: "succeeded",
          time: { created: 300 },
        },
        {
          id: "asst_p1",
          type: "assistant",
          finish: "stop",
          time: { created: 250 },
        },
        {
          id: "usr_p1",
          type: "user",
          text: "Delegate review",
          time: { created: 200 },
        },
      ],
    });
    h.opencodeSessions.set("ses_active_subagent", {
      id: "ses_active_subagent",
      title: "Reviewer Subagent",
      directory: "/tmp/opencode/proj",
      parentId: "ses_parent_idle_with_child",
      recordsNewestFirst: [],
    });
    h.sessionStatuses.set("ses_active_subagent", "busy");

    // 1. Already-idle target reports targetStatus: "idle" + baseline afterIdleId (and does NOT replay prior idle_done)
    const idleStart = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "start", targetSessionId: "ses_already_idle" },
          { sessionID: "ses_caller" },
          { env: h.env },
        )
      ).content,
    ) as {
      ok: boolean;
      targetStatus: string;
      note: string;
      watch: { afterIdleId: string | null };
    };
    expect(idleStart.ok).toBe(true);
    expect(idleStart.targetStatus).toBe("idle");
    expect(idleStart.note).toContain("already idle");
    expect(idleStart.watch.afterIdleId).toBe("idle_done");

    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(0);

    // 2. Target blocked on user form/permission reports targetStatus: "waiting"
    const waitingStart = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "start", targetSessionId: "ses_waiting_target" },
          { sessionID: "ses_caller" },
          { env: h.env },
        )
      ).content,
    ) as { ok: boolean; targetStatus: string; note: string };
    expect(waitingStart.ok).toBe(true);
    expect(waitingStart.targetStatus).toBe("waiting");
    expect(waitingStart.note).toContain("waiting on user input");

    // 3. Parent session at idle while its subagent is running in /api/session/active reports targetStatus: "busy"
    const childBusyStart = JSON.parse(
      (
        await executeSessionWatchTool(
          { action: "start", targetSessionId: "ses_parent_idle_with_child" },
          { sessionID: "ses_caller" },
          { env: h.env },
        )
      ).content,
    ) as {
      ok: boolean;
      targetStatus: string;
      watch: { afterIdleId: string; unsettledIdleId?: string };
    };
    expect(childBusyStart.ok).toBe(true);
    expect(childBusyStart.targetStatus).toBe("busy");
    expect(childBusyStart.watch.afterIdleId).toBe("idle_p1");
    expect(childBusyStart.watch.unsettledIdleId).toBe("idle_p1");
  });

  it("persists afterIdleId cursor across restarts, catches up missed turns (including empty-text & failed turns), and deduplicates late session-events", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_caller", {
      id: "ses_caller",
      title: "Caller",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_target", {
      id: "ses_target",
      title: "Target Worker",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [
        {
          id: "idle_0",
          type: "idle",
          outcome: "succeeded",
          time: { created: 200 },
        },
        {
          id: "asst_0",
          type: "assistant",
          finish: "stop",
          time: { created: 150 },
        },
        {
          id: "usr_0",
          type: "user",
          text: "Initial setup",
          time: { created: 100 },
        },
      ],
    });
    h.sessionStatuses.set("ses_target", "busy");

    const started = await h.service.startWatch({
      callingSessionId: "ses_caller",
      targetSessionId: "ses_target",
      label: "offline catchup",
    });
    expect(started.body.targetStatus).toBe("busy");

    // Simulate target finishing two real turns (one tool-only without text reply, one failed)
    // plus an automatic +330s idle compaction while session-watcher is restarting!
    await h.service.close();

    h.sessionStatuses.set("ses_target", "idle");
    h.opencodeSessions.get("ses_target")!.recordsNewestFirst.unshift(
      {
        id: "idle_3_cmp",
        type: "idle",
        outcome: "succeeded",
        time: { created: 900 },
      },
      {
        id: "cmp_3",
        type: "compaction",
        metadata: { keepID: "usr_1" },
        time: { created: 890 },
      },
      {
        id: "idle_2_fail",
        type: "idle",
        outcome: "failed",
        time: { created: 600 },
      },
      {
        id: "asst_2_fail",
        type: "assistant",
        error: { type: "ProviderError", message: "Upstream 503" },
        time: { created: 580 },
      },
      {
        id: "usr_2",
        type: "user",
        text: "Deploy step",
        time: { created: 550 },
      },
      {
        id: "idle_1_notext",
        type: "idle",
        outcome: "succeeded",
        time: { created: 400 },
      },
      {
        id: "asst_1_tool_only",
        type: "assistant",
        finish: "tool-calls",
        content: [{ type: "tool", id: "call_1", name: "edit" }],
        time: { created: 350 },
      },
      {
        id: "usr_1",
        type: "user",
        text: "Apply silent patch",
        time: { created: 300 },
      },
    );

    const restarted = await h.restartService();
    await restarted.reconcileWithOpenCode();

    // Turn 1 (no text reply) and Turn 2 (failed) delivered in chronological order; compaction idle_3_cmp skipped!
    expect(h.sentPrompts).toHaveLength(2);
    expect(h.sentPrompts[0]?.prompt).toContain('state="completed"');
    expect(h.sentPrompts[0]?.prompt).toContain("(no text reply)");
    expect(h.sentPrompts[1]?.prompt).toContain('state="failed"');
    expect(h.sentPrompts[1]?.prompt).toContain(
      "Error (ProviderError):\nUpstream 503",
    );

    const updatedWatch = restarted.store.getWatch("ses_caller::ses_target");
    expect(updatedWatch?.deliveryCount).toBe(2);
    expect(updatedWatch?.afterIdleId).toBe("idle_3_cmp");

    // Late/replayed POST /session-events for already-caught-up idle_3_cmp is a no-op
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_late_dup",
        type: "turn-finished",
        sessionId: "ses_target",
        reply: "Stale replay",
      }),
    );
    expect(h.sentPrompts).toHaveLength(2);
  });

  it("recovers stranded parent turns when a child subagent unexpectedly dies without resuming its parent", async () => {
    const h = await createTestHarness({ subagentSettleMs: 2_000 });
    h.opencodeSessions.set("ses_caller", {
      id: "ses_caller",
      title: "Caller",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });

    // Case A: Watch registered while parent was already at idle_p1 waiting on active subagent ses_sub_dead
    h.opencodeSessions.set("ses_parent_a", {
      id: "ses_parent_a",
      title: "Parent A",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [
        {
          id: "idle_p1",
          type: "idle",
          outcome: "succeeded",
          time: { created: 300 },
        },
        {
          id: "asst_p1",
          type: "assistant",
          finish: "stop",
          content: [{ type: "text", text: "Waiting on reviewer subagent." }],
          time: { created: 250 },
        },
        {
          id: "usr_p1",
          type: "user",
          text: "Run review",
          time: { created: 200 },
        },
      ],
    });
    h.opencodeSessions.set("ses_sub_dead", {
      id: "ses_sub_dead",
      title: "Dead Subagent",
      directory: "/tmp/opencode/proj",
      parentId: "ses_parent_a",
      recordsNewestFirst: [],
    });
    h.sessionStatuses.set("ses_sub_dead", "busy");

    await h.service.startWatch({
      callingSessionId: "ses_caller",
      targetSessionId: "ses_parent_a",
    });

    // While ses_sub_dead is active, reconcile holds delivery
    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(0);

    // Subagent crashes / OpenCode restarts mid-tool-call without resuming ses_parent_a!
    h.sessionStatuses.set("ses_sub_dead", "idle");

    // Even when 5_000ms (>= RECONCILE_INTERVAL_MS) has elapsed since the previous active poll,
    // the FIRST inactive observation records inactiveSince and holds against a brief handoff gap!
    h.advanceClock(5_000);
    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(0);

    // Past the 2s settle window after first inactive observation, reconcile delivers!
    h.advanceClock(2_500);
    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.sentPrompts[0]?.prompt).toContain("Waiting on reviewer subagent.");

    // Subsequent reconciles do not re-deliver idle_p1
    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(1);

    // Case B: Watch registered while parent is at idle_b1 waiting on active subagent ses_sub_ok,
    // and ses_sub_ok finishes NORMALLY (resuming parent to idle_b2) -> only idle_b2 delivers, never idle_b1!
    h.opencodeSessions.set("ses_parent_b", {
      id: "ses_parent_b",
      title: "Parent B",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [
        {
          id: "idle_b1",
          type: "idle",
          outcome: "succeeded",
          time: { created: 400 },
        },
        {
          id: "asst_b1",
          type: "assistant",
          finish: "stop",
          content: [
            { type: "text", text: "Intermediate subagent launch text." },
          ],
          time: { created: 350 },
        },
        {
          id: "usr_b1",
          type: "user",
          text: "Implement feature",
          time: { created: 300 },
        },
      ],
    });
    h.opencodeSessions.set("ses_sub_ok", {
      id: "ses_sub_ok",
      title: "Healthy Subagent",
      directory: "/tmp/opencode/proj",
      parentId: "ses_parent_b",
      recordsNewestFirst: [],
    });
    h.sessionStatuses.set("ses_sub_ok", "busy");

    await h.service.startWatch({
      callingSessionId: "ses_caller",
      targetSessionId: "ses_parent_b",
    });

    // Subagent finishes and resumes Parent B to idle_b2
    h.sessionStatuses.set("ses_sub_ok", "idle");
    h.opencodeSessions.get("ses_parent_b")!.recordsNewestFirst.unshift(
      {
        id: "idle_b2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 700 },
      },
      {
        id: "asst_b2",
        type: "assistant",
        finish: "stop",
        content: [{ type: "text", text: "Final synthesized feature result." }],
        time: { created: 680 },
      },
      {
        id: "syn_sub_ok",
        type: "synthetic",
        metadata: { source: "subagent", state: "completed" },
        text: "<subagent>ok</subagent>",
        time: { created: 600 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_parent_b_done",
        type: "turn-finished",
        sessionId: "ses_parent_b",
        title: "Parent B",
        reply: "Final synthesized feature result.",
      }),
    );

    h.advanceClock(3_000);
    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(2);
    expect(h.sentPrompts[1]?.prompt).toContain(
      "Final synthesized feature result.",
    );
    expect(h.sentPrompts[1]?.prompt).not.toContain(
      "Intermediate subagent launch text.",
    );
  });

  it("does not replay historical turns on back-to-back idles or /undo-reverted afterIdleId", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_caller", {
      id: "ses_caller",
      title: "Caller",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_target", {
      id: "ses_target",
      title: "Target",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [
        {
          id: "idle_5",
          type: "idle",
          outcome: "succeeded",
          time: { created: 500 },
        },
        {
          id: "asst_5",
          type: "assistant",
          finish: "stop",
          content: [{ type: "text", text: "Pre-watch turn 5" }],
          time: { created: 450 },
        },
        { id: "usr_5", type: "user", text: "Turn 5", time: { created: 400 } },
        {
          id: "idle_4",
          type: "idle",
          outcome: "succeeded",
          time: { created: 300 },
        },
        {
          id: "asst_4",
          type: "assistant",
          finish: "stop",
          content: [{ type: "text", text: "Pre-watch turn 4" }],
          time: { created: 250 },
        },
        { id: "usr_4", type: "user", text: "Turn 4", time: { created: 200 } },
      ],
    });

    await h.service.startWatch({
      callingSessionId: "ses_caller",
      targetSessionId: "ses_target",
    });
    expect(
      h.service.store.getWatch("ses_caller::ses_target")?.afterIdleId,
    ).toBe("idle_5");

    // 1. Consecutive bare idle (`[idle_6, idle_5, ...]`) must NOT drop baseline idle_5 or replay turns 5 & 4!
    h.opencodeSessions.get("ses_target")!.recordsNewestFirst.unshift({
      id: "idle_6",
      type: "idle",
      outcome: "succeeded",
      time: { created: 600 },
    });
    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(0);
    expect(
      h.service.store.getWatch("ses_caller::ses_target")?.afterIdleId,
    ).toBe("idle_6");

    // 2. User runs /undo reverting idle_6 and turn 5 back to pre-watch idle_4 (createdAt < watch.createdAt):
    // must NOT replay pre-watch turn 4, and must re-anchor afterIdleId to idle_4!
    h.opencodeSessions.get("ses_target")!.recordsNewestFirst.splice(0, 4);
    expect(
      h.opencodeSessions.get("ses_target")!.recordsNewestFirst[0]?.id,
    ).toBe("idle_4");

    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(0);
    expect(
      h.service.store.getWatch("ses_caller::ses_target")?.afterIdleId,
    ).toBe("idle_4");
  });

  it("supports onlyUnreported safety-net mode across live events, reconciliation, and tool validation", async () => {
    const h = await createTestHarness();
    h.opencodeSessions.set("ses_parent", {
      id: "ses_parent",
      title: "Parent",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_observer", {
      id: "ses_observer",
      title: "Observer",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });
    h.opencodeSessions.set("ses_child", {
      id: "ses_child",
      title: "Child",
      directory: "/tmp/opencode/proj",
      recordsNewestFirst: [],
    });

    // Tool rejects non-boolean onlyUnreported
    const invalidToolRes = JSON.parse(
      (
        await executeSessionWatchTool(
          {
            action: "start",
            targetSessionId: "ses_child",
            onlyUnreported: "yes",
          },
          { sessionID: "ses_parent" },
          { env: h.env },
        )
      ).content,
    ) as { ok: boolean; error?: string };
    expect(invalidToolRes.ok).toBe(false);
    expect(invalidToolRes.error).toContain("boolean");

    // HTTP /watches/start also rejects non-boolean onlyUnreported
    const invalidHttpRes = await fetch(
      `http://127.0.0.1:${h.service.port}/watches/start`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${h.service.token}`,
        },
        body: JSON.stringify({
          callingSessionId: "ses_parent",
          targetSessionId: "ses_child",
          onlyUnreported: "yes",
        }),
      },
    );
    expect(invalidHttpRes.status).toBe(400);

    // Parent watches child with onlyUnreported: true; Observer uses default (omitted / false)
    const startParent = JSON.parse(
      (
        await executeSessionWatchTool(
          {
            action: "start",
            targetSessionId: "ses_child",
            label: "safety net",
            onlyUnreported: true,
          },
          { sessionID: "ses_parent" },
          { env: h.env },
        )
      ).content,
    ) as { ok: boolean; watch: { onlyUnreported?: boolean } };
    expect(startParent.ok).toBe(true);
    expect(startParent.watch.onlyUnreported).toBe(true);

    await h.service.startWatch({
      callingSessionId: "ses_observer",
      targetSessionId: "ses_child",
      label: "always notify",
    });

    // Turn 1: turn-finished WITH completed openchamber_report (OpenCode v2 content[] shape)
    // -> suppressed for ses_parent (with afterIdleId advanced + skip entry), delivered to ses_observer
    h.opencodeSessions.get("ses_child")!.recordsNewestFirst.unshift(
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 300 },
      },
      {
        id: "asst_1_report",
        type: "assistant",
        finish: "tool-calls",
        content: [
          {
            type: "tool",
            id: "call_rep_1",
            name: "openchamber_report",
            state: { status: "completed", input: { action: "report.send" } },
          },
        ],
        time: { created: 200 },
      },
      {
        id: "usr_1",
        type: "user",
        text: "Run step 1",
        time: { created: 100 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_unrep_1",
        type: "turn-finished",
        sessionId: "ses_child",
        title: "Child",
        reply: "Reported turn 1",
      }),
    );
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.sentPrompts[0]?.sessionId).toBe("ses_observer");
    expect(h.service.store.getWatch("ses_parent::ses_child")?.afterIdleId).toBe(
      "idle_1",
    );
    expect(
      h.service
        .getRecentActivity()
        .some(
          (entry) =>
            entry.kind === "skipped" &&
            entry.callingSessionId === "ses_parent" &&
            entry.summary.includes("already reported via openchamber_report"),
        ),
    ).toBe(true);

    // Reconcile must not retry already-skipped idle_1 for ses_parent
    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(1);

    // Turn 2: turn-finished WITHOUT openchamber_report (even though earlier Turn 1 reported!)
    // -> delivered to BOTH ses_parent and ses_observer
    h.opencodeSessions.get("ses_child")!.recordsNewestFirst.unshift(
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 600 },
      },
      {
        id: "asst_2",
        type: "assistant",
        finish: "stop",
        content: [{ type: "text", text: "Unreported turn 2" }],
        time: { created: 500 },
      },
      {
        id: "usr_2",
        type: "user",
        text: "Run step 2",
        time: { created: 400 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_unrep_2",
        type: "turn-finished",
        sessionId: "ses_child",
        title: "Child",
        reply: "Unreported turn 2",
      }),
    );
    expect(h.sentPrompts).toHaveLength(3);
    expect(
      h.sentPrompts
        .slice(1)
        .map((p) => p.sessionId)
        .sort(),
    ).toEqual(["ses_observer", "ses_parent"]);

    // Turn 3: turn-failed WITH completed openchamber_report
    // -> onlyUnreported: true STILL delivers turn-failed!
    h.opencodeSessions.get("ses_child")!.recordsNewestFirst.unshift(
      {
        id: "idle_3",
        type: "idle",
        outcome: "failed",
        time: { created: 900 },
      },
      {
        id: "asst_3",
        type: "assistant",
        error: { type: "ProviderError", message: "Stream dropped" },
        content: [
          {
            type: "tool",
            id: "call_rep_3",
            name: "openchamber_report",
            state: { status: "completed" },
          },
        ],
        time: { created: 800 },
      },
      {
        id: "usr_3",
        type: "user",
        text: "Run step 3",
        time: { created: 700 },
      },
    );
    await h.postSessionEvent(
      makeTurnEvent({
        id: "evt_unrep_3",
        type: "turn-failed",
        sessionId: "ses_child",
        title: "Child",
        error: { type: "ProviderError", message: "Stream dropped" },
      }),
    );
    expect(h.sentPrompts).toHaveLength(5);
    expect(
      h.sentPrompts
        .slice(3)
        .map((p) => p.sessionId)
        .sort(),
    ).toEqual(["ses_observer", "ses_parent"]);

    // Turn 4 (reconcile catch-up path, no live event): reported turn-finished
    // -> suppressed for ses_parent (afterIdleId advances to idle_4), delivered to ses_observer
    h.opencodeSessions.get("ses_child")!.recordsNewestFirst.unshift(
      {
        id: "idle_4",
        type: "idle",
        outcome: "succeeded",
        time: { created: 1_200 },
      },
      {
        id: "asst_4",
        type: "assistant",
        finish: "stop",
        parts: [
          {
            type: "tool",
            tool: "openchamber_report",
            state: { status: "completed" },
          },
        ],
        time: { created: 1_100 },
      },
      {
        id: "usr_4",
        type: "user",
        text: "Run step 4",
        time: { created: 1_000 },
      },
    );
    await h.service.reconcileWithOpenCode();
    expect(h.sentPrompts).toHaveLength(6);
    expect(h.sentPrompts[5]?.sessionId).toBe("ses_observer");
    expect(h.service.store.getWatch("ses_parent::ses_child")?.afterIdleId).toBe(
      "idle_4",
    );
  });
});
