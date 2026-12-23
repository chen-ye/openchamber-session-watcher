import { SESSION_EVENT_REPLY_MAX } from "@openchamber/sdk";
import { isWatchDeliveryPrompt } from "./formatter.ts";
import type {
  OpenCodeSessionInfo,
  OpenCodeSessionLookup,
  TurnOrigin,
  WatchEventType,
} from "./types.ts";

const REQUEST_TIMEOUT_MS = 4_000;
const MESSAGE_PAGE_SIZE = 50;
const MAX_MESSAGE_PAGES = 12;
const MAX_SUBAGENT_DEPTH = 8;
const NON_TURN_RECORD_TYPES = new Set([
  "agent-switched",
  "model-switched",
  "location-switched",
]);
const STANDALONE_SYNTHETIC_SOURCES = new Set([
  "openchamber-lead-handover",
  "openchamber-page-answer",
  "openchamber-pr-watch",
  "openchamber-share-answer",
  "openchamber-wait",
]);
const LINKED_CHILD_KINDS = new Set(["operator-child", "workflow-agent"]);

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type SessionTreeActivity =
  "self-active" | "children-active" | "inactive" | "unavailable";

export interface LatestTurnInspection {
  readonly origin: TurnOrigin;
  readonly completedIdleId: string | null;
  readonly newestTurnRecordId: string | null;
  readonly reportedViaOpenChamber: boolean;
}

export interface CompletedTurnBaseline {
  readonly afterIdleId?: string | null;
  readonly includeIdleId?: string;
  readonly sinceTimestamp: number;
}

export interface CompletedTurnSummary {
  readonly idleId: string;
  readonly outcome: "succeeded" | "failed" | "interrupted";
  readonly completedAt: number;
  readonly newestTurnRecordId: string | null;
  readonly origin: TurnOrigin;
  readonly reportedViaOpenChamber: boolean;
  readonly reply: string;
  readonly replyTruncated: boolean;
  readonly errorType: string;
  readonly errorMessage: string;
}

export interface CompletedTurnsResult {
  readonly turns: ReadonlyArray<CompletedTurnSummary>;
  readonly latestIdleId: string | null;
  readonly baselineMissing: boolean;
}

export interface OpenCodeReadClient {
  getSession: (sessionId: string) => Promise<OpenCodeSessionLookup>;
  getSessionTreeActivity: (sessionId: string) => Promise<SessionTreeActivity>;
  findLatestIdleId: (
    sessionId: string,
  ) => Promise<
    | { readonly status: "found"; readonly idleId: string | null }
    | { readonly status: "unavailable" }
  >;
  inspectLatestTurn: (
    sessionId: string,
    options?: { readonly eventType?: WatchEventType },
  ) => Promise<LatestTurnInspection>;
  classifyLatestTurn: (
    sessionId: string,
    options?: { readonly eventType?: WatchEventType },
  ) => Promise<TurnOrigin>;
  listCompletedTurnsAfter: (
    sessionId: string,
    baseline: CompletedTurnBaseline,
  ) => Promise<CompletedTurnsResult | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unwrapEnvelope(body: unknown): unknown {
  if (!isRecord(body)) return body;
  if ("data" in body && !("cursor" in body)) return body.data;
  return body;
}

function extractSessionInfo(
  sessionId: string,
  raw: Record<string, unknown>,
): OpenCodeSessionInfo {
  const title =
    typeof raw.title === "string" && raw.title.trim().length > 0
      ? raw.title.trim()
      : null;
  const location = isRecord(raw.location) ? raw.location : null;
  const directoryRaw =
    typeof raw.directory === "string" && raw.directory.trim().length > 0
      ? raw.directory.trim()
      : location &&
          typeof location.directory === "string" &&
          location.directory.trim().length > 0
        ? location.directory.trim()
        : null;
  const directParentId =
    typeof raw.parentID === "string" && raw.parentID.trim().length > 0
      ? raw.parentID.trim()
      : null;
  const metadata = isRecord(raw.metadata) ? raw.metadata : null;
  const ocMeta =
    metadata && isRecord(metadata.openchamber) ? metadata.openchamber : null;
  const linkedParentId =
    ocMeta &&
    typeof ocMeta.kind === "string" &&
    LINKED_CHILD_KINDS.has(ocMeta.kind) &&
    typeof ocMeta.parentID === "string" &&
    ocMeta.parentID.trim().length > 0
      ? ocMeta.parentID.trim()
      : null;
  const parentId = directParentId ?? linkedParentId;
  const viaWorkflowLink = directParentId === null && linkedParentId !== null;

  const time = isRecord(raw.time) ? raw.time : null;
  const archivedAt =
    (time &&
      typeof time.archived === "number" &&
      Number.isFinite(time.archived) &&
      time.archived > 0) ||
    (typeof raw.archivedAt === "number" &&
      Number.isFinite(raw.archivedAt) &&
      raw.archivedAt > 0);

  return {
    id: typeof raw.id === "string" && raw.id.length > 0 ? raw.id : sessionId,
    title,
    directory: directoryRaw,
    parentId,
    ...(viaWorkflowLink ? { viaWorkflowLink: true } : {}),
    archived: archivedAt,
  };
}

interface NormalizedRecord {
  readonly id: string | null;
  readonly type: string;
  readonly text: string;
  readonly synthetic: boolean;
  readonly syntheticSource: string | null;
  readonly standaloneSyntheticAnswer: boolean;
  readonly hasOpenChamberReport: boolean;
  readonly createdAt: number | null;
  readonly idleOutcome: "succeeded" | "failed" | "interrupted";
  readonly errorType: string | null;
  readonly errorMessage: string | null;
}

interface TurnSlice {
  readonly closingIdle: NormalizedRecord | null;
  readonly records: ReadonlyArray<NormalizedRecord>;
  readonly closed: boolean;
}

function extractTextParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter(
      (part): part is Record<string, unknown> =>
        isRecord(part) && part.type === "text" && typeof part.text === "string",
    )
    .map((part) => String(part.text))
    .join("\n");
}

