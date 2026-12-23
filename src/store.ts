import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPENCHAMBER_SERVICE_DATA_DIR } from "@openchamber/sdk";
import type { SessionWatch, WatchEventType } from "./types.ts";

const WATCH_STORE_VERSION = 1;
const WATCHES_FILENAME = "watches.json";
const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const LABEL_MAX_CHARS = 200;

interface PersistedWatchesFile {
  version: number;
  watches: SessionWatch[];
}

export function isValidSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

export function normalizeSessionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return isValidSessionId(trimmed) ? trimmed : null;
}

export function normalizeLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned) return undefined;
  return cleaned.slice(0, LABEL_MAX_CHARS);
}

export function watchIdOf(
  callingSessionId: string,
  targetSessionId: string,
): string {
  return `${callingSessionId}::${targetSessionId}`;
}

export function resolveWatchDataDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const serviceDataDir = env[OPENCHAMBER_SERVICE_DATA_DIR]?.trim();
  if (serviceDataDir) return serviceDataDir;
  return path.join(
    os.homedir(),
    ".config",
    "openchamber",
    "guest-data",
    "session-watcher",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parsePersistedWatch(raw: unknown): SessionWatch | null {
  if (!isRecord(raw)) return null;
  const callingSessionId = normalizeSessionId(raw.callingSessionId);
  const targetSessionId = normalizeSessionId(raw.targetSessionId);
  if (
    !callingSessionId ||
    !targetSessionId ||
    callingSessionId === targetSessionId
  )
    return null;

  const createdAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
      ? raw.createdAt
      : Date.now();
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : createdAt;
  const deliveryCount =
    typeof raw.deliveryCount === "number" &&
    Number.isInteger(raw.deliveryCount) &&
    raw.deliveryCount >= 0
      ? raw.deliveryCount
      : 0;
  const label = normalizeLabel(raw.label);
  const onlyUnreported =
    typeof raw.onlyUnreported === "boolean" ? raw.onlyUnreported : undefined;
  const targetTitle =
    typeof raw.targetTitle === "string"
      ? raw.targetTitle
      : raw.targetTitle === null
        ? null
        : undefined;
  const callingTitle =
    typeof raw.callingTitle === "string"
      ? raw.callingTitle
      : raw.callingTitle === null
        ? null
        : undefined;
  const directory =
    typeof raw.directory === "string"
      ? raw.directory
      : raw.directory === null
        ? null
        : undefined;
  const afterIdleId =
    typeof raw.afterIdleId === "string" && raw.afterIdleId.length > 0
      ? raw.afterIdleId
      : raw.afterIdleId === null
        ? null
        : undefined;
  const unsettledIdleId =
    typeof raw.unsettledIdleId === "string" && raw.unsettledIdleId.length > 0
      ? raw.unsettledIdleId
      : undefined;
  const lastDeliveredRecordId =
    typeof raw.lastDeliveredRecordId === "string" &&
    raw.lastDeliveredRecordId.length > 0
      ? raw.lastDeliveredRecordId
      : undefined;
  const lastDeliveredAt =
    typeof raw.lastDeliveredAt === "number" &&
    Number.isFinite(raw.lastDeliveredAt)
      ? raw.lastDeliveredAt
      : undefined;
  const lastEventType =
    raw.lastEventType === "turn-finished" || raw.lastEventType === "turn-failed"
      ? raw.lastEventType
      : undefined;
  const lastError =
    typeof raw.lastError === "string" && raw.lastError.length > 0
      ? raw.lastError
      : undefined;

  return {
    id: watchIdOf(callingSessionId, targetSessionId),
    callingSessionId,
    targetSessionId,
    ...(label !== undefined ? { label } : {}),
    ...(onlyUnreported !== undefined ? { onlyUnreported } : {}),
    ...(targetTitle !== undefined ? { targetTitle } : {}),
    ...(callingTitle !== undefined ? { callingTitle } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(afterIdleId !== undefined ? { afterIdleId } : {}),
    ...(unsettledIdleId !== undefined ? { unsettledIdleId } : {}),
    ...(lastDeliveredRecordId !== undefined ? { lastDeliveredRecordId } : {}),
    createdAt,
    updatedAt,
    ...(lastDeliveredAt !== undefined ? { lastDeliveredAt } : {}),
    ...(lastEventType !== undefined ? { lastEventType } : {}),
    deliveryCount,
    ...(lastError !== undefined ? { lastError } : {}),
  };
}

export class WatchStore {
  private readonly filePath: string;
  private readonly watches = new Map<string, SessionWatch>();
  private readonly now: () => number;

  constructor(options: {
    readonly dataDir: string;
    readonly now?: () => number;
  }) {
    this.filePath = path.join(options.dataDir, WATCHES_FILENAME);
    this.now = options.now ?? Date.now;
    this.load();
  }

  get storagePath(): string {
    return this.filePath;
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(
        readFileSync(this.filePath, "utf8"),
      ) as Partial<PersistedWatchesFile>;
      if (!parsed || !Array.isArray(parsed.watches)) return;
      for (const entry of parsed.watches) {
        const watch = parsePersistedWatch(entry);
        if (watch) {
          this.watches.set(watch.id, watch);
        }
      }
    } catch {
      // Start clean if persisted file is unreadable or corrupt rather than crashing the service
      this.watches.clear();
    }
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: PersistedWatchesFile = {
      version: WATCH_STORE_VERSION,
      watches: this.listWatches(),
    };
    const tempPath = `${this.filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`;
    writeFileSync(tempPath, JSON.stringify(payload, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      // Best effort on filesystems that ignore POSIX mode bits
    }
    renameSync(tempPath, this.filePath);
  }

  listWatches(filter?: {
    readonly callingSessionId?: string;
    readonly targetSessionId?: string;
  }): SessionWatch[] {
    const items = Array.from(this.watches.values())
      .filter((watch) => {
        if (
          filter?.callingSessionId &&
          watch.callingSessionId !== filter.callingSessionId
        )
          return false;
        if (
          filter?.targetSessionId &&
          watch.targetSessionId !== filter.targetSessionId
        )
          return false;
        return true;
      })
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return items.map((watch) => ({ ...watch }));
  }

  getWatch(id: string): SessionWatch | null {
    const found = this.watches.get(id);
    return found ? { ...found } : null;
  }

  watchesTargeting(targetSessionId: string): SessionWatch[] {
    return this.listWatches({ targetSessionId });
  }

  upsertWatch(input: {
    readonly callingSessionId: string;
    readonly targetSessionId: string;
    readonly label?: string;
    readonly onlyUnreported?: boolean;
    readonly targetTitle?: string | null;
    readonly callingTitle?: string | null;
    readonly directory?: string | null;
    readonly afterIdleId?: string | null;
    readonly unsettledIdleId?: string | null;
  }): { readonly watch: SessionWatch; readonly created: boolean } {
    if (input.callingSessionId === input.targetSessionId) {
      throw new Error(
        "Cannot watch self: callingSessionId and targetSessionId must differ.",
      );
    }

    const id = watchIdOf(input.callingSessionId, input.targetSessionId);
    const existing = this.watches.get(id);
    const timestamp = this.now();

    const next: SessionWatch = existing
      ? {
          ...existing,
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.onlyUnreported !== undefined
            ? { onlyUnreported: input.onlyUnreported }
            : {}),
          ...(input.targetTitle !== undefined
            ? { targetTitle: input.targetTitle }
            : {}),
          ...(input.callingTitle !== undefined
            ? { callingTitle: input.callingTitle }
            : {}),
          ...(input.directory !== undefined
            ? { directory: input.directory }
            : {}),
          ...(existing.afterIdleId === undefined &&
          input.afterIdleId !== undefined
            ? { afterIdleId: input.afterIdleId }
            : {}),
          ...(existing.afterIdleId === undefined &&
          existing.unsettledIdleId === undefined &&
          typeof input.unsettledIdleId === "string" &&
          input.unsettledIdleId.length > 0
            ? { unsettledIdleId: input.unsettledIdleId }
            : {}),
          updatedAt: timestamp,
        }
      : {
          id,
          callingSessionId: input.callingSessionId,
          targetSessionId: input.targetSessionId,
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.onlyUnreported !== undefined
            ? { onlyUnreported: input.onlyUnreported }
            : {}),
          ...(input.targetTitle !== undefined
            ? { targetTitle: input.targetTitle }
            : {}),
          ...(input.callingTitle !== undefined
            ? { callingTitle: input.callingTitle }
            : {}),
          ...(input.directory !== undefined
            ? { directory: input.directory }
            : {}),
          ...(input.afterIdleId !== undefined
            ? { afterIdleId: input.afterIdleId }
            : {}),
          ...(typeof input.unsettledIdleId === "string" &&
          input.unsettledIdleId.length > 0
            ? { unsettledIdleId: input.unsettledIdleId }
            : {}),
          createdAt: timestamp,
          updatedAt: timestamp,
          deliveryCount: 0,
        };

    this.watches.set(id, next);
    this.persist();
    return { watch: { ...next }, created: !existing };
  }

  removeWatch(
    callingSessionId: string,
    targetSessionId: string,
  ): { readonly removed: boolean; readonly watch: SessionWatch | null } {
    const id = watchIdOf(callingSessionId, targetSessionId);
    const existing = this.watches.get(id);
    if (!existing) {
      return { removed: false, watch: null };
    }
    this.watches.delete(id);
    this.persist();
    return { removed: true, watch: { ...existing } };
  }

  removeWatchById(id: string): SessionWatch | null {
    const existing = this.watches.get(id);
    if (!existing) return null;
    this.watches.delete(id);
    this.persist();
    return { ...existing };
  }

  removeWatchesForSession(sessionId: string): SessionWatch[] {
    const removed: SessionWatch[] = [];
    for (const [id, watch] of this.watches.entries()) {
      if (
        watch.targetSessionId === sessionId ||
        watch.callingSessionId === sessionId
      ) {
        removed.push({ ...watch });
        this.watches.delete(id);
      }
    }
    if (removed.length > 0) {
      this.persist();
    }
    return removed;
  }

  recordDeliverySuccess(
    watchId: string,
    eventType: WatchEventType,
    targetTitle?: string | null,
    directory?: string | null,
    cursor?: {
      readonly afterIdleId?: string | null;
      readonly lastDeliveredRecordId?: string | null;
    },
  ): SessionWatch | null {
    const existing = this.watches.get(watchId);
    if (!existing) return null;
    const timestamp = this.now();
    const {
      lastError: _clearedError,
      unsettledIdleId: _clearedUnsettled,
      ...rest
    } = existing;
    const updated: SessionWatch = {
      ...rest,
      ...(targetTitle !== undefined ? { targetTitle } : {}),
      ...(directory !== undefined ? { directory } : {}),
      ...(typeof cursor?.afterIdleId === "string" &&
      cursor.afterIdleId.length > 0
        ? { afterIdleId: cursor.afterIdleId }
        : {}),
      ...(typeof cursor?.lastDeliveredRecordId === "string" &&
      cursor.lastDeliveredRecordId.length > 0
        ? { lastDeliveredRecordId: cursor.lastDeliveredRecordId }
        : {}),
      deliveryCount: existing.deliveryCount + 1,
      lastDeliveredAt: timestamp,
      lastEventType: eventType,
      updatedAt: timestamp,
    };
    this.watches.set(watchId, updated);
    this.persist();
    return { ...updated };
  }

  advanceCursor(
    watchId: string,
    afterIdleId: string | null,
  ): SessionWatch | null {
    const existing = this.watches.get(watchId);
    if (!existing) return null;
    if (afterIdleId !== null && afterIdleId.length === 0) return null;
    if (
      existing.afterIdleId === afterIdleId &&
      existing.unsettledIdleId === undefined
    ) {
      return { ...existing };
    }
    const { unsettledIdleId: _clearedUnsettled, ...rest } = existing;
    const updated: SessionWatch = {
      ...rest,
      afterIdleId,
    };
    this.watches.set(watchId, updated);
    this.persist();
    return { ...updated };
  }

  recordDeliveryError(watchId: string, message: string): SessionWatch | null {
    const existing = this.watches.get(watchId);
    if (!existing) return null;
    const updated: SessionWatch = {
      ...existing,
      lastError: message.slice(0, 400),
      updatedAt: this.now(),
    };
    this.watches.set(watchId, updated);
    this.persist();
    return { ...updated };
  }

  refreshSessionMetadata(
    sessionId: string,
    info: { readonly title: string | null; readonly directory: string | null },
  ): void {
    let changed = false;
    for (const [id, watch] of this.watches.entries()) {
      let next = watch;
      if (watch.targetSessionId === sessionId) {
        const nextDir = info.directory ?? watch.directory;
        if (watch.targetTitle !== info.title || watch.directory !== nextDir) {
          next = {
            ...next,
            targetTitle: info.title,
            ...(nextDir !== undefined ? { directory: nextDir } : {}),
          };
          changed = true;
        }
      }
      if (
        watch.callingSessionId === sessionId &&
        watch.callingTitle !== info.title
      ) {
        next = { ...next, callingTitle: info.title };
        changed = true;
      }
      if (next !== watch) {
        this.watches.set(id, next);
      }
    }
    if (changed) {
      this.persist();
    }
  }
}
