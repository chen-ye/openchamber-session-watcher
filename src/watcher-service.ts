import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  createServiceHost,
  readSessionEventRequest,
  SESSION_EVENTS_PATH,
  ServiceHostError,
  type GuestSessionEventContent,
  type GuestSessionEventRequest,
  type GuestStatusActionEvent,
  type GuestStatusView,
  type ServiceHost,
} from "@openchamber/sdk";
import { clearServiceDiscovery, writeServiceDiscovery } from "./discovery.ts";
import { formatWatchUpdatePrompt } from "./formatter.ts";
import {
  createOpenCodeReadClient,
  type FetchLike,
  type LatestTurnInspection,
  type OpenCodeReadClient,
} from "./opencode-client.ts";
import {
  buildGuestStatusView,
  parseStopActionHash,
  watchActionHash,
} from "./status-view.ts";
import {
  normalizeLabel,
  normalizeSessionId,
  resolveWatchDataDir,
  WatchStore,
} from "./store.ts";
import type {
  SessionActivityStatus,
  SessionWatch,
  WatchActivityEntry,
  WatchEventType,
} from "./types.ts";

const MAX_RECENT_ACTIVITY = 30;
const MAX_SEEN_EVENT_IDS = 500;
const MAX_PENDING_DELIVERY_AGE_MS = 10 * 60_000;
const MAX_DEFERRED_PER_WATCH = 10;
const DEFERRED_FLUSH_INTERVAL_MS = 2_500;
const RECONCILE_INTERVAL_MS = 5_000;
const SUBAGENT_HANDOFF_SETTLE_MS = 2_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export type WatcherServiceHost = Pick<ServiceHost, "sessions">;

export interface SessionWatcherServiceOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly port?: number | null;
  readonly token?: string;
  readonly dataDir?: string;
  readonly serviceHost?: WatcherServiceHost | null;
  readonly opencodeClient?: OpenCodeReadClient | null;
  readonly writeDiscovery?: boolean;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly deferredIntervalMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly subagentSettleMs?: number;
}

export interface RunningSessionWatcherService {
  readonly port: number | null;
  readonly token: string;
  readonly store: WatchStore;
  readonly getStatusView: () => GuestStatusView;
  readonly getRecentActivity: () => ReadonlyArray<WatchActivityEntry>;
  readonly startWatch: (input: {
    readonly callingSessionId: string;
    readonly targetSessionId: string;
    readonly label?: string;
    readonly onlyUnreported?: boolean;
  }) => Promise<{ status: number; body: Record<string, unknown> }>;
  readonly stopWatch: (input: {
    readonly callingSessionId: string;
    readonly targetSessionId: string;
  }) => Promise<{ status: number; body: Record<string, unknown> }>;
  readonly processSessionEvent: (
    evt: GuestSessionEventRequest,
  ) => Promise<void>;
  readonly reconcileWithOpenCode: () => Promise<number>;
  readonly flushDeferredDeliveries: () => Promise<void>;
  readonly drain: () => Promise<void>;
  readonly close: () => Promise<void>;
}

interface DeliveryCursor {
  readonly afterIdleId?: string | null;
  readonly lastDeliveredRecordId?: string | null;
}

interface DeferredDelivery {
  readonly watchId: string;
  readonly callingSessionId: string;
  readonly targetSessionId: string;
  readonly eventType: WatchEventType;
  readonly targetTitle: string | null | undefined;
  readonly directory: string | null | undefined;
  readonly prompt: string;
  readonly cursor?: DeliveryCursor;
  readonly createdAt: number;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeded maximum size"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isNotFoundError(err: unknown): boolean {
  if (err instanceof ServiceHostError && err.status === 404) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /session not found|\b404\b/i.test(msg);
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function createSessionWatcherService(
  options: SessionWatcherServiceOptions = {},
): Promise<RunningSessionWatcherService> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const token = options.token ?? env.OPENCHAMBER_SERVICE_TOKEN ?? "";
  const dataDir = options.dataDir ?? resolveWatchDataDir(env);
  const store = new WatchStore({ dataDir, now });

  let serviceHost: WatcherServiceHost | null =
    options.serviceHost !== undefined
      ? options.serviceHost
      : env.OPENCHAMBER_HOST_CALLBACK_URL && token
        ? createServiceHost({ env })
        : null;

  const opencodeUrl = env.OPENCHAMBER_OPENCODE_URL?.trim() ?? "";
  const opencodeClient: OpenCodeReadClient | null =
    options.opencodeClient !== undefined
      ? options.opencodeClient
      : opencodeUrl && token
        ? createOpenCodeReadClient({
            opencodeUrl,
            token,
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          })
        : null;

  const recentActivity: WatchActivityEntry[] = [];
  const seenEventIds = new Set<string>();
  const pendingDeliveriesBySession = new Map<string, number[]>();
  const deferredByWatch = new Map<string, DeferredDelivery[]>();
  const seenActiveTargets = new Set<string>();
  const inactiveSinceByTarget = new Map<string, number>();
  const subagentSettleMs =
    options.subagentSettleMs ?? SUBAGENT_HANDOFF_SETTLE_MS;

  let queueTail: Promise<void> = Promise.resolve();
  let closed = false;