function hasCompletedOpenChamberReport(parts: unknown): boolean {
  if (!Array.isArray(parts)) return false;
  return parts.some((part) => {
    if (!isRecord(part) || part.type !== "tool") return false;
    // OpenCode v2 /api/session/:id/message stores tool calls in `content[]` with `name`;
    // OpenCode v1 stores them in `parts[]` with `tool`.
    const toolName =
      typeof part.name === "string"
        ? part.name
        : typeof part.tool === "string"
          ? part.tool
          : null;
    if (toolName !== "openchamber_report") return false;
    const state = isRecord(part.state) ? part.state : null;
    return state?.status === "completed";
  });
}

function sliceHasOpenChamberReport(slice: TurnSlice): boolean {
  return slice.records.some(
    (r) => r.type === "assistant" && r.hasOpenChamberReport,
  );
}

function normalizeMessageRecord(raw: unknown): NormalizedRecord | null {
  if (!isRecord(raw)) return null;
  const info = isRecord(raw.info) ? raw.info : null;

  const rawType =
    typeof raw.type === "string"
      ? raw.type
      : info && typeof info.role === "string"
        ? info.role
        : "";
  if (!rawType) return null;

  const synthetic =
    rawType === "synthetic" ||
    raw.synthetic === true ||
    Boolean(info && info.synthetic === true);

  const metadata = isRecord(raw.metadata)
    ? raw.metadata
    : info && isRecord(info.metadata)
      ? info.metadata
      : null;
  const syntheticSource =
    metadata &&
    typeof metadata.source === "string" &&
    metadata.source.trim().length > 0
      ? metadata.source.trim()
      : null;
  const standaloneSyntheticAnswer = Boolean(
    metadata &&
    (Object.hasOwn(metadata, "openchamberLeadAnswer") ||
      Object.hasOwn(metadata, "openchamberUiBlockAnswer")),
  );

  const id =
    typeof raw.id === "string" && raw.id.length > 0
      ? raw.id
      : info && typeof info.id === "string" && info.id.length > 0
        ? info.id
        : null;

  const time = isRecord(raw.time)
    ? raw.time
    : info && isRecord(info.time)
      ? info.time
      : null;
  const createdAt =
    time && typeof time.created === "number" && Number.isFinite(time.created)
      ? time.created
      : null;

  const idleOutcome: "succeeded" | "failed" | "interrupted" =
    raw.outcome === "failed"
      ? "failed"
      : raw.outcome === "interrupted" || raw.aborted === true
        ? "interrupted"
        : "succeeded";

  const errorObj = isRecord(raw.error)
    ? raw.error
    : info && isRecord(info.error)
      ? info.error
      : null;
  const errorType =
    errorObj && typeof errorObj.type === "string" && errorObj.type.length > 0
      ? errorObj.type
      : errorObj &&
          typeof errorObj.name === "string" &&
          errorObj.name.length > 0
        ? errorObj.name
        : null;
  const errorMessage =
    errorObj && typeof errorObj.message === "string" ? errorObj.message : null;

  const rawParts = Array.isArray(raw.parts)
    ? raw.parts
    : Array.isArray(raw.content)
      ? raw.content
      : null;
  const text =
    typeof raw.text === "string"
      ? raw.text
      : rawParts
        ? extractTextParts(rawParts)
        : "";
  const hasOpenChamberReport =
    rawType === "assistant" && hasCompletedOpenChamberReport(rawParts);

  return {
    id,
    type: rawType,
    text,
    synthetic,
    syntheticSource,
    standaloneSyntheticAnswer,
    hasOpenChamberReport,
    createdAt,
    idleOutcome,
    errorType,
    errorMessage,
  };
}

