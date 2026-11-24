import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ServiceDiscoveryRecord } from "./types.ts";

export const DISCOVERY_FILENAME = "openchamber-session-watcher-service.json";
export const DISCOVERY_ENV_KEY = "SESSION_WATCHER_DISCOVERY_FILE";

export function discoveryFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env[DISCOVERY_ENV_KEY]?.trim();
  if (override) return override;
  return path.join(os.tmpdir(), DISCOVERY_FILENAME);
}

export function writeServiceDiscovery(
  record: ServiceDiscoveryRecord,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const target = discoveryFilePath(env);
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true });
  const tempPath = `${target}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tempPath, JSON.stringify(record), {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(tempPath, 0o600);
  } catch {
    // Best effort on filesystems that ignore POSIX mode bits
  }
  renameSync(tempPath, target);
}

export function readServiceDiscovery(
  env: NodeJS.ProcessEnv = process.env,
): ServiceDiscoveryRecord | null {
  const target = discoveryFilePath(env);
  if (!existsSync(target)) return null;
  try {
    const raw = JSON.parse(
      readFileSync(target, "utf8"),
    ) as Partial<ServiceDiscoveryRecord>;
    if (
      typeof raw.port === "number" &&
      Number.isInteger(raw.port) &&
      raw.port > 0 &&
      typeof raw.token === "string" &&
      raw.token.length > 0 &&
      typeof raw.pid === "number" &&
      Number.isInteger(raw.pid) &&
      raw.pid > 0 &&
      typeof raw.startedAt === "number" &&
      Number.isFinite(raw.startedAt)
    ) {
      return raw as ServiceDiscoveryRecord;
    }
  } catch {
    return null;
  }
  return null;
}

export function clearServiceDiscovery(
  pid: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const current = readServiceDiscovery(env);
  if (current && current.pid !== pid) return;
  const target = discoveryFilePath(env);
  try {
    unlinkSync(target);
  } catch {
    // Ignore already-removed discovery file
  }
}