  const noteTargetActive = (sessionId: string): void => {
    seenActiveTargets.add(sessionId);
    inactiveSinceByTarget.delete(sessionId);
  };

  const clearTargetActivityTracking = (sessionId: string): void => {
    seenActiveTargets.delete(sessionId);
    inactiveSinceByTarget.delete(sessionId);
  };

  const pushActivity = (
    entry: Omit<WatchActivityEntry, "id" | "timestamp">,
  ): void => {
    recentActivity.unshift({
      id: crypto.randomUUID().slice(0, 8),
      timestamp: now(),
      ...entry,
    });
    if (recentActivity.length > MAX_RECENT_ACTIVITY) {
      recentActivity.length = MAX_RECENT_ACTIVITY;
    }
  };

  const recordSeenEventId = (eventId: string): boolean => {
    if (seenEventIds.has(eventId)) return false;
    if (seenEventIds.size >= MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next();
      if (!oldest.done) seenEventIds.delete(oldest.value);
    }
    seenEventIds.add(eventId);
    return true;
  };

  const prunePendingDeliveries = (sessionId: string): number[] => {
    const cutoff = now() - MAX_PENDING_DELIVERY_AGE_MS;
    const list = (pendingDeliveriesBySession.get(sessionId) ?? []).filter(
      (ts) => ts >= cutoff,
    );
    if (list.length === 0) {
      pendingDeliveriesBySession.delete(sessionId);
    } else {
      pendingDeliveriesBySession.set(sessionId, list);
    }
    return list;
  };

  const pushPendingDelivery = (sessionId: string): number => {
    const timestamp = now();
    const list = prunePendingDeliveries(sessionId);
    list.push(timestamp);
    pendingDeliveriesBySession.set(sessionId, list);
    return timestamp;
  };

  const popLatestPendingDelivery = (sessionId: string): boolean => {
    const list = prunePendingDeliveries(sessionId);
    if (list.length === 0) return false;
    list.pop();
    if (list.length === 0) pendingDeliveriesBySession.delete(sessionId);
    else pendingDeliveriesBySession.set(sessionId, list);
    return true;
  };

  const purgeSessionAuxiliaryState = (sessionId: string): void => {
    pendingDeliveriesBySession.delete(sessionId);
    clearTargetActivityTracking(sessionId);
    for (const [watchId, entries] of deferredByWatch.entries()) {
      const remaining = entries.filter(
        (item) =>
          item.callingSessionId !== sessionId &&
          item.targetSessionId !== sessionId,
      );
      if (remaining.length === 0) {
        deferredByWatch.delete(watchId);
      } else if (remaining.length !== entries.length) {
        deferredByWatch.set(watchId, remaining);
      }
    }
  };

  const hasDeferredQueue = (watchId: string): boolean =>
    (deferredByWatch.get(watchId)?.length ?? 0) > 0;

  const advanceCursorIfNoDeferred = (
    watchId: string,
    afterIdleId: string | null,
  ): void => {
    if (!hasDeferredQueue(watchId)) {
      store.advanceCursor(watchId, afterIdleId);
    }
  };

  const hasDeferredTurn = (
    watchId: string,
    idleId?: string | null,
    recordId?: string | null,
  ): boolean =>
    (deferredByWatch.get(watchId) ?? []).some(
      (item) =>
        (typeof idleId === "string" &&
          idleId.length > 0 &&
          item.cursor?.afterIdleId === idleId) ||
        (typeof recordId === "string" &&
          recordId.length > 0 &&
          item.cursor?.lastDeliveredRecordId === recordId),
    );

  const totalDeferredCount = (): number => {
    let count = 0;
    for (const entries of deferredByWatch.values()) {
      count += entries.length;
    }
    return count;
  };

  const enqueueDeferred = (item: DeferredDelivery): void => {
    const existing = deferredByWatch.get(item.watchId) ?? [];
    if (existing.length >= MAX_DEFERRED_PER_WATCH) {
      existing.shift();
    }
    existing.push(item);
    deferredByWatch.set(item.watchId, existing);
  };