function splitIntoTurnSlices(
  recordsNewestFirst: ReadonlyArray<unknown>,
): ReadonlyArray<TurnSlice> {
  const slices: TurnSlice[] = [];
  let current: NormalizedRecord[] = [];
  let pendingClosingIdle: NormalizedRecord | null = null;

  for (const raw of recordsNewestFirst) {
    const record = normalizeMessageRecord(raw);
    if (!record || NON_TURN_RECORD_TYPES.has(record.type)) {
      continue;
    }

    if (record.type === "idle") {
      if (current.length > 0 || pendingClosingIdle !== null) {
        slices.push({
          closingIdle: pendingClosingIdle,
          records: current,
          closed: true,
        });
        current = [];
      }
      pendingClosingIdle = record;
      continue;
    }

    current.push(record);
  }

  if (current.length > 0) {
    slices.push({
      closingIdle: pendingClosingIdle,
      records: current,
      closed: false,
    });
  }

  return slices;
}

function isRealUserTrigger(record: NormalizedRecord): boolean {
  if (record.type === "shell" && !record.synthetic) return true;
  return (
    record.type === "user" &&
    !record.synthetic &&
    !isWatchDeliveryPrompt(record.text)
  );
}

function isStandaloneSyntheticTrigger(record: NormalizedRecord): boolean {
  return (
    (record.type === "synthetic" || record.synthetic) &&
    !isWatchDeliveryPrompt(record.text) &&
    (record.standaloneSyntheticAnswer ||
      (record.syntheticSource !== null &&
        STANDALONE_SYNTHETIC_SOURCES.has(record.syntheticSource)))
  );
}

function isWatchTrigger(record: NormalizedRecord): boolean {
  return (
    (record.type === "user" ||
      record.type === "synthetic" ||
      record.synthetic) &&
    isWatchDeliveryPrompt(record.text)
  );
}

function isPostIdleNonExecutingSlice(slice: TurnSlice): boolean {
  return !slice.records.some(
    (r) =>
      r.type === "assistant" ||
      r.type === "compaction" ||
      isRealUserTrigger(r) ||
      isStandaloneSyntheticTrigger(r) ||
      isWatchTrigger(r),
  );
}

