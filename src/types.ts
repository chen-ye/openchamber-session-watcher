export type WatchEventType = "turn-finished" | "turn-failed";

export type SessionActivityStatus = "idle" | "busy" | "waiting";

export interface SessionWatch {
  readonly id: string;
  readonly callingSessionId: string;
  readonly targetSessionId: string;
  readonly label?: string;
  readonly onlyUnreported?: boolean;
  readonly targetTitle?: string | null;
  readonly callingTitle?: string | null;
  readonly directory?: string | null;
  readonly afterIdleId?: string | null;
  readonly unsettledIdleId?: string;
  readonly lastDeliveredRecordId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastDeliveredAt?: number;
  readonly lastEventType?: WatchEventType;
  readonly deliveryCount: number;
  readonly lastError?: string;
}

export type WatchActivityKind =
  | "started"
  | "stopped"
  | "delivered"
  | "deferred"
  | "skipped"
  | "cleaned"
  | "failed";

export interface WatchActivityEntry {
  readonly id: string;
  readonly timestamp: number;
  readonly kind: WatchActivityKind;
  readonly targetSessionId: string;
  readonly callingSessionId?: string;
  readonly eventType?: string;
  readonly summary: string;
}

export interface ServiceDiscoveryRecord {
  readonly port: number;
  readonly token: string;
  readonly pid: number;
  readonly startedAt: number;
}

export type TurnOrigin =
  "user" | "watch-delivery" | "compaction" | "empty" | "unavailable";

export interface OpenCodeSessionInfo {
  readonly id: string;
  readonly title: string | null;
  readonly directory: string | null;
  readonly parentId: string | null;
  readonly viaWorkflowLink?: boolean;
  readonly archived: boolean;
}

export type OpenCodeSessionLookup =
  | { readonly status: "found"; readonly session: OpenCodeSessionInfo }
  | { readonly status: "not-found" }
  | { readonly status: "unavailable"; readonly reason: string };

export interface StartWatchInput {
  readonly callingSessionId: string;
  readonly targetSessionId: string;
  readonly label?: string;
  readonly onlyUnreported?: boolean;
}

export interface StopWatchInput {
  readonly callingSessionId: string;
  readonly targetSessionId: string;
}