  const sendUpdateToWatcher = async (item: {
    readonly watch: SessionWatch;
    readonly eventType: WatchEventType;
    readonly targetTitle: string | null | undefined;
    readonly directory: string | null | undefined;
    readonly prompt: string;
    readonly allowDefer: boolean;
    readonly cursor?: DeliveryCursor;
  }): Promise<"delivered" | "deferred" | "cleaned" | "failed"> => {
    const {
      watch,
      eventType,
      targetTitle,
      directory,
      prompt,
      allowDefer,
      cursor,
    } = item;
    if (watch.callingSessionId === watch.targetSessionId) {
      return "failed";
    }
    if (!serviceHost) {
      const errMsg =
        "OpenChamber host callback is unavailable for sessions.send.";
      store.recordDeliveryError(watch.id, errMsg);
      pushActivity({
        kind: "failed",
        targetSessionId: watch.targetSessionId,
        callingSessionId: watch.callingSessionId,
        eventType,
        summary: `Failed ${eventType} (${watch.targetSessionId}): host callback unavailable`,
      });
      return "failed";
    }

    if (allowDefer) {
      try {
        const statusRes = await serviceHost.sessions.status(
          watch.callingSessionId,
        );
        if (statusRes.status === "waiting") {
          enqueueDeferred({
            watchId: watch.id,
            callingSessionId: watch.callingSessionId,
            targetSessionId: watch.targetSessionId,
            eventType,
            targetTitle,
            directory,
            prompt,
            ...(cursor ? { cursor } : {}),
            createdAt: now(),
          });
          pushActivity({
            kind: "deferred",
            targetSessionId: watch.targetSessionId,
            callingSessionId: watch.callingSessionId,
            eventType,
            summary: `Deferred ${eventType} for ${watch.callingSessionId} while waiting on user input`,
          });
          return "deferred";
        }
      } catch (err) {
        if (isNotFoundError(err)) {
          const removed = store.removeWatchesForSession(watch.callingSessionId);
          purgeSessionAuxiliaryState(watch.callingSessionId);
          pushActivity({
            kind: "cleaned",
            targetSessionId: watch.callingSessionId,
            summary: `Cleaned ${removed.length} watch(es): watcher session ${watch.callingSessionId} not found`,
          });
          return "cleaned";
        }
        // Transient status probe errors fall through to direct send attempt
      }

      // Preserve strict FIFO ordering: if earlier updates were deferred for this watch,
      // drain them before sending the newly arrived update.
      const existingQueue = deferredByWatch.get(watch.id);
      if (existingQueue && existingQueue.length > 0) {
        while (existingQueue.length > 0) {
          const queuedItem = existingQueue[0];
          if (!queuedItem) break;
          const activeWatch = store.getWatch(watch.id);
          if (!activeWatch) {
            deferredByWatch.delete(watch.id);
            return "cleaned";
          }
          const drained = await sendUpdateToWatcher({
            watch: activeWatch,
            eventType: queuedItem.eventType,
            targetTitle: queuedItem.targetTitle,
            directory: queuedItem.directory,
            prompt: queuedItem.prompt,
            allowDefer: false,
            ...(queuedItem.cursor ? { cursor: queuedItem.cursor } : {}),
          });
          if (drained === "delivered") {
            existingQueue.shift();
          } else if (drained === "cleaned") {
            deferredByWatch.delete(watch.id);
            return "cleaned";
          } else {
            // Queue head failed transiently; keep FIFO order by placing the new item behind it
            enqueueDeferred({
              watchId: watch.id,
              callingSessionId: watch.callingSessionId,
              targetSessionId: watch.targetSessionId,
              eventType,
              targetTitle,
              directory,
              prompt,
              ...(cursor ? { cursor } : {}),
              createdAt: now(),
            });
            return "failed";
          }
        }
        deferredByWatch.delete(watch.id);
      }
    }

    const latestWatch = store.getWatch(watch.id) ?? watch;
    pushPendingDelivery(latestWatch.callingSessionId);
    try {
      await serviceHost.sessions.send(latestWatch.callingSessionId, prompt);
      store.recordDeliverySuccess(
        latestWatch.id,
        eventType,
        targetTitle,
        directory,
        cursor,
      );
      pushActivity({
        kind: "delivered",
        targetSessionId: watch.targetSessionId,
        callingSessionId: watch.callingSessionId,
        eventType,
        summary: `Pushed ${eventType} (${watch.targetSessionId} → ${watch.callingSessionId})`,
      });
      return "delivered";
    } catch (err) {
      popLatestPendingDelivery(watch.callingSessionId);
      if (isNotFoundError(err)) {
        const removed = store.removeWatchesForSession(watch.callingSessionId);
        purgeSessionAuxiliaryState(watch.callingSessionId);
        pushActivity({
          kind: "cleaned",
          targetSessionId: watch.callingSessionId,
          summary: `Cleaned ${removed.length} watch(es): watcher session ${watch.callingSessionId} not found`,
        });
        return "cleaned";
      }
      const message = formatErrorMessage(err);
      store.recordDeliveryError(watch.id, message);
      pushActivity({
        kind: "failed",
        targetSessionId: watch.targetSessionId,
        callingSessionId: watch.callingSessionId,
        eventType,
        summary: `Failed ${eventType} → ${watch.callingSessionId}: ${message.slice(0, 120)}`,
      });
      return "failed";
    }
  };

  const flushDeferredForSession = async (
    callingSessionId?: string,
  ): Promise<void> => {
    if (!serviceHost || deferredByWatch.size === 0) return;

    for (const [watchId, queue] of Array.from(deferredByWatch.entries())) {
      const head = queue[0];
      if (!head) {
        deferredByWatch.delete(watchId);
        continue;
      }
      if (callingSessionId && head.callingSessionId !== callingSessionId) {
        continue;
      }

      const watch = store.getWatch(watchId);
      if (!watch) {
        deferredByWatch.delete(watchId);
        continue;
      }

      let currentStatus: "idle" | "busy" | "waiting" = "idle";
      try {
        const statusRes = await serviceHost.sessions.status(
          watch.callingSessionId,
        );
        currentStatus = statusRes.status;
      } catch (err) {
        if (isNotFoundError(err)) {
          store.removeWatchesForSession(watch.callingSessionId);
          purgeSessionAuxiliaryState(watch.callingSessionId);
        }
        continue;
      }

      if (currentStatus === "waiting") {
        continue;
      }

      while (queue.length > 0) {
        const nextItem = queue[0];
        if (!nextItem) break;
        const activeWatch = store.getWatch(watchId);
        if (!activeWatch) {
          deferredByWatch.delete(watchId);
          break;
        }
        const outcome = await sendUpdateToWatcher({
          watch: activeWatch,
          eventType: nextItem.eventType,
          targetTitle: nextItem.targetTitle,
          directory: nextItem.directory,
          prompt: nextItem.prompt,
          allowDefer: false,
          ...(nextItem.cursor ? { cursor: nextItem.cursor } : {}),
        });
        if (outcome === "delivered" || outcome === "cleaned") {
          queue.shift();
        } else {
          break;
        }
      }

      if (queue.length === 0) {
        deferredByWatch.delete(watchId);
      }
    }
  };