function analyzeSliceOrigin(
  slices: ReadonlyArray<TurnSlice>,
  sliceIdx: number,
  options: {
    readonly complete: boolean;
    readonly eventType: WatchEventType;
  },
): TurnOrigin | null {
  const { complete, eventType } = options;
  const target = slices[sliceIdx];
  if (!target) {
    return complete ? "empty" : null;
  }

  const targetClosed = target.closed || complete;

  // Immediate positive trigger in target slice is decisive even before slice boundary closes
  if (
    target.records.some(
      (r) => isRealUserTrigger(r) || isStandaloneSyntheticTrigger(r),
    )
  ) {
    return "user";
  }

  // Wait for the slice to close before making negative or continuation decisions
  if (!targetClosed) {
    return null;
  }

  if (target.records.some(isWatchTrigger)) {
    return "watch-delivery";
  }

  const hasAssistant = target.records.some((r) => r.type === "assistant");
  const hasSynthetic = target.records.some(
    (r) => r.type === "synthetic" || r.synthetic,
  );
  const hasCompaction = target.records.some((r) => r.type === "compaction");

  // Housekeeping / idle compaction slices have no assistant reply (and on turn-finished,
  // non-resuming synthetic context without an assistant reply did not execute a turn).
  if (!hasAssistant && (eventType !== "turn-failed" || !hasSynthetic)) {
    return hasCompaction ? "compaction" : "empty";
  }

  // Slice executed a continuation turn (e.g. subagent, background shell,
  // openchamber-session child result, or multi-page assistant stream). Walk backward
  // across prior idle boundaries to find the root trigger that initiated this chain.
  for (let idx = sliceIdx + 1; idx < slices.length; idx += 1) {
    const slice = slices[idx]!;
    if (
      slice.records.some(
        (r) => isRealUserTrigger(r) || isStandaloneSyntheticTrigger(r),
      )
    ) {
      return "user";
    }
    if (!slice.closed && !complete) {
      return null;
    }
    if (slice.records.some(isWatchTrigger)) {
      return "watch-delivery";
    }
    // Pure housekeeping (compaction/system) or earlier continuation slices keep walking back
  }

  return complete ? "user" : null;
}

function findFirstIdleId(
  recordsNewestFirst: ReadonlyArray<unknown>,
): string | null {
  for (const raw of recordsNewestFirst) {
    const rec = normalizeMessageRecord(raw);
    if (rec && rec.type === "idle" && rec.id) {
      return rec.id;
    }
  }
  return null;
}

function inspectTurnRecords(
  recordsNewestFirst: ReadonlyArray<unknown>,
  options?: {
    readonly complete?: boolean;
    readonly eventType?: WatchEventType;
  },
): LatestTurnInspection | null {
  const complete = options?.complete ?? true;
  const eventType = options?.eventType ?? "turn-finished";
  const slices = splitIntoTurnSlices(recordsNewestFirst);

  let latestIdx = 0;
  if (eventType === "turn-finished") {
    while (latestIdx < slices.length) {
      const candidate = slices[latestIdx]!;
      if (
        candidate.records.some(
          (r) => isRealUserTrigger(r) || isStandaloneSyntheticTrigger(r),
        )
      ) {
        break;
      }
      if (!candidate.closed && !complete) {
        return null;
      }
      if (
        candidate.closingIdle !== null ||
        !isPostIdleNonExecutingSlice(candidate)
      ) {
        break;
      }
      latestIdx += 1;
    }
  }

  const latest = slices[latestIdx];
  if (!latest) {
    return complete
      ? {
          origin: "empty",
          completedIdleId: findFirstIdleId(recordsNewestFirst),
          newestTurnRecordId: null,
          reportedViaOpenChamber: false,
        }
      : null;
  }

  const origin = analyzeSliceOrigin(slices, latestIdx, { complete, eventType });
  if (origin === null) {
    return null;
  }

  return {
    origin,
    completedIdleId: latest.closingIdle?.id ?? null,
    newestTurnRecordId: latest.records[0]?.id ?? null,
    reportedViaOpenChamber: sliceHasOpenChamberReport(latest),
  };
}

export function classifyTurnRecords(
  recordsNewestFirst: ReadonlyArray<unknown>,
  options?: { readonly eventType?: WatchEventType },
): TurnOrigin {
  return (
    inspectTurnRecords(recordsNewestFirst, {
      complete: true,
      ...(options?.eventType ? { eventType: options.eventType } : {}),
    })?.origin ?? "empty"
  );
}

function extractTurnContent(slice: TurnSlice): {
  readonly reply: string;
  readonly replyTruncated: boolean;
  readonly errorType: string;
  readonly errorMessage: string;
} {
  const assistants = slice.records.filter((r) => r.type === "assistant");
  const textAssistant =
    assistants.find((a) => a.text.trim().length > 0) ?? assistants[0] ?? null;
  const rawReply = textAssistant ? textAssistant.text.trim() : "";
  const replyTruncated = rawReply.length > SESSION_EVENT_REPLY_MAX;
  const reply = replyTruncated
    ? rawReply.slice(0, SESSION_EVENT_REPLY_MAX)
    : rawReply;

  const errorSource =
    assistants.find((a) => a.errorMessage !== null || a.errorType !== null) ??
    slice.closingIdle;
  const errorType = errorSource?.errorType ?? "Error";
  const errorMessage = errorSource?.errorMessage ?? "";

  return { reply, replyTruncated, errorType, errorMessage };
}