  const evaluateTurnEvent = async (
    sessionId: string,
    eventType: WatchEventType,
  ): Promise<{
    readonly allow: boolean;
    readonly reason?: string;
    readonly inspection: LatestTurnInspection | null;
  }> => {
    if (opencodeClient) {
      const inspection = await opencodeClient.inspectLatestTurn(sessionId, {
        eventType,
      });
      const { origin } = inspection;
      if (origin === "watch-delivery") {
        popLatestPendingDelivery(sessionId);
        return { allow: false, reason: "watch-delivery turn", inspection };
      }
      if (origin === "compaction") {
        return { allow: false, reason: "compaction turn", inspection };
      }
      if (origin === "empty") {
        return {
          allow: false,
          reason: "empty turn with no user prompt",
          inspection,
        };
      }
      if (origin === "user") {
        pendingDeliveriesBySession.delete(sessionId);
        return { allow: true, inspection };
      }
      // origin === "unavailable": fall back to in-memory pending delivery guard
      if (popLatestPendingDelivery(sessionId)) {
        return {
          allow: false,
          reason: "pending watch-delivery guard",
          inspection,
        };
      }
      return { allow: true, inspection };
    }

    if (popLatestPendingDelivery(sessionId)) {
      return {
        allow: false,
        reason: "pending watch-delivery guard",
        inspection: null,
      };
    }
    return { allow: true, inspection: null };
  };

  const handleSessionEventInternal = async (
    req: GuestSessionEventRequest,
  ): Promise<void> => {
    const { event, content } = req;
    if (!recordSeenEventId(event.id)) {
      return;
    }

    const sessionId = event.session.id;

    if (event.type === "session-archived" || event.type === "session-deleted") {
      const removed = store.removeWatchesForSession(sessionId);
      purgeSessionAuxiliaryState(sessionId);
      if (removed.length > 0) {
        pushActivity({
          kind: "cleaned",
          targetSessionId: sessionId,
          eventType: event.type,
          summary: `Cleaned ${removed.length} watch(es) on ${event.type} (${sessionId})`,
        });
      }
      return;
    }

    if (event.type !== "turn-finished" && event.type !== "turn-failed") {
      return;
    }

    clearTargetActivityTracking(sessionId);

    const targetWatches = store.watchesTargeting(sessionId);
    if (targetWatches.length > 0) {
      const verdict = await evaluateTurnEvent(sessionId, event.type);
      const completedIdleId = verdict.inspection?.completedIdleId ?? null;
      const newestRecordId = verdict.inspection?.newestTurnRecordId ?? null;
      const reportedViaOpenChamber =
        verdict.inspection?.reportedViaOpenChamber === true;

      if (!verdict.allow) {
        if (completedIdleId) {
          for (const watch of targetWatches) {
            advanceCursorIfNoDeferred(watch.id, completedIdleId);
          }
        }
        pushActivity({
          kind: "skipped",
          targetSessionId: sessionId,
          eventType: event.type,
          summary: `Skipped ${event.type} on ${sessionId} (${verdict.reason ?? "loop guard"})`,
        });
      } else {
        const targetTitle = content?.sessionTitle;
        const directory = event.project.directory;
        for (const watch of targetWatches) {
          if (watch.callingSessionId === sessionId) continue;
          if (hasDeferredTurn(watch.id, completedIdleId, newestRecordId)) {
            continue;
          }
          if (completedIdleId) {
            if (
              watch.afterIdleId === completedIdleId &&
              watch.unsettledIdleId !== completedIdleId
            ) {
              continue;
            }
          }
          if (
            newestRecordId &&
            watch.lastDeliveredRecordId === newestRecordId
          ) {
            if (completedIdleId) {
              advanceCursorIfNoDeferred(watch.id, completedIdleId);
            }
            continue;
          }
          if (
            watch.onlyUnreported &&
            event.type === "turn-finished" &&
            reportedViaOpenChamber
          ) {
            if (completedIdleId) {
              advanceCursorIfNoDeferred(watch.id, completedIdleId);
            }
            pushActivity({
              kind: "skipped",
              targetSessionId: sessionId,
              callingSessionId: watch.callingSessionId,
              eventType: event.type,
              summary: `Skipped ${event.type} on ${sessionId} (already reported via openchamber_report)`,
            });
            continue;
          }
          const prompt = formatWatchUpdatePrompt({ watch, event, content });
          await sendUpdateToWatcher({
            watch,
            eventType: event.type,
            targetTitle,
            directory,
            prompt,
            allowDefer: true,
            cursor: {
              afterIdleId: completedIdleId,
              lastDeliveredRecordId: newestRecordId,
            },
          });
        }
      }
    }

    // If this session is also a watcher that had deferred updates while waiting on a user form, flush them now
    await flushDeferredForSession(sessionId);
  };