function extractCompletedTurns(
  recordsNewestFirst: ReadonlyArray<unknown>,
  baseline: CompletedTurnBaseline,
  options: { readonly complete: boolean; readonly forceResolve?: boolean },
): CompletedTurnsResult | null {
  const { complete, forceResolve = false } = options;
  const effectiveComplete = complete || forceResolve;

  // Step 1: Verify we have paged far enough to cover the baseline boundary
  let baselineIdleSeen = false;
  let baselineTimeSeen = false;
  for (const raw of recordsNewestFirst) {
    const rec = normalizeMessageRecord(raw);
    if (!rec || rec.type !== "idle") continue;
    if (
      typeof baseline.afterIdleId === "string" &&
      rec.id === baseline.afterIdleId
    ) {
      baselineIdleSeen = true;
    }
    if (
      baseline.afterIdleId === undefined &&
      rec.createdAt !== null &&
      rec.createdAt <= baseline.sinceTimestamp
    ) {
      baselineTimeSeen = true;
    }
  }

  if (!effectiveComplete) {
    if (typeof baseline.afterIdleId === "string" && !baselineIdleSeen) {
      return null;
    }
    if (baseline.afterIdleId === null) {
      return null;
    }
    if (baseline.afterIdleId === undefined && !baselineTimeSeen) {
      return null;
    }
  }

  const latestIdleId = findFirstIdleId(recordsNewestFirst);
  const baselineMissing =
    typeof baseline.afterIdleId === "string" && !baselineIdleSeen;

  const slices = splitIntoTurnSlices(recordsNewestFirst);
  const candidateIndices: number[] = [];

  for (let idx = 0; idx < slices.length; idx += 1) {
    const slice = slices[idx]!;
    const idle = slice.closingIdle;
    if (!idle || !idle.id) {
      continue;
    }

    if (typeof baseline.afterIdleId === "string" && baselineIdleSeen) {
      if (idle.id === baseline.afterIdleId) {
        if (
          candidateIndices.length === 0 &&
          baseline.includeIdleId !== undefined &&
          idle.id === baseline.includeIdleId
        ) {
          candidateIndices.push(idx);
        }
        break;
      }
      candidateIndices.push(idx);
    } else if (baseline.afterIdleId === null) {
      candidateIndices.push(idx);
    } else {
      // Either afterIdleId is undefined or afterIdleId was removed via /undo revert: bound by sinceTimestamp
      if (
        idle.createdAt !== null &&
        idle.createdAt <= baseline.sinceTimestamp
      ) {
        break;
      }
      candidateIndices.push(idx);
    }
  }

  if (candidateIndices.length === 0) {
    return { turns: [], latestIdleId, baselineMissing };
  }

  const summariesNewestFirst: CompletedTurnSummary[] = [];
  for (const idx of candidateIndices) {
    const slice = slices[idx]!;
    const idle = slice.closingIdle!;
    const eventType: WatchEventType =
      idle.idleOutcome === "failed" ? "turn-failed" : "turn-finished";
    const resolvedOrigin = analyzeSliceOrigin(slices, idx, {
      complete,
      eventType,
    });
    if (resolvedOrigin === null && !forceResolve) {
      return null;
    }
    const origin: TurnOrigin = resolvedOrigin ?? "unavailable";
    const content = extractTurnContent(slice);
    summariesNewestFirst.push({
      idleId: idle.id!,
      outcome: idle.idleOutcome,
      completedAt: idle.createdAt ?? Date.now(),
      newestTurnRecordId: slice.records[0]?.id ?? null,
      origin,
      reportedViaOpenChamber: sliceHasOpenChamberReport(slice),
      ...content,
    });
  }

  return {
    turns: summariesNewestFirst.reverse(),
    latestIdleId,
    baselineMissing,
  };
}

export function createOpenCodeReadClient(options: {
  readonly opencodeUrl: string;
  readonly token: string;
  readonly fetchImpl?: FetchLike;
}): OpenCodeReadClient {
  const baseUrl = options.opencodeUrl.replace(/\/+$/g, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${options.token}`,
  };

  const getSession = async (
    sessionId: string,
  ): Promise<OpenCodeSessionLookup> => {
    try {
      const res = await fetchImpl(
        `${baseUrl}/api/session/${encodeURIComponent(sessionId)}`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (res.status === 404) {
        return { status: "not-found" };
      }
      if (!res.ok) {
        return { status: "unavailable", reason: `HTTP ${res.status}` };
      }
      const parsed = unwrapEnvelope(await res.json().catch(() => null));
      if (!isRecord(parsed)) {
        return { status: "unavailable", reason: "Malformed session payload" };
      }
      return {
        status: "found",
        session: extractSessionInfo(sessionId, parsed),
      };
    } catch (err) {
      return {
        status: "unavailable",
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const fetchMessagePage = async (
    sessionId: string,
    cursor?: string,
  ): Promise<{
    readonly items: ReadonlyArray<unknown>;
    readonly nextCursor?: string;
  } | null> => {
    const query = new URLSearchParams(
      cursor
        ? { limit: String(MESSAGE_PAGE_SIZE), cursor }
        : { limit: String(MESSAGE_PAGE_SIZE), order: "desc" },
    );
    let payload: unknown;
    try {
      const res = await fetchImpl(
        `${baseUrl}/api/session/${encodeURIComponent(sessionId)}/message?${query.toString()}`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (!res.ok) {
        return null;
      }
      payload = await res.json().catch(() => null);
    } catch {
      return null;
    }

    const unwrapped = unwrapEnvelope(payload);
    if (Array.isArray(unwrapped)) {
      return { items: unwrapped };
    }
    if (isRecord(unwrapped) && Array.isArray(unwrapped.data)) {
      const next =
        isRecord(unwrapped.cursor) &&
        typeof unwrapped.cursor.next === "string" &&
        unwrapped.cursor.next.length > 0
          ? unwrapped.cursor.next
          : undefined;
      return {
        items: unwrapped.data,
        ...(next !== undefined ? { nextCursor: next } : {}),
      };
    }
    if (isRecord(payload) && Array.isArray(payload.data)) {
      const next =
        isRecord(payload.cursor) &&
        typeof payload.cursor.next === "string" &&
        payload.cursor.next.length > 0
          ? payload.cursor.next
          : undefined;
      return {
        items: payload.data,
        ...(next !== undefined ? { nextCursor: next } : {}),
      };
    }
    return null;
  };

  const getSessionTreeActivity = async (
    sessionId: string,
  ): Promise<SessionTreeActivity> => {
    let activeMap: Record<string, unknown>;
    try {
      const res = await fetchImpl(`${baseUrl}/api/session/active`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        return "unavailable";
      }
      const unwrapped = unwrapEnvelope(await res.json().catch(() => null));
      if (!isRecord(unwrapped)) {
        return "unavailable";
      }
      activeMap = unwrapped;
    } catch {
      return "unavailable";
    }

    if (Object.hasOwn(activeMap, sessionId) && Boolean(activeMap[sessionId])) {
      return "self-active";
    }

    const lineageCache = new Map<
      string,
      {
        readonly parentId: string | null;
        readonly viaWorkflowLink: boolean;
      } | null
    >();
    let unknown = false;

    for (const activeId of Object.keys(activeMap)) {
      if (activeId === sessionId || !activeMap[activeId]) continue;
      let current: string | null = activeId;
      const visited = new Set<string>();

      for (let depth = 0; current && depth < MAX_SUBAGENT_DEPTH; depth += 1) {
        if (visited.has(current)) {
          unknown = true;
          break;
        }
        visited.add(current);

        if (!lineageCache.has(current)) {
          const lookup = await getSession(current);
          if (lookup.status === "found") {
            lineageCache.set(current, {
              parentId: lookup.session.parentId,
              viaWorkflowLink: lookup.session.viaWorkflowLink === true,
            });
          } else if (lookup.status === "not-found") {
            lineageCache.set(current, {
              parentId: null,
              viaWorkflowLink: false,
            });
          } else {
            lineageCache.set(current, null);
          }
        }

        const lineage = lineageCache.get(current);
        if (!lineage) {
          unknown = true;
          break;
        }
        if (lineage.parentId === sessionId) {
          if (depth === 0 || lineage.viaWorkflowLink) {
            return "children-active";
          }
          break;
        }
        current = lineage.parentId;
      }
    }

    return unknown ? "unavailable" : "inactive";
  };

  const findLatestIdleId = async (
    sessionId: string,
  ): Promise<
    | { readonly status: "found"; readonly idleId: string | null }
    | { readonly status: "unavailable" }
  > => {
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_MESSAGE_PAGES; page += 1) {
      const pageRes = await fetchMessagePage(sessionId, cursor);
      if (!pageRes) {
        return { status: "unavailable" };
      }
      const found = findFirstIdleId(pageRes.items);
      if (found !== null) {
        return { status: "found", idleId: found };
      }
      const hasMore =
        pageRes.items.length > 0 &&
        Boolean(pageRes.nextCursor) &&
        !seenCursors.has(pageRes.nextCursor!);
      if (!hasMore || !pageRes.nextCursor) {
        return { status: "found", idleId: null };
      }
      seenCursors.add(pageRes.nextCursor);
      cursor = pageRes.nextCursor;
    }

    return { status: "unavailable" };
  };

  const inspectLatestTurn = async (
    sessionId: string,
    callOptions?: { readonly eventType?: WatchEventType },
  ): Promise<LatestTurnInspection> => {
    const collected: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_MESSAGE_PAGES; page += 1) {
      const pageRes = await fetchMessagePage(sessionId, cursor);
      if (!pageRes) {
        return {
          origin: "unavailable",
          completedIdleId: findFirstIdleId(collected),
          newestTurnRecordId: null,
          reportedViaOpenChamber: false,
        };
      }

      collected.push(...pageRes.items);

      const hasMore =
        pageRes.items.length > 0 &&
        Boolean(pageRes.nextCursor) &&
        !seenCursors.has(pageRes.nextCursor!);
      const inspection = inspectTurnRecords(collected, {
        complete: !hasMore,
        ...(callOptions?.eventType ? { eventType: callOptions.eventType } : {}),
      });
      if (inspection !== null) {
        return inspection;
      }

      if (!hasMore || !pageRes.nextCursor) {
        break;
      }
      seenCursors.add(pageRes.nextCursor);
      cursor = pageRes.nextCursor;
    }

    const slices = splitIntoTurnSlices(collected);
    const latest = slices[0];
    return {
      origin: "unavailable",
      completedIdleId: latest?.closingIdle?.id ?? findFirstIdleId(collected),
      newestTurnRecordId: latest?.records[0]?.id ?? null,
      reportedViaOpenChamber: latest
        ? sliceHasOpenChamberReport(latest)
        : false,
    };
  };

  const classifyLatestTurn = async (
    sessionId: string,
    callOptions?: { readonly eventType?: WatchEventType },
  ): Promise<TurnOrigin> =>
    (await inspectLatestTurn(sessionId, callOptions)).origin;

  const listCompletedTurnsAfter = async (
    sessionId: string,
    baseline: CompletedTurnBaseline,
  ): Promise<CompletedTurnsResult | null> => {
    const collected: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_MESSAGE_PAGES; page += 1) {
      const pageRes = await fetchMessagePage(sessionId, cursor);
      if (!pageRes) {
        return null;
      }

      collected.push(...pageRes.items);

      const hasMore =
        pageRes.items.length > 0 &&
        Boolean(pageRes.nextCursor) &&
        !seenCursors.has(pageRes.nextCursor!);
      const resolved = extractCompletedTurns(collected, baseline, {
        complete: !hasMore,
      });
      if (resolved !== null) {
        return resolved;
      }

      if (!hasMore || !pageRes.nextCursor) {
        break;
      }
      seenCursors.add(pageRes.nextCursor);
      cursor = pageRes.nextCursor;
    }

    return extractCompletedTurns(collected, baseline, {
      complete: false,
      forceResolve: true,
    });
  };

  return {
    getSession,
    getSessionTreeActivity,
    findLatestIdleId,
    inspectLatestTurn,
    classifyLatestTurn,
    listCompletedTurnsAfter,
  };
}