  const runSerialized = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queueTail.then(task, task);
    queueTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const processSessionEvent = (evt: GuestSessionEventRequest): Promise<void> =>
    runSerialized(() => handleSessionEventInternal(evt));

  const startWatchInternal = async (input: {
    readonly callingSessionId: string;
    readonly targetSessionId: string;
    readonly label?: string;
    readonly onlyUnreported?: boolean;
  }): Promise<{ status: number; body: Record<string, unknown> }> => {
    const callingSessionId = normalizeSessionId(input.callingSessionId);
    const targetSessionId = normalizeSessionId(input.targetSessionId);
    const label = normalizeLabel(input.label);

    if (!callingSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "callingSessionId must be a valid non-empty session ID.",
        },
      };
    }
    if (!targetSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "targetSessionId must be a valid non-empty session ID.",
        },
      };
    }
    if (callingSessionId === targetSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error:
            "Cannot watch self: callingSessionId and targetSessionId must differ.",
        },
      };
    }

    let targetTitle: string | null | undefined;
    let callingTitle: string | null | undefined;
    let directory: string | null | undefined;

    if (opencodeClient) {
      const [targetLookup, callingLookup] = await Promise.all([
        opencodeClient.getSession(targetSessionId),
        opencodeClient.getSession(callingSessionId),
      ]);

      if (targetLookup.status === "not-found") {
        return {
          status: 404,
          body: {
            ok: false,
            error: `Target session "${targetSessionId}" was not found.`,
          },
        };
      }
      if (targetLookup.status === "found") {
        if (targetLookup.session.archived) {
          return {
            status: 409,
            body: {
              ok: false,
              error: `Target session "${targetSessionId}" is archived and cannot be watched.`,
            },
          };
        }
        targetTitle = targetLookup.session.title;
        directory = targetLookup.session.directory;
      }

      if (callingLookup.status === "not-found") {
        return {
          status: 404,
          body: {
            ok: false,
            error: `Calling session "${callingSessionId}" was not found.`,
          },
        };
      }
      if (callingLookup.status === "found") {
        if (callingLookup.session.archived) {
          return {
            status: 409,
            body: {
              ok: false,
              error: `Calling session "${callingSessionId}" is archived and cannot receive updates.`,
            },
          };
        }
        callingTitle = callingLookup.session.title;
      }
    }

    const [hostStatus, treeActivity, latestIdle] = await Promise.all([
      serviceHost
        ? serviceHost.sessions.status(targetSessionId).then(
            (res) => res.status,
            () => null,
          )
        : Promise.resolve(null),
      opencodeClient
        ? opencodeClient.getSessionTreeActivity(targetSessionId)
        : Promise.resolve("unavailable" as const),
      opencodeClient
        ? opencodeClient.findLatestIdleId(targetSessionId)
        : Promise.resolve({ status: "unavailable" as const }),
    ]);

    const targetStatus: SessionActivityStatus =
      hostStatus === "waiting"
        ? "waiting"
        : hostStatus === "busy" ||
            treeActivity === "self-active" ||
            treeActivity === "children-active"
          ? "busy"
          : "idle";

    if (targetStatus === "busy" || targetStatus === "waiting") {
      noteTargetActive(targetSessionId);
    }

    const afterIdleId =
      latestIdle.status === "found" ? latestIdle.idleId : undefined;
    const unsettledIdleId =
      treeActivity === "children-active" &&
      hostStatus !== "busy" &&
      typeof afterIdleId === "string"
        ? afterIdleId
        : undefined;

    const { watch, created } = store.upsertWatch({
      callingSessionId,
      targetSessionId,
      ...(label !== undefined ? { label } : {}),
      ...(input.onlyUnreported !== undefined
        ? { onlyUnreported: input.onlyUnreported }
        : {}),
      ...(targetTitle !== undefined ? { targetTitle } : {}),
      ...(callingTitle !== undefined ? { callingTitle } : {}),
      ...(directory !== undefined ? { directory } : {}),
      ...(afterIdleId !== undefined ? { afterIdleId } : {}),
      ...(unsettledIdleId !== undefined ? { unsettledIdleId } : {}),
    });

    const note =
      targetStatus === "busy"
        ? "Target session is currently busy; its turn completion or failure will be pushed automatically."
        : targetStatus === "waiting"
          ? "Target session is waiting on user input; its turn completion or failure will be pushed once it finishes."
          : "Target session is already idle (no turn is running right now). Read its latest messages if you were waiting on a prior turn; future turns will be pushed automatically.";

    pushActivity({
      kind: "started",
      targetSessionId,
      callingSessionId,
      summary: `${created ? "Started" : "Updated"} watch (${targetSessionId} → ${callingSessionId}, target ${targetStatus}${watch.onlyUnreported ? ", onlyUnreported" : ""})`,
    });

    return {
      status: 200,
      body: { ok: true, watch, created, targetStatus, note },
    };
  };

  const stopWatchInternal = (input: {
    readonly callingSessionId: string;
    readonly targetSessionId: string;
  }): { status: number; body: Record<string, unknown> } => {
    const callingSessionId = normalizeSessionId(input.callingSessionId);
    const targetSessionId = normalizeSessionId(input.targetSessionId);

    if (!callingSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "callingSessionId must be a valid non-empty session ID.",
        },
      };
    }
    if (!targetSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "targetSessionId must be a valid non-empty session ID.",
        },
      };
    }

    const { removed, watch } = store.removeWatch(
      callingSessionId,
      targetSessionId,
    );
    const watchId = watch?.id ?? `${callingSessionId}::${targetSessionId}`;
    deferredByWatch.delete(watchId);

    if (removed) {
      pushActivity({
        kind: "stopped",
        targetSessionId,
        callingSessionId,
        summary: `Stopped watch (${targetSessionId} → ${callingSessionId})`,
      });
    }

    return { status: 200, body: { ok: true, removed, watchId } };
  };

  const reconcileInternal = async (): Promise<number> => {
    if (!opencodeClient) return 0;
    const initialWatches = store.listWatches();
    if (initialWatches.length === 0) return 0;

    const sessionIds = new Set<string>();
    for (const watch of initialWatches) {
      sessionIds.add(watch.targetSessionId);
      sessionIds.add(watch.callingSessionId);
    }

    let removedCount = 0;
    for (const sessionId of sessionIds) {
      const lookup = await opencodeClient.getSession(sessionId);
      if (
        lookup.status === "not-found" ||
        (lookup.status === "found" && lookup.session.archived)
      ) {
        const removed = store.removeWatchesForSession(sessionId);
        purgeSessionAuxiliaryState(sessionId);
        removedCount += removed.length;
      } else if (lookup.status === "found") {
        store.refreshSessionMetadata(sessionId, {
          title: lookup.session.title,
          directory: lookup.session.directory,
        });
      }
    }

    if (removedCount > 0) {
      pushActivity({
        kind: "cleaned",
        targetSessionId: "reconcile",
        summary: `Reconcile cleanup removed ${removedCount} archived/deleted watch(es)`,
      });
    }

    const activeWatches = store.listWatches();
    if (activeWatches.length === 0) return removedCount;

    const watchesByTarget = new Map<string, SessionWatch[]>();
    for (const watch of activeWatches) {
      const group = watchesByTarget.get(watch.targetSessionId) ?? [];
      group.push(watch);
      watchesByTarget.set(watch.targetSessionId, group);
    }

    for (const [targetSessionId, targetWatches] of watchesByTarget.entries()) {
      const treeActivity =
        await opencodeClient.getSessionTreeActivity(targetSessionId);
      let isActive: boolean | null =
        treeActivity === "self-active" || treeActivity === "children-active"
          ? true
          : treeActivity === "inactive"
            ? false
            : null;

      if (isActive === null && serviceHost) {
        try {
          const statusRes = await serviceHost.sessions.status(targetSessionId);
          isActive =
            statusRes.status === "busy" || statusRes.status === "waiting";
        } catch {
          isActive = null;
        }
      }

      if (isActive === null) {
        continue;
      }
      if (isActive) {
        noteTargetActive(targetSessionId);
        continue;
      }

      if (seenActiveTargets.has(targetSessionId) && subagentSettleMs > 0) {
        const currentNow = now();
        const firstInactiveAt = inactiveSinceByTarget.get(targetSessionId);
        if (firstInactiveAt === undefined) {
          inactiveSinceByTarget.set(targetSessionId, currentNow);
          continue;
        }
        if (currentNow - firstInactiveAt < subagentSettleMs) {
          continue;
        }
        clearTargetActivityTracking(targetSessionId);
      }

      // Memoize pending-delivery guard mutations per turn.idleId across multiple watchers of the same target
      const turnDeliveryDecision = new Map<string, boolean>();
      const shouldDeliverReconciledTurn = (
        idleId: string,
        origin: string,
      ): boolean => {
        const cached = turnDeliveryDecision.get(idleId);
        if (cached !== undefined) return cached;
        let allow = false;
        if (origin === "watch-delivery") {
          popLatestPendingDelivery(targetSessionId);
          allow = false;
        } else if (origin === "compaction" || origin === "empty") {
          allow = false;
        } else if (origin === "unavailable") {
          allow = !popLatestPendingDelivery(targetSessionId);
        } else {
          pendingDeliveriesBySession.delete(targetSessionId);
          allow = true;
        }
        turnDeliveryDecision.set(idleId, allow);
        return allow;
      };

      for (const snapshotWatch of targetWatches) {
        const currentWatch = store.getWatch(snapshotWatch.id);
        if (
          !currentWatch ||
          currentWatch.callingSessionId === targetSessionId
        ) {
          continue;
        }

        const turnsResult = await opencodeClient.listCompletedTurnsAfter(
          targetSessionId,
          {
            ...(currentWatch.afterIdleId !== undefined
              ? { afterIdleId: currentWatch.afterIdleId }
              : {}),
            ...(currentWatch.unsettledIdleId !== undefined
              ? { includeIdleId: currentWatch.unsettledIdleId }
              : {}),
            sinceTimestamp: Math.max(
              currentWatch.lastDeliveredAt ?? 0,
              currentWatch.createdAt,
            ),
          },
        );
        if (!turnsResult) {
          continue;
        }
        if (turnsResult.turns.length === 0) {
          if (
            currentWatch.afterIdleId === undefined ||
            turnsResult.baselineMissing
          ) {
            if (
              turnsResult.baselineMissing ||
              turnsResult.latestIdleId !== null
            ) {
              advanceCursorIfNoDeferred(
                currentWatch.id,
                turnsResult.latestIdleId,
              );
            }
          }
          continue;
        }

        for (const turn of turnsResult.turns) {
          const freshWatch = store.getWatch(snapshotWatch.id);
          if (!freshWatch) break;

          if (
            hasDeferredTurn(freshWatch.id, turn.idleId, turn.newestTurnRecordId)
          ) {
            continue;
          }
          if (
            turn.newestTurnRecordId &&
            freshWatch.lastDeliveredRecordId === turn.newestTurnRecordId
          ) {
            advanceCursorIfNoDeferred(freshWatch.id, turn.idleId);
            continue;
          }
          if (turn.outcome === "interrupted") {
            advanceCursorIfNoDeferred(freshWatch.id, turn.idleId);
            continue;
          }
          if (!shouldDeliverReconciledTurn(turn.idleId, turn.origin)) {
            advanceCursorIfNoDeferred(freshWatch.id, turn.idleId);
            continue;
          }

          const eventType: WatchEventType =
            turn.outcome === "failed" ? "turn-failed" : "turn-finished";
          if (
            freshWatch.onlyUnreported &&
            eventType === "turn-finished" &&
            turn.reportedViaOpenChamber
          ) {
            advanceCursorIfNoDeferred(freshWatch.id, turn.idleId);
            pushActivity({
              kind: "skipped",
              targetSessionId,
              callingSessionId: freshWatch.callingSessionId,
              eventType,
              summary: `Skipped ${eventType} on ${targetSessionId} (already reported via openchamber_report)`,
            });
            continue;
          }
          const event: GuestSessionEventRequest["event"] = {
            id: `catchup-${turn.idleId}`,
            type: eventType,
            at: turn.completedAt,
            session: { id: targetSessionId, parentId: null },
            project: { directory: freshWatch.directory ?? null },
            linked: [],
          };
          const content: GuestSessionEventContent =
            eventType === "turn-failed"
              ? {
                  type: "turn-failed",
                  sessionTitle: freshWatch.targetTitle ?? null,
                  error: {
                    type: turn.errorType,
                    message: turn.errorMessage,
                  },
                }
              : {
                  type: "turn-finished",
                  sessionTitle: freshWatch.targetTitle ?? null,
                  reply: turn.reply,
                  replyTruncated: turn.replyTruncated,
                };
          const prompt = formatWatchUpdatePrompt({
            watch: freshWatch,
            event,
            content,
          });
          const outcome = await sendUpdateToWatcher({
            watch: freshWatch,
            eventType,
            targetTitle: freshWatch.targetTitle,
            directory: freshWatch.directory,
            prompt,
            allowDefer: true,
            cursor: {
              afterIdleId: turn.idleId,
              lastDeliveredRecordId: turn.newestTurnRecordId,
            },
          });
          if (outcome === "cleaned" || outcome === "failed") {
            break;
          }
        }
      }
    }

    return removedCount;
  };

  const reconcileWithOpenCode = (): Promise<number> =>
    runSerialized(reconcileInternal);

  const getStatusView = (): GuestStatusView =>
    buildGuestStatusView({
      watches: store.listWatches(),
      recentActivity,
      deferredCount: totalDeferredCount(),
      opencodeConnected: Boolean(opencodeClient),
    });

  const handleStatusPost = (
    event: GuestStatusActionEvent,
  ): { status: number; body: unknown } => {
    if (!event || typeof event.id !== "string") {
      return { status: 400, body: { message: "Missing control id." } };
    }
    const targetHash = parseStopActionHash(event.id);
    if (!targetHash) {
      return {
        status: 404,
        body: { message: `Unknown control id: ${event.id}` },
      };
    }
    const matched = store
      .listWatches()
      .find((w) => watchActionHash(w.id) === targetHash);
    if (matched) {
      store.removeWatchById(matched.id);
      deferredByWatch.delete(matched.id);
      pushActivity({
        kind: "stopped",
        targetSessionId: matched.targetSessionId,
        callingSessionId: matched.callingSessionId,
        summary: `Stopped watch via Work Status (${matched.targetSessionId} → ${matched.callingSessionId})`,
      });
    }
    return { status: 200, body: getStatusView() };
  };

  let server: http.Server | null = null;
  let boundPort: number | null = null;

  const desiredPort =
    options.port !== undefined
      ? options.port
      : env.OPENCHAMBER_SERVICE_PORT
        ? Number(env.OPENCHAMBER_SERVICE_PORT)
        : null;

  if (
    desiredPort !== null &&
    Number.isInteger(desiredPort) &&
    desiredPort >= 0
  ) {
    server = http.createServer((req, res) => {
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      void (async () => {
        try {
          if (method === "GET" && pathname === "/health") {
            sendJson(res, 200, { ok: true });
            return;
          }

          if (pathname === "/status") {
            if (method === "GET") {
              const view = await runSerialized(async () => getStatusView());
              sendJson(res, 200, view);
              return;
            }
            if (method === "POST") {
              const rawBody = await readRequestBody(req);
              const event = rawBody
                ? (JSON.parse(rawBody) as GuestStatusActionEvent)
                : { id: "" };
              const out = await runSerialized(async () =>
                handleStatusPost(event),
              );
              sendJson(res, out.status, out.body);
              return;
            }
            sendJson(res, 405, { ok: false, error: "Method not allowed" });
            return;
          }

          if (method === "POST" && pathname === SESSION_EVENTS_PATH) {
            const rawBody = await readRequestBody(req);
            const parsed = readSessionEventRequest(rawBody);
            if (!parsed) {
              sendJson(res, 400, {
                ok: false,
                error: "Invalid session event payload",
              });
              return;
            }
            // Answer { ok: true } immediately within OpenChamber's 10s delivery budget, then process in order
            sendJson(res, 200, { ok: true });
            void processSessionEvent(parsed);
            return;
          }

          if (method === "GET" && pathname === "/watches") {
            const callingFilter =
              url.searchParams.get("callingSessionId")?.trim() || undefined;
            const targetFilter =
              url.searchParams.get("targetSessionId")?.trim() || undefined;
            const watches = await runSerialized(async () =>
              store.listWatches({
                ...(callingFilter ? { callingSessionId: callingFilter } : {}),
                ...(targetFilter ? { targetSessionId: targetFilter } : {}),
              }),
            );
            sendJson(res, 200, { ok: true, watches });
            return;
          }

          if (method === "POST" && pathname === "/watches/start") {
            const rawBody = await readRequestBody(req);
            const payload = rawBody
              ? (JSON.parse(rawBody) as Record<string, unknown>)
              : {};
            if (
              payload.onlyUnreported !== undefined &&
              typeof payload.onlyUnreported !== "boolean"
            ) {
              sendJson(res, 400, {
                ok: false,
                error: "onlyUnreported must be a boolean when provided.",
              });
              return;
            }
            const out = await runSerialized(() =>
              startWatchInternal({
                callingSessionId:
                  typeof payload.callingSessionId === "string"
                    ? payload.callingSessionId
                    : "",
                targetSessionId:
                  typeof payload.targetSessionId === "string"
                    ? payload.targetSessionId
                    : "",
                ...(typeof payload.label === "string"
                  ? { label: payload.label }
                  : {}),
                ...(typeof payload.onlyUnreported === "boolean"
                  ? { onlyUnreported: payload.onlyUnreported }
                  : {}),
              }),
            );
            sendJson(res, out.status, out.body);
            return;
          }

          if (method === "POST" && pathname === "/watches/stop") {
            const rawBody = await readRequestBody(req);
            const payload = rawBody
              ? (JSON.parse(rawBody) as Record<string, unknown>)
              : {};
            const out = await runSerialized(() =>
              Promise.resolve(
                stopWatchInternal({
                  callingSessionId:
                    typeof payload.callingSessionId === "string"
                      ? payload.callingSessionId
                      : "",
                  targetSessionId:
                    typeof payload.targetSessionId === "string"
                      ? payload.targetSessionId
                      : "",
                }),
              ),
            );
            sendJson(res, out.status, out.body);
            return;
          }

          sendJson(res, 404, {
            ok: false,
            error: `Unknown route ${method} ${pathname}`,
          });
        } catch (err) {
          if (!res.headersSent) {
            sendJson(res, 400, { ok: false, error: formatErrorMessage(err) });
          }
        }
      })();
    });

    boundPort = await new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        server?.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server?.off("error", onError);
        const addr = server?.address() as AddressInfo | null;
        resolve(addr?.port ?? desiredPort);
      };
      server!.once("error", onError);
      server!.once("listening", onListening);
      server!.listen(desiredPort, "127.0.0.1");
    });

    if (options.writeDiscovery !== false && boundPort > 0) {
      writeServiceDiscovery(
        {
          port: boundPort,
          token,
          pid: process.pid,
          startedAt: now(),
        },
        env,
      );
    }
  }

  const deferredTimer = setInterval(() => {
    if (closed || deferredByWatch.size === 0) return;
    void runSerialized(() => flushDeferredForSession());
  }, options.deferredIntervalMs ?? DEFERRED_FLUSH_INTERVAL_MS);
  deferredTimer.unref?.();

  const reconcileTimer = setInterval(() => {
    if (closed || !opencodeClient || store.listWatches().length === 0) return;
    void runSerialized(reconcileInternal);
  }, options.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();

  return {
    port: boundPort,
    token,
    store,
    getStatusView,
    getRecentActivity: () => [...recentActivity],
    startWatch: (input) => runSerialized(() => startWatchInternal(input)),
    stopWatch: (input) => runSerialized(async () => stopWatchInternal(input)),
    processSessionEvent,
    reconcileWithOpenCode,
    flushDeferredDeliveries: () =>
      runSerialized(() => flushDeferredForSession()),
    drain: () => queueTail,
    async close() {
      closed = true;
      clearInterval(deferredTimer);
      clearInterval(reconcileTimer);
      await queueTail;
      if (options.writeDiscovery !== false && boundPort !== null) {
        clearServiceDiscovery(process.pid, env);
      }
      if (server) {
        const s = server;
        s.closeAllConnections?.();
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    },
  };
}
