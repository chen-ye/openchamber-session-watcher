// service/main.ts
import path3 from "node:path";
import { fileURLToPath } from "node:url";

// src/watcher-service.ts
import crypto2 from "node:crypto";
import http from "node:http";
// node_modules/@openchamber/sdk/dist/scrollbar-style.js
var GUEST_SCROLLING_ATTRIBUTE = "data-oc-scrolling";
var GUEST_SCROLLBAR_CSS = `
:root {
  /* Quiet at rest like the app's own thumbs; hover gives a clear grab target. */
  --oc-scrollbar-thumb: color-mix(in srgb, var(--oc-muted, currentColor) 18%, transparent);
  --oc-scrollbar-thumb-hover: color-mix(in srgb, var(--oc-muted, currentColor) 36%, transparent);
  scrollbar-gutter: stable;
}
* {
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
:hover, [${GUEST_SCROLLING_ATTRIBUTE}] {
  scrollbar-color: var(--oc-scrollbar-thumb) transparent;
}
/* Chromium's standard scrollbar properties otherwise override its pseudo-elements. */
@supports selector(::-webkit-scrollbar) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-width: auto; scrollbar-color: auto; }
  ::-webkit-scrollbar { width: 6px; height: 6px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: transparent;
    border-radius: 999px;
    min-width: 24px;
    min-height: 24px;
  }
  :hover::-webkit-scrollbar-thumb, [${GUEST_SCROLLING_ATTRIBUTE}]::-webkit-scrollbar-thumb { background: var(--oc-scrollbar-thumb); }
  ::-webkit-scrollbar-thumb:hover { background: var(--oc-scrollbar-thumb-hover); }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
}
@media (forced-colors: active) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-color: auto; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-thumb:hover { background: CanvasText; }
}
`;
function installGuestScrollbarActivity(doc) {
  const root = doc.documentElement;
  if (root.hasAttribute("data-oc-scrollbar-activity"))
    return;
  root.setAttribute("data-oc-scrollbar-activity", "");
  const timers = new WeakMap;
  doc.addEventListener("scroll", (event) => {
    const target = event.target === doc ? root : event.target;
    if (!(target instanceof Element))
      return;
    if (!target.hasAttribute("data-oc-scrolling"))
      target.setAttribute("data-oc-scrolling", "");
    const pending = timers.get(target);
    if (pending !== undefined)
      clearTimeout(pending);
    timers.set(target, setTimeout(() => {
      timers.delete(target);
      target.removeAttribute("data-oc-scrolling");
    }, 1000));
  }, { capture: true, passive: true });
}
var GUEST_SCROLLBAR_SCRIPT = `(${installGuestScrollbarActivity.toString()})(document);`;
// node_modules/@openchamber/sdk/dist/manifest.js
var GUEST_PROVIDER_LOGO_BYTES_MAX = 1024 * 1024;
var TRACKER_URL_TOKENS = ["{id}", "{segment}", "{segments+}"];
var TRACKER_URL_TOKEN_SET = new Set(TRACKER_URL_TOKENS);
// node_modules/@openchamber/sdk/dist/session-events.js
var GUEST_SESSION_EVENT_TYPES = [
  "turn-finished",
  "turn-failed",
  "permission-asked",
  "question-asked",
  "turn-started",
  "session-created",
  "session-archived",
  "session-deleted"
];
var SESSION_EVENTS_PATH = "/session-events";
var SESSION_EVENTS_WIRE_VERSION = 1;
var SESSION_EVENTS_IDLE_MS = 10 * 60000;
var SESSION_EVENT_REPLY_MAX = 64000;
var EVENT_TYPES = new Set(GUEST_SESSION_EVENT_TYPES);
var isGuestSessionEventType = (value) => EVENT_TYPES.has(value);
var readSessionEventRequest = (body) => {
  let wire;
  try {
    const parsed = JSON.parse(body);
    if (Object(parsed) !== parsed || parsed === null)
      return null;
    wire = parsed;
  } catch {
    return null;
  }
  const { v, requestId, event, content } = wire;
  if (v !== SESSION_EVENTS_WIRE_VERSION)
    return null;
  if (String(requestId) !== requestId || requestId.length === 0)
    return null;
  if (Object(event) !== event || event === undefined)
    return null;
  const { id, type, at, session, project, linked, permission, question } = event;
  if (String(id) !== id || id.length === 0)
    return null;
  if (String(type) !== type || !isGuestSessionEventType(type))
    return null;
  if (!Number.isFinite(at))
    return null;
  if (Object(session) !== session || session === undefined)
    return null;
  const sessionId = session.id;
  if (String(sessionId) !== sessionId || sessionId.length === 0)
    return null;
  const parentId = session.parentId;
  if (parentId !== null && (String(parentId) !== parentId || parentId.length === 0))
    return null;
  if (Object(project) !== project || project === undefined)
    return null;
  const directory = project.directory;
  if (directory !== null && (String(directory) !== directory || directory.length === 0))
    return null;
  if (!Array.isArray(linked))
    return null;
  const request = {
    v: SESSION_EVENTS_WIRE_VERSION,
    requestId,
    event: { id, type, at: Number(at), session: { id: sessionId, parentId }, project: { directory }, linked }
  };
  if (permission !== undefined) {
    if (Object(permission) !== permission)
      return null;
    const permissionRequestId = permission.requestId;
    if (String(permissionRequestId) !== permissionRequestId || permissionRequestId.length === 0)
      return null;
    request.event.permission = { requestId: permissionRequestId };
  }
  if (question !== undefined) {
    if (Object(question) !== question)
      return null;
    const { kind, id: questionId } = question;
    if (kind !== "form" && kind !== "page")
      return null;
    if (String(questionId) !== questionId || questionId.length === 0)
      return null;
    request.event.question = { kind, id: questionId };
  }
  if (content !== undefined) {
    if (Object(content) !== content || content.type !== type)
      return null;
    request.content = content;
  }
  return request;
};
// node_modules/@openchamber/sdk/dist/service-host.js
var SERVICE_HOST_PATH = "/service/call";
var OPENCHAMBER_HOST_CALLBACK_URL_ENV = "OPENCHAMBER_HOST_CALLBACK_URL";
var SERVICE_PROMPT_MAX = 64000;
var SERVICE_HOST_TIMEOUT_MS = 30000;
var SERVICE_SCHEDULE_IDLE_MS = 10 * 60000;
var MENTIONS_IDLE_MS = 10 * 60000;
class ServiceHostError extends Error {
  code;
  status;
  constructor(message, code, status) {
    super(message);
    this.name = "ServiceHostError";
    this.code = code;
    this.status = status;
  }
}
var createServiceHost = ({ env }) => {
  const call = async (method, input) => {
    const base = env[OPENCHAMBER_HOST_CALLBACK_URL_ENV];
    const token = env.OPENCHAMBER_SERVICE_TOKEN;
    if (!base || !token)
      throw new ServiceHostError("This service was not started by OpenChamber.", "HOST_UNAVAILABLE", 0);
    let response;
    try {
      response = await fetch(`${base.replace(/\/+$/, "")}${SERVICE_HOST_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ method, input }),
        signal: AbortSignal.timeout(SERVICE_HOST_TIMEOUT_MS)
      });
    } catch {
      throw new ServiceHostError("OpenChamber did not answer.", "HOST_UNAVAILABLE", 0);
    }
    const body = await response.json().catch(() => null);
    if (response.ok && body?.result !== undefined)
      return body.result;
    throw new ServiceHostError(body?.error?.message ?? `OpenChamber answered HTTP ${response.status}.`, body?.error?.code ?? "HOST_UNAVAILABLE", response.status);
  };
  return {
    sessions: {
      start: (input) => call("sessions.start", input),
      send: (sessionId, prompt) => call("sessions.send", { sessionId, prompt }),
      retry: (sessionId) => call("sessions.retry", { sessionId }),
      status: (sessionId) => call("sessions.status", { sessionId }),
      lastReply: (sessionId) => call("sessions.lastReply", { sessionId }),
      stop: (sessionId) => call("sessions.stop", { sessionId }),
      answerPermission: (sessionId, requestId, answer) => call("sessions.answerPermission", { sessionId, requestId, ...answer }),
      answerForm: (sessionId, formId, values, message) => call("sessions.answerForm", { sessionId, formId, values, ...message === undefined ? {} : { message } })
    },
    setInstructions: (directory, text) => call("instructions.set", { directory, text }),
    emit: (topic, data) => call("panels.emit", { topic, data }),
    readSettings: () => call("settings.read", {}).then(({ settings }) => settings),
    needsConfiguration: (message) => call("status.set", { needsConfiguration: message }),
    setMark: (target, mark) => call("marks.set", { target, mark })
  };
};
// node_modules/@openchamber/sdk/dist/file-editor.js
var patternExpressions = new Map;
// node_modules/@openchamber/sdk/dist/contract.js
var GUEST_FILE_STAT_KINDS = ["file", "directory", "other", "missing"];
var GUEST_GENERATE_LATE_KEEP_MS = 60 * 60000;
var HOST_REQUEST_ERROR_CODES = [
  "HOST_UNAVAILABLE",
  "HOST_TIMEOUT",
  "HOST_REJECTED",
  "DISCONNECTED",
  "DISABLED",
  "BAD_PATH",
  "NO_INTEGRATION",
  "NO_SERVICE",
  "SERVICE_FAILED",
  "REQUEST_FAILED",
  "RESPONSE_TOO_LARGE",
  "NO_SESSION",
  "SESSION_BUSY",
  "NOT_GRANTED",
  "NO_DIRECTORY",
  "NOT_FOUND",
  "FILE_TOO_LARGE",
  "DENIED",
  "NO_MODEL",
  "MODEL_FAILED",
  "UNSUPPORTED"
];
var SERVICE_STATUS_VALUES = ["stopped", "starting", "ready", "failed"];
var hostRequestErrorCodeSet = new Set(HOST_REQUEST_ERROR_CODES);
var serviceStatusSet = new Set(SERVICE_STATUS_VALUES);
var fileStatKindSet = new Set(GUEST_FILE_STAT_KINDS);
var HOST_PUSH_TYPES = new Set([
  "workspace",
  "shells",
  "ready",
  "directory",
  "session",
  "connection",
  "settings",
  "session-lifecycle",
  "item",
  "resolve",
  "action",
  "service-event",
  "status-control-event",
  "popover-closed",
  "file-open",
  "file-snapshot",
  "file-saved",
  "generate-late",
  "microphone-audio",
  "microphone-ended"
]);
// node_modules/@openchamber/sdk/dist/service-providers.js
var BROWSER_CONTROL_ACTIONS = [
  "browser.open",
  "browser.snapshot",
  "browser.click",
  "browser.type",
  "browser.select",
  "browser.scroll",
  "browser.back",
  "browser.forward",
  "browser.inspect",
  "browser.capture",
  "browser.resize",
  "browser.close"
];
var BROWSER_PROVIDER_IDLE_MS = 10 * 60000;
var CONTROL_ACTIONS = new Set(BROWSER_CONTROL_ACTIONS);
var SOURCE_CONTROL_PROVIDER_IDLE_MS = 10 * 60000;
var OPENCHAMBER_SERVICE_DATA_DIR = "OPENCHAMBER_SERVICE_DATA_DIR";
var NOTIFICATIONS_PROVIDER_IDLE_MS = 10 * 60000;
var TRACKER_PROVIDER_IDLE_MS = 10 * 60000;
var QUOTA_PROVIDER_IDLE_MS = 10 * 60000;
// node_modules/@openchamber/sdk/dist/service-surface.js
var SURFACE_CONTROLLERS = ["none", "agent", "user"];
var CONTROLLERS = new Set(SURFACE_CONTROLLERS);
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
function writeServiceDiscovery(record, env = process.env) {
  const target = discoveryFilePath(env);
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true });
  const tempPath = `${target}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tempPath, JSON.stringify(record), {
    encoding: "utf8",
    mode: 384
  });
  try {
    chmodSync(tempPath, 384);
  } catch {}
  renameSync(tempPath, target);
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
function clearServiceDiscovery(pid, env = process.env) {
  const current = readServiceDiscovery(env);
  if (current && current.pid !== pid)
    return;
  const target = discoveryFilePath(env);
  try {
    unlinkSync(target);
  } catch {}
}

// src/formatter.ts
var WATCH_DELIVERY_OPEN_TAG_PREFIX = "<session-watch ";
var WATCH_DELIVERY_CLOSE_TAG = "</session-watch>";
var TRUNCATION_NOTICE = `
...[truncated to fit service prompt limit]`;
function escapeXmlAttr(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function sanitizeEmbeddedBody(text) {
  return text.replaceAll("</session-watch>", "<\\/session-watch>");
}
function isWatchDeliveryPrompt(text) {
  if (typeof text !== "string")
    return false;
  const trimmed = text.trimStart();
  return trimmed.startsWith(WATCH_DELIVERY_OPEN_TAG_PREFIX) || trimmed.startsWith("<session-watch>");
}
function formatWatchUpdatePrompt(input) {
  const { watch, event, content } = input;
  const isoAt = new Date(event.at).toISOString();
  const state = event.type === "turn-failed" ? "failed" : "completed";
  const title = content?.sessionTitle ?? watch.targetTitle ?? "";
  const openTag = `<session-watch sessionID="${escapeXmlAttr(watch.targetSessionId)}" ` + `title="${escapeXmlAttr(title)}" ` + `state="${state}">`;
  const metaLines = [
    `watch_id: ${watch.id}`,
    `event: ${event.type}`,
    `at: ${isoAt}`
  ];
  if (watch.label) {
    metaLines.push(`label: ${watch.label}`);
  }
  const projectDirectory = event.project.directory ?? watch.directory ?? null;
  if (projectDirectory) {
    metaLines.push(`directory: ${projectDirectory}`);
  }
  let bodyHeader = "";
  let bodyContent = "";
  if (event.type === "turn-finished") {
    if (content?.type === "turn-finished") {
      const truncatedNote = content.replyTruncated ? " (truncated by OpenChamber)" : "";
      bodyHeader = `Reply${truncatedNote}:`;
      bodyContent = content.reply.trim().length > 0 ? sanitizeEmbeddedBody(content.reply) : "(no text reply)";
    } else {
      bodyHeader = "Reply:";
      bodyContent = "(transcript unavailable)";
    }
  } else if (event.type === "turn-failed") {
    if (content?.type === "turn-failed") {
      bodyHeader = `Error (${content.error.type}):`;
      bodyContent = content.error.message.trim().length > 0 ? sanitizeEmbeddedBody(content.error.message) : "(no error message)";
    } else {
      bodyHeader = "Error:";
      bodyContent = "(turn failed without error details)";
    }
  } else {
    bodyHeader = "Details:";
    bodyContent = `(event: ${event.type})`;
  }
  const headerPrefix = `${openTag}
${metaLines.join(`
`)}

${bodyHeader}
`;
  const suffix = `
${WATCH_DELIVERY_CLOSE_TAG}`;
  const maxBodyLength = Math.max(0, SERVICE_PROMPT_MAX - headerPrefix.length - suffix.length);
  let boundedBody = bodyContent;
  if (boundedBody.length > maxBodyLength) {
    const sliceLimit = Math.max(0, maxBodyLength - TRUNCATION_NOTICE.length);
    boundedBody = `${boundedBody.slice(0, sliceLimit)}${TRUNCATION_NOTICE.slice(0, maxBodyLength - sliceLimit)}`;
  }
  return `${headerPrefix}${boundedBody}${suffix}`;
}

// src/opencode-client.ts
var REQUEST_TIMEOUT_MS = 4000;
var MESSAGE_PAGE_SIZE = 50;
var MAX_MESSAGE_PAGES = 12;
var MAX_SUBAGENT_DEPTH = 8;
var NON_TURN_RECORD_TYPES = new Set([
  "agent-switched",
  "model-switched",
  "location-switched"
]);
var STANDALONE_SYNTHETIC_SOURCES = new Set([
  "openchamber-lead-handover",
  "openchamber-page-answer",
  "openchamber-pr-watch",
  "openchamber-share-answer",
  "openchamber-wait"
]);
var LINKED_CHILD_KINDS = new Set(["operator-child", "workflow-agent"]);
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function unwrapEnvelope(body) {
  if (!isRecord(body))
    return body;
  if ("data" in body && !("cursor" in body))
    return body.data;
  return body;
}
function extractSessionInfo(sessionId, raw) {
  const title = typeof raw.title === "string" && raw.title.trim().length > 0 ? raw.title.trim() : null;
  const location = isRecord(raw.location) ? raw.location : null;
  const directoryRaw = typeof raw.directory === "string" && raw.directory.trim().length > 0 ? raw.directory.trim() : location && typeof location.directory === "string" && location.directory.trim().length > 0 ? location.directory.trim() : null;
  const directParentId = typeof raw.parentID === "string" && raw.parentID.trim().length > 0 ? raw.parentID.trim() : null;
  const metadata = isRecord(raw.metadata) ? raw.metadata : null;
  const ocMeta = metadata && isRecord(metadata.openchamber) ? metadata.openchamber : null;
  const linkedParentId = ocMeta && typeof ocMeta.kind === "string" && LINKED_CHILD_KINDS.has(ocMeta.kind) && typeof ocMeta.parentID === "string" && ocMeta.parentID.trim().length > 0 ? ocMeta.parentID.trim() : null;
  const parentId = directParentId ?? linkedParentId;
  const viaWorkflowLink = directParentId === null && linkedParentId !== null;
  const time = isRecord(raw.time) ? raw.time : null;
  const archivedAt = time && typeof time.archived === "number" && Number.isFinite(time.archived) && time.archived > 0 || typeof raw.archivedAt === "number" && Number.isFinite(raw.archivedAt) && raw.archivedAt > 0;
  return {
    id: typeof raw.id === "string" && raw.id.length > 0 ? raw.id : sessionId,
    title,
    directory: directoryRaw,
    parentId,
    ...viaWorkflowLink ? { viaWorkflowLink: true } : {},
    archived: archivedAt
  };
}
function extractTextParts(parts) {
  if (!Array.isArray(parts))
    return "";
  return parts.filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string").map((part) => String(part.text)).join(`
`);
}
function hasCompletedOpenChamberReport(parts) {
  if (!Array.isArray(parts))
    return false;
  return parts.some((part) => {
    if (!isRecord(part) || part.type !== "tool")
      return false;
    const toolName = typeof part.name === "string" ? part.name : typeof part.tool === "string" ? part.tool : null;
    if (toolName !== "openchamber_report")
      return false;
    const state = isRecord(part.state) ? part.state : null;
    return state?.status === "completed";
  });
}
function sliceHasOpenChamberReport(slice) {
  return slice.records.some((r) => r.type === "assistant" && r.hasOpenChamberReport);
}
function normalizeMessageRecord(raw) {
  if (!isRecord(raw))
    return null;
  const info = isRecord(raw.info) ? raw.info : null;
  const rawType = typeof raw.type === "string" ? raw.type : info && typeof info.role === "string" ? info.role : "";
  if (!rawType)
    return null;
  const synthetic = rawType === "synthetic" || raw.synthetic === true || Boolean(info && info.synthetic === true);
  const metadata = isRecord(raw.metadata) ? raw.metadata : info && isRecord(info.metadata) ? info.metadata : null;
  const syntheticSource = metadata && typeof metadata.source === "string" && metadata.source.trim().length > 0 ? metadata.source.trim() : null;
  const standaloneSyntheticAnswer = Boolean(metadata && (Object.hasOwn(metadata, "openchamberLeadAnswer") || Object.hasOwn(metadata, "openchamberUiBlockAnswer")));
  const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : info && typeof info.id === "string" && info.id.length > 0 ? info.id : null;
  const time = isRecord(raw.time) ? raw.time : info && isRecord(info.time) ? info.time : null;
  const createdAt = time && typeof time.created === "number" && Number.isFinite(time.created) ? time.created : null;
  const idleOutcome = raw.outcome === "failed" ? "failed" : raw.outcome === "interrupted" || raw.aborted === true ? "interrupted" : "succeeded";
  const errorObj = isRecord(raw.error) ? raw.error : info && isRecord(info.error) ? info.error : null;
  const errorType = errorObj && typeof errorObj.type === "string" && errorObj.type.length > 0 ? errorObj.type : errorObj && typeof errorObj.name === "string" && errorObj.name.length > 0 ? errorObj.name : null;
  const errorMessage = errorObj && typeof errorObj.message === "string" ? errorObj.message : null;
  const rawParts = Array.isArray(raw.parts) ? raw.parts : Array.isArray(raw.content) ? raw.content : null;
  const text = typeof raw.text === "string" ? raw.text : rawParts ? extractTextParts(rawParts) : "";
  const hasOpenChamberReport = rawType === "assistant" && hasCompletedOpenChamberReport(rawParts);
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
    errorMessage
  };
}
function splitIntoTurnSlices(recordsNewestFirst) {
  const slices = [];
  let current = [];
  let pendingClosingIdle = null;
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
          closed: true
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
      closed: false
    });
  }
  return slices;
}
function isRealUserTrigger(record) {
  if (record.type === "shell" && !record.synthetic)
    return true;
  return record.type === "user" && !record.synthetic && !isWatchDeliveryPrompt(record.text);
}
function isStandaloneSyntheticTrigger(record) {
  return (record.type === "synthetic" || record.synthetic) && !isWatchDeliveryPrompt(record.text) && (record.standaloneSyntheticAnswer || record.syntheticSource !== null && STANDALONE_SYNTHETIC_SOURCES.has(record.syntheticSource));
}
function isWatchTrigger(record) {
  return (record.type === "user" || record.type === "synthetic" || record.synthetic) && isWatchDeliveryPrompt(record.text);
}
function isPostIdleNonExecutingSlice(slice) {
  return !slice.records.some((r) => r.type === "assistant" || r.type === "compaction" || isRealUserTrigger(r) || isStandaloneSyntheticTrigger(r) || isWatchTrigger(r));
}
function analyzeSliceOrigin(slices, sliceIdx, options) {
  const { complete, eventType } = options;
  const target = slices[sliceIdx];
  if (!target) {
    return complete ? "empty" : null;
  }
  const targetClosed = target.closed || complete;
  if (target.records.some((r) => isRealUserTrigger(r) || isStandaloneSyntheticTrigger(r))) {
    return "user";
  }
  if (!targetClosed) {
    return null;
  }
  if (target.records.some(isWatchTrigger)) {
    return "watch-delivery";
  }
  const hasAssistant = target.records.some((r) => r.type === "assistant");
  const hasSynthetic = target.records.some((r) => r.type === "synthetic" || r.synthetic);
  const hasCompaction = target.records.some((r) => r.type === "compaction");
  if (!hasAssistant && (eventType !== "turn-failed" || !hasSynthetic)) {
    return hasCompaction ? "compaction" : "empty";
  }
  for (let idx = sliceIdx + 1;idx < slices.length; idx += 1) {
    const slice = slices[idx];
    if (slice.records.some((r) => isRealUserTrigger(r) || isStandaloneSyntheticTrigger(r))) {
      return "user";
    }
    if (!slice.closed && !complete) {
      return null;
    }
    if (slice.records.some(isWatchTrigger)) {
      return "watch-delivery";
    }
  }
  return complete ? "user" : null;
}
function findFirstIdleId(recordsNewestFirst) {
  for (const raw of recordsNewestFirst) {
    const rec = normalizeMessageRecord(raw);
    if (rec && rec.type === "idle" && rec.id) {
      return rec.id;
    }
  }
  return null;
}
function inspectTurnRecords(recordsNewestFirst, options) {
  const complete = options?.complete ?? true;
  const eventType = options?.eventType ?? "turn-finished";
  const slices = splitIntoTurnSlices(recordsNewestFirst);
  let latestIdx = 0;
  if (eventType === "turn-finished") {
    while (latestIdx < slices.length) {
      const candidate = slices[latestIdx];
      if (candidate.records.some((r) => isRealUserTrigger(r) || isStandaloneSyntheticTrigger(r))) {
        break;
      }
      if (!candidate.closed && !complete) {
        return null;
      }
      if (candidate.closingIdle !== null || !isPostIdleNonExecutingSlice(candidate)) {
        break;
      }
      latestIdx += 1;
    }
  }
  const latest = slices[latestIdx];
  if (!latest) {
    return complete ? {
      origin: "empty",
      completedIdleId: findFirstIdleId(recordsNewestFirst),
      newestTurnRecordId: null,
      reportedViaOpenChamber: false
    } : null;
  }
  const origin = analyzeSliceOrigin(slices, latestIdx, { complete, eventType });
  if (origin === null) {
    return null;
  }
  return {
    origin,
    completedIdleId: latest.closingIdle?.id ?? null,
    newestTurnRecordId: latest.records[0]?.id ?? null,
    reportedViaOpenChamber: sliceHasOpenChamberReport(latest)
  };
}
function extractTurnContent(slice) {
  const assistants = slice.records.filter((r) => r.type === "assistant");
  const textAssistant = assistants.find((a) => a.text.trim().length > 0) ?? assistants[0] ?? null;
  const rawReply = textAssistant ? textAssistant.text.trim() : "";
  const replyTruncated = rawReply.length > SESSION_EVENT_REPLY_MAX;
  const reply = replyTruncated ? rawReply.slice(0, SESSION_EVENT_REPLY_MAX) : rawReply;
  const errorSource = assistants.find((a) => a.errorMessage !== null || a.errorType !== null) ?? slice.closingIdle;
  const errorType = errorSource?.errorType ?? "Error";
  const errorMessage = errorSource?.errorMessage ?? "";
  return { reply, replyTruncated, errorType, errorMessage };
}
function extractCompletedTurns(recordsNewestFirst, baseline, options) {
  const { complete, forceResolve = false } = options;
  const effectiveComplete = complete || forceResolve;
  let baselineIdleSeen = false;
  let baselineTimeSeen = false;
  for (const raw of recordsNewestFirst) {
    const rec = normalizeMessageRecord(raw);
    if (!rec || rec.type !== "idle")
      continue;
    if (typeof baseline.afterIdleId === "string" && rec.id === baseline.afterIdleId) {
      baselineIdleSeen = true;
    }
    if (baseline.afterIdleId === undefined && rec.createdAt !== null && rec.createdAt <= baseline.sinceTimestamp) {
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
  const baselineMissing = typeof baseline.afterIdleId === "string" && !baselineIdleSeen;
  const slices = splitIntoTurnSlices(recordsNewestFirst);
  const candidateIndices = [];
  for (let idx = 0;idx < slices.length; idx += 1) {
    const slice = slices[idx];
    const idle = slice.closingIdle;
    if (!idle || !idle.id) {
      continue;
    }
    if (typeof baseline.afterIdleId === "string" && baselineIdleSeen) {
      if (idle.id === baseline.afterIdleId) {
        if (candidateIndices.length === 0 && baseline.includeIdleId !== undefined && idle.id === baseline.includeIdleId) {
          candidateIndices.push(idx);
        }
        break;
      }
      candidateIndices.push(idx);
    } else if (baseline.afterIdleId === null) {
      candidateIndices.push(idx);
    } else {
      if (idle.createdAt !== null && idle.createdAt <= baseline.sinceTimestamp) {
        break;
      }
      candidateIndices.push(idx);
    }
  }
  if (candidateIndices.length === 0) {
    return { turns: [], latestIdleId, baselineMissing };
  }
  const summariesNewestFirst = [];
  for (const idx of candidateIndices) {
    const slice = slices[idx];
    const idle = slice.closingIdle;
    const eventType = idle.idleOutcome === "failed" ? "turn-failed" : "turn-finished";
    const resolvedOrigin = analyzeSliceOrigin(slices, idx, {
      complete,
      eventType
    });
    if (resolvedOrigin === null && !forceResolve) {
      return null;
    }
    const origin = resolvedOrigin ?? "unavailable";
    const content = extractTurnContent(slice);
    summariesNewestFirst.push({
      idleId: idle.id,
      outcome: idle.idleOutcome,
      completedAt: idle.createdAt ?? Date.now(),
      newestTurnRecordId: slice.records[0]?.id ?? null,
      origin,
      reportedViaOpenChamber: sliceHasOpenChamberReport(slice),
      ...content
    });
  }
  return {
    turns: summariesNewestFirst.reverse(),
    latestIdleId,
    baselineMissing
  };
}
function createOpenCodeReadClient(options) {
  const baseUrl = options.opencodeUrl.replace(/\/+$/g, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${options.token}`
  };
  const getSession = async (sessionId) => {
    try {
      const res = await fetchImpl(`${baseUrl}/api/session/${encodeURIComponent(sessionId)}`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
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
        session: extractSessionInfo(sessionId, parsed)
      };
    } catch (err) {
      return {
        status: "unavailable",
        reason: err instanceof Error ? err.message : String(err)
      };
    }
  };
  const fetchMessagePage = async (sessionId, cursor) => {
    const query = new URLSearchParams(cursor ? { limit: String(MESSAGE_PAGE_SIZE), cursor } : { limit: String(MESSAGE_PAGE_SIZE), order: "desc" });
    let payload;
    try {
      const res = await fetchImpl(`${baseUrl}/api/session/${encodeURIComponent(sessionId)}/message?${query.toString()}`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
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
      const next = isRecord(unwrapped.cursor) && typeof unwrapped.cursor.next === "string" && unwrapped.cursor.next.length > 0 ? unwrapped.cursor.next : undefined;
      return {
        items: unwrapped.data,
        ...next !== undefined ? { nextCursor: next } : {}
      };
    }
    if (isRecord(payload) && Array.isArray(payload.data)) {
      const next = isRecord(payload.cursor) && typeof payload.cursor.next === "string" && payload.cursor.next.length > 0 ? payload.cursor.next : undefined;
      return {
        items: payload.data,
        ...next !== undefined ? { nextCursor: next } : {}
      };
    }
    return null;
  };
  const getSessionTreeActivity = async (sessionId) => {
    let activeMap;
    try {
      const res = await fetchImpl(`${baseUrl}/api/session/active`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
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
    const lineageCache = new Map;
    let unknown = false;
    for (const activeId of Object.keys(activeMap)) {
      if (activeId === sessionId || !activeMap[activeId])
        continue;
      let current = activeId;
      const visited = new Set;
      for (let depth = 0;current && depth < MAX_SUBAGENT_DEPTH; depth += 1) {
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
              viaWorkflowLink: lookup.session.viaWorkflowLink === true
            });
          } else if (lookup.status === "not-found") {
            lineageCache.set(current, {
              parentId: null,
              viaWorkflowLink: false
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
  const findLatestIdleId = async (sessionId) => {
    const seenCursors = new Set;
    let cursor;
    for (let page = 0;page < MAX_MESSAGE_PAGES; page += 1) {
      const pageRes = await fetchMessagePage(sessionId, cursor);
      if (!pageRes) {
        return { status: "unavailable" };
      }
      const found = findFirstIdleId(pageRes.items);
      if (found !== null) {
        return { status: "found", idleId: found };
      }
      const hasMore = pageRes.items.length > 0 && Boolean(pageRes.nextCursor) && !seenCursors.has(pageRes.nextCursor);
      if (!hasMore || !pageRes.nextCursor) {
        return { status: "found", idleId: null };
      }
      seenCursors.add(pageRes.nextCursor);
      cursor = pageRes.nextCursor;
    }
    return { status: "unavailable" };
  };
  const inspectLatestTurn = async (sessionId, callOptions) => {
    const collected = [];
    const seenCursors = new Set;
    let cursor;
    for (let page = 0;page < MAX_MESSAGE_PAGES; page += 1) {
      const pageRes = await fetchMessagePage(sessionId, cursor);
      if (!pageRes) {
        return {
          origin: "unavailable",
          completedIdleId: findFirstIdleId(collected),
          newestTurnRecordId: null,
          reportedViaOpenChamber: false
        };
      }
      collected.push(...pageRes.items);
      const hasMore = pageRes.items.length > 0 && Boolean(pageRes.nextCursor) && !seenCursors.has(pageRes.nextCursor);
      const inspection = inspectTurnRecords(collected, {
        complete: !hasMore,
        ...callOptions?.eventType ? { eventType: callOptions.eventType } : {}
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
      reportedViaOpenChamber: latest ? sliceHasOpenChamberReport(latest) : false
    };
  };
  const classifyLatestTurn = async (sessionId, callOptions) => (await inspectLatestTurn(sessionId, callOptions)).origin;
  const listCompletedTurnsAfter = async (sessionId, baseline) => {
    const collected = [];
    const seenCursors = new Set;
    let cursor;
    for (let page = 0;page < MAX_MESSAGE_PAGES; page += 1) {
      const pageRes = await fetchMessagePage(sessionId, cursor);
      if (!pageRes) {
        return null;
      }
      collected.push(...pageRes.items);
      const hasMore = pageRes.items.length > 0 && Boolean(pageRes.nextCursor) && !seenCursors.has(pageRes.nextCursor);
      const resolved = extractCompletedTurns(collected, baseline, {
        complete: !hasMore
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
      forceResolve: true
    });
  };
  return {
    getSession,
    getSessionTreeActivity,
    findLatestIdleId,
    inspectLatestTurn,
    classifyLatestTurn,
    listCompletedTurnsAfter
  };
}

// src/status-view.ts
import crypto from "node:crypto";
var MAX_WATCH_ROWS = 12;
function watchActionHash(watchId) {
  return crypto.createHash("sha256").update(watchId).digest("hex").slice(0, 12);
}
function stopActionId(watchId) {
  return `stop-${watchActionHash(watchId)}`;
}
function parseStopActionHash(actionId) {
  const match = /^stop-([0-9a-f]{12})$/.exec(actionId);
  return match?.[1] ?? null;
}
function shortSessionLabel(id, title) {
  if (title && title.trim().length > 0) {
    return title.trim().slice(0, 22);
  }
  return id.length > 14 ? `${id.slice(0, 10)}…${id.slice(-3)}` : id;
}
function buildGuestStatusView(input) {
  const { watches, recentActivity, deferredCount, opencodeConnected } = input;
  const rows = [];
  const summaryValue = deferredCount > 0 ? `${watches.length} active · ${deferredCount} queued` : `${watches.length} active`;
  rows.push({
    kind: "line",
    id: "summary",
    label: "Active watches",
    dot: watches.length > 0 ? "success" : "muted",
    value: summaryValue.slice(0, 80),
    tooltip: opencodeConnected ? "Connected to OpenCode read-only session API for validation and loop guards" : "Running without OpenCode read-only URL (in-memory delivery loop guard active)"
  });
  const visible = watches.slice(0, MAX_WATCH_ROWS);
  for (const watch of visible) {
    const hash = watchActionHash(watch.id);
    const targetName = shortSessionLabel(watch.targetSessionId, watch.targetTitle);
    const callerName = shortSessionLabel(watch.callingSessionId, watch.callingTitle);
    const label = `${targetName} → ${callerName}`.slice(0, 60);
    const tooltipParts = [
      `Target: ${watch.targetTitle ? `${watch.targetTitle} (${watch.targetSessionId})` : watch.targetSessionId}`,
      `Watcher: ${watch.callingTitle ? `${watch.callingTitle} (${watch.callingSessionId})` : watch.callingSessionId}`,
      watch.label ? `Label: ${watch.label}` : null,
      watch.lastEventType ? `Last: ${watch.lastEventType}` : null,
      watch.lastError ? `Error: ${watch.lastError}` : null
    ].filter((part) => Boolean(part));
    rows.push({
      kind: "line",
      id: `watch-${hash}`,
      label,
      dot: watch.lastError ? "warning" : "info",
      value: `${watch.deliveryCount} sent`,
      valueTone: watch.lastError ? "warning" : "muted",
      tooltip: tooltipParts.join(" · ").slice(0, 200),
      actions: [
        {
          kind: "button",
          id: stopActionId(watch.id),
          label: "Stop",
          variant: "outline",
          confirm: "Stop?"
        }
      ]
    });
  }
  if (watches.length > MAX_WATCH_ROWS) {
    rows.push({
      kind: "note",
      id: "more-watches",
      text: `+${watches.length - MAX_WATCH_ROWS} more active watch(es)`,
      tone: "muted"
    });
  }
  const latest = recentActivity[0];
  if (latest) {
    const noteTone = latest.kind === "failed" ? "error" : latest.kind === "skipped" || latest.kind === "deferred" ? "warning" : "muted";
    rows.push({
      kind: "note",
      id: "latest-activity",
      text: latest.summary.slice(0, 300),
      tone: noteTone
    });
  } else if (watches.length === 0) {
    rows.push({
      kind: "note",
      id: "empty-watches",
      text: "No active watches. Agents can subscribe via the session_watch tool.",
      tone: "muted"
    });
  }
  return { rows: rows.slice(0, 16) };
}

// src/store.ts
import {
  chmodSync as chmodSync2,
  existsSync as existsSync2,
  mkdirSync as mkdirSync2,
  readFileSync as readFileSync2,
  renameSync as renameSync2,
  writeFileSync as writeFileSync2
} from "node:fs";
import os2 from "node:os";
import path2 from "node:path";
var WATCH_STORE_VERSION = 1;
var WATCHES_FILENAME = "watches.json";
var SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
var LABEL_MAX_CHARS = 200;
function isValidSessionId(value) {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}
function normalizeSessionId(value) {
  if (typeof value !== "string")
    return null;
  const trimmed = value.trim();
  return isValidSessionId(trimmed) ? trimmed : null;
}
function normalizeLabel(value) {
  if (typeof value !== "string")
    return;
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned)
    return;
  return cleaned.slice(0, LABEL_MAX_CHARS);
}
function watchIdOf(callingSessionId, targetSessionId) {
  return `${callingSessionId}::${targetSessionId}`;
}
function resolveWatchDataDir(env = process.env) {
  const serviceDataDir = env[OPENCHAMBER_SERVICE_DATA_DIR]?.trim();
  if (serviceDataDir)
    return serviceDataDir;
  return path2.join(os2.homedir(), ".config", "openchamber", "guest-data", "session-watcher");
}
function isRecord2(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function parsePersistedWatch(raw) {
  if (!isRecord2(raw))
    return null;
  const callingSessionId = normalizeSessionId(raw.callingSessionId);
  const targetSessionId = normalizeSessionId(raw.targetSessionId);
  if (!callingSessionId || !targetSessionId || callingSessionId === targetSessionId)
    return null;
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now();
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt;
  const deliveryCount = typeof raw.deliveryCount === "number" && Number.isInteger(raw.deliveryCount) && raw.deliveryCount >= 0 ? raw.deliveryCount : 0;
  const label = normalizeLabel(raw.label);
  const onlyUnreported = typeof raw.onlyUnreported === "boolean" ? raw.onlyUnreported : undefined;
  const targetTitle = typeof raw.targetTitle === "string" ? raw.targetTitle : raw.targetTitle === null ? null : undefined;
  const callingTitle = typeof raw.callingTitle === "string" ? raw.callingTitle : raw.callingTitle === null ? null : undefined;
  const directory = typeof raw.directory === "string" ? raw.directory : raw.directory === null ? null : undefined;
  const afterIdleId = typeof raw.afterIdleId === "string" && raw.afterIdleId.length > 0 ? raw.afterIdleId : raw.afterIdleId === null ? null : undefined;
  const unsettledIdleId = typeof raw.unsettledIdleId === "string" && raw.unsettledIdleId.length > 0 ? raw.unsettledIdleId : undefined;
  const lastDeliveredRecordId = typeof raw.lastDeliveredRecordId === "string" && raw.lastDeliveredRecordId.length > 0 ? raw.lastDeliveredRecordId : undefined;
  const lastDeliveredAt = typeof raw.lastDeliveredAt === "number" && Number.isFinite(raw.lastDeliveredAt) ? raw.lastDeliveredAt : undefined;
  const lastEventType = raw.lastEventType === "turn-finished" || raw.lastEventType === "turn-failed" ? raw.lastEventType : undefined;
  const lastError = typeof raw.lastError === "string" && raw.lastError.length > 0 ? raw.lastError : undefined;
  return {
    id: watchIdOf(callingSessionId, targetSessionId),
    callingSessionId,
    targetSessionId,
    ...label !== undefined ? { label } : {},
    ...onlyUnreported !== undefined ? { onlyUnreported } : {},
    ...targetTitle !== undefined ? { targetTitle } : {},
    ...callingTitle !== undefined ? { callingTitle } : {},
    ...directory !== undefined ? { directory } : {},
    ...afterIdleId !== undefined ? { afterIdleId } : {},
    ...unsettledIdleId !== undefined ? { unsettledIdleId } : {},
    ...lastDeliveredRecordId !== undefined ? { lastDeliveredRecordId } : {},
    createdAt,
    updatedAt,
    ...lastDeliveredAt !== undefined ? { lastDeliveredAt } : {},
    ...lastEventType !== undefined ? { lastEventType } : {},
    deliveryCount,
    ...lastError !== undefined ? { lastError } : {}
  };
}

class WatchStore {
  filePath;
  watches = new Map;
  now;
  constructor(options) {
    this.filePath = path2.join(options.dataDir, WATCHES_FILENAME);
    this.now = options.now ?? Date.now;
    this.load();
  }
  get storagePath() {
    return this.filePath;
  }
  load() {
    if (!existsSync2(this.filePath))
      return;
    try {
      const parsed = JSON.parse(readFileSync2(this.filePath, "utf8"));
      if (!parsed || !Array.isArray(parsed.watches))
        return;
      for (const entry of parsed.watches) {
        const watch = parsePersistedWatch(entry);
        if (watch) {
          this.watches.set(watch.id, watch);
        }
      }
    } catch {
      this.watches.clear();
    }
  }
  persist() {
    const dir = path2.dirname(this.filePath);
    mkdirSync2(dir, { recursive: true, mode: 448 });
    const payload = {
      version: WATCH_STORE_VERSION,
      watches: this.listWatches()
    };
    const tempPath = `${this.filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`;
    writeFileSync2(tempPath, JSON.stringify(payload, null, 2), {
      encoding: "utf8",
      mode: 384
    });
    try {
      chmodSync2(tempPath, 384);
    } catch {}
    renameSync2(tempPath, this.filePath);
  }
  listWatches(filter) {
    const items = Array.from(this.watches.values()).filter((watch) => {
      if (filter?.callingSessionId && watch.callingSessionId !== filter.callingSessionId)
        return false;
      if (filter?.targetSessionId && watch.targetSessionId !== filter.targetSessionId)
        return false;
      return true;
    }).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return items.map((watch) => ({ ...watch }));
  }
  getWatch(id) {
    const found = this.watches.get(id);
    return found ? { ...found } : null;
  }
  watchesTargeting(targetSessionId) {
    return this.listWatches({ targetSessionId });
  }
  upsertWatch(input) {
    if (input.callingSessionId === input.targetSessionId) {
      throw new Error("Cannot watch self: callingSessionId and targetSessionId must differ.");
    }
    const id = watchIdOf(input.callingSessionId, input.targetSessionId);
    const existing = this.watches.get(id);
    const timestamp = this.now();
    const next = existing ? {
      ...existing,
      ...input.label !== undefined ? { label: input.label } : {},
      ...input.onlyUnreported !== undefined ? { onlyUnreported: input.onlyUnreported } : {},
      ...input.targetTitle !== undefined ? { targetTitle: input.targetTitle } : {},
      ...input.callingTitle !== undefined ? { callingTitle: input.callingTitle } : {},
      ...input.directory !== undefined ? { directory: input.directory } : {},
      ...existing.afterIdleId === undefined && input.afterIdleId !== undefined ? { afterIdleId: input.afterIdleId } : {},
      ...existing.afterIdleId === undefined && existing.unsettledIdleId === undefined && typeof input.unsettledIdleId === "string" && input.unsettledIdleId.length > 0 ? { unsettledIdleId: input.unsettledIdleId } : {},
      updatedAt: timestamp
    } : {
      id,
      callingSessionId: input.callingSessionId,
      targetSessionId: input.targetSessionId,
      ...input.label !== undefined ? { label: input.label } : {},
      ...input.onlyUnreported !== undefined ? { onlyUnreported: input.onlyUnreported } : {},
      ...input.targetTitle !== undefined ? { targetTitle: input.targetTitle } : {},
      ...input.callingTitle !== undefined ? { callingTitle: input.callingTitle } : {},
      ...input.directory !== undefined ? { directory: input.directory } : {},
      ...input.afterIdleId !== undefined ? { afterIdleId: input.afterIdleId } : {},
      ...typeof input.unsettledIdleId === "string" && input.unsettledIdleId.length > 0 ? { unsettledIdleId: input.unsettledIdleId } : {},
      createdAt: timestamp,
      updatedAt: timestamp,
      deliveryCount: 0
    };
    this.watches.set(id, next);
    this.persist();
    return { watch: { ...next }, created: !existing };
  }
  removeWatch(callingSessionId, targetSessionId) {
    const id = watchIdOf(callingSessionId, targetSessionId);
    const existing = this.watches.get(id);
    if (!existing) {
      return { removed: false, watch: null };
    }
    this.watches.delete(id);
    this.persist();
    return { removed: true, watch: { ...existing } };
  }
  removeWatchById(id) {
    const existing = this.watches.get(id);
    if (!existing)
      return null;
    this.watches.delete(id);
    this.persist();
    return { ...existing };
  }
  removeWatchesForSession(sessionId) {
    const removed = [];
    for (const [id, watch] of this.watches.entries()) {
      if (watch.targetSessionId === sessionId || watch.callingSessionId === sessionId) {
        removed.push({ ...watch });
        this.watches.delete(id);
      }
    }
    if (removed.length > 0) {
      this.persist();
    }
    return removed;
  }
  recordDeliverySuccess(watchId, eventType, targetTitle, directory, cursor) {
    const existing = this.watches.get(watchId);
    if (!existing)
      return null;
    const timestamp = this.now();
    const {
      lastError: _clearedError,
      unsettledIdleId: _clearedUnsettled,
      ...rest
    } = existing;
    const updated = {
      ...rest,
      ...targetTitle !== undefined ? { targetTitle } : {},
      ...directory !== undefined ? { directory } : {},
      ...typeof cursor?.afterIdleId === "string" && cursor.afterIdleId.length > 0 ? { afterIdleId: cursor.afterIdleId } : {},
      ...typeof cursor?.lastDeliveredRecordId === "string" && cursor.lastDeliveredRecordId.length > 0 ? { lastDeliveredRecordId: cursor.lastDeliveredRecordId } : {},
      deliveryCount: existing.deliveryCount + 1,
      lastDeliveredAt: timestamp,
      lastEventType: eventType,
      updatedAt: timestamp
    };
    this.watches.set(watchId, updated);
    this.persist();
    return { ...updated };
  }
  advanceCursor(watchId, afterIdleId) {
    const existing = this.watches.get(watchId);
    if (!existing)
      return null;
    if (afterIdleId !== null && afterIdleId.length === 0)
      return null;
    if (existing.afterIdleId === afterIdleId && existing.unsettledIdleId === undefined) {
      return { ...existing };
    }
    const { unsettledIdleId: _clearedUnsettled, ...rest } = existing;
    const updated = {
      ...rest,
      afterIdleId
    };
    this.watches.set(watchId, updated);
    this.persist();
    return { ...updated };
  }
  recordDeliveryError(watchId, message) {
    const existing = this.watches.get(watchId);
    if (!existing)
      return null;
    const updated = {
      ...existing,
      lastError: message.slice(0, 400),
      updatedAt: this.now()
    };
    this.watches.set(watchId, updated);
    this.persist();
    return { ...updated };
  }
  refreshSessionMetadata(sessionId, info) {
    let changed = false;
    for (const [id, watch] of this.watches.entries()) {
      let next = watch;
      if (watch.targetSessionId === sessionId) {
        const nextDir = info.directory ?? watch.directory;
        if (watch.targetTitle !== info.title || watch.directory !== nextDir) {
          next = {
            ...next,
            targetTitle: info.title,
            ...nextDir !== undefined ? { directory: nextDir } : {}
          };
          changed = true;
        }
      }
      if (watch.callingSessionId === sessionId && watch.callingTitle !== info.title) {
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

// src/watcher-service.ts
var MAX_RECENT_ACTIVITY = 30;
var MAX_SEEN_EVENT_IDS = 500;
var MAX_PENDING_DELIVERY_AGE_MS = 10 * 60000;
var MAX_DEFERRED_PER_WATCH = 10;
var DEFERRED_FLUSH_INTERVAL_MS = 2500;
var RECONCILE_INTERVAL_MS = 5000;
var SUBAGENT_HANDOFF_SETTLE_MS = 2000;
var MAX_BODY_BYTES = 2 * 1024 * 1024;
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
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
function isNotFoundError(err) {
  if (err instanceof ServiceHostError && err.status === 404) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /session not found|\b404\b/i.test(msg);
}
function formatErrorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
async function createSessionWatcherService(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const token = options.token ?? env.OPENCHAMBER_SERVICE_TOKEN ?? "";
  const dataDir = options.dataDir ?? resolveWatchDataDir(env);
  const store = new WatchStore({ dataDir, now });
  let serviceHost = options.serviceHost !== undefined ? options.serviceHost : env.OPENCHAMBER_HOST_CALLBACK_URL && token ? createServiceHost({ env }) : null;
  const opencodeUrl = env.OPENCHAMBER_OPENCODE_URL?.trim() ?? "";
  const opencodeClient = options.opencodeClient !== undefined ? options.opencodeClient : opencodeUrl && token ? createOpenCodeReadClient({
    opencodeUrl,
    token,
    ...options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}
  }) : null;
  const recentActivity = [];
  const seenEventIds = new Set;
  const pendingDeliveriesBySession = new Map;
  const deferredByWatch = new Map;
  const seenActiveTargets = new Set;
  const inactiveSinceByTarget = new Map;
  const subagentSettleMs = options.subagentSettleMs ?? SUBAGENT_HANDOFF_SETTLE_MS;
  let queueTail = Promise.resolve();
  let closed = false;
  const noteTargetActive = (sessionId) => {
    seenActiveTargets.add(sessionId);
    inactiveSinceByTarget.delete(sessionId);
  };
  const clearTargetActivityTracking = (sessionId) => {
    seenActiveTargets.delete(sessionId);
    inactiveSinceByTarget.delete(sessionId);
  };
  const pushActivity = (entry) => {
    recentActivity.unshift({
      id: crypto2.randomUUID().slice(0, 8),
      timestamp: now(),
      ...entry
    });
    if (recentActivity.length > MAX_RECENT_ACTIVITY) {
      recentActivity.length = MAX_RECENT_ACTIVITY;
    }
  };
  const recordSeenEventId = (eventId) => {
    if (seenEventIds.has(eventId))
      return false;
    if (seenEventIds.size >= MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next();
      if (!oldest.done)
        seenEventIds.delete(oldest.value);
    }
    seenEventIds.add(eventId);
    return true;
  };
  const prunePendingDeliveries = (sessionId) => {
    const cutoff = now() - MAX_PENDING_DELIVERY_AGE_MS;
    const list = (pendingDeliveriesBySession.get(sessionId) ?? []).filter((ts) => ts >= cutoff);
    if (list.length === 0) {
      pendingDeliveriesBySession.delete(sessionId);
    } else {
      pendingDeliveriesBySession.set(sessionId, list);
    }
    return list;
  };
  const pushPendingDelivery = (sessionId) => {
    const timestamp = now();
    const list = prunePendingDeliveries(sessionId);
    list.push(timestamp);
    pendingDeliveriesBySession.set(sessionId, list);
    return timestamp;
  };
  const popLatestPendingDelivery = (sessionId) => {
    const list = prunePendingDeliveries(sessionId);
    if (list.length === 0)
      return false;
    list.pop();
    if (list.length === 0)
      pendingDeliveriesBySession.delete(sessionId);
    else
      pendingDeliveriesBySession.set(sessionId, list);
    return true;
  };
  const purgeSessionAuxiliaryState = (sessionId) => {
    pendingDeliveriesBySession.delete(sessionId);
    clearTargetActivityTracking(sessionId);
    for (const [watchId, entries] of deferredByWatch.entries()) {
      const remaining = entries.filter((item) => item.callingSessionId !== sessionId && item.targetSessionId !== sessionId);
      if (remaining.length === 0) {
        deferredByWatch.delete(watchId);
      } else if (remaining.length !== entries.length) {
        deferredByWatch.set(watchId, remaining);
      }
    }
  };
  const hasDeferredQueue = (watchId) => (deferredByWatch.get(watchId)?.length ?? 0) > 0;
  const advanceCursorIfNoDeferred = (watchId, afterIdleId) => {
    if (!hasDeferredQueue(watchId)) {
      store.advanceCursor(watchId, afterIdleId);
    }
  };
  const hasDeferredTurn = (watchId, idleId, recordId) => (deferredByWatch.get(watchId) ?? []).some((item) => typeof idleId === "string" && idleId.length > 0 && item.cursor?.afterIdleId === idleId || typeof recordId === "string" && recordId.length > 0 && item.cursor?.lastDeliveredRecordId === recordId);
  const totalDeferredCount = () => {
    let count = 0;
    for (const entries of deferredByWatch.values()) {
      count += entries.length;
    }
    return count;
  };
  const enqueueDeferred = (item) => {
    const existing = deferredByWatch.get(item.watchId) ?? [];
    if (existing.length >= MAX_DEFERRED_PER_WATCH) {
      existing.shift();
    }
    existing.push(item);
    deferredByWatch.set(item.watchId, existing);
  };
  const sendUpdateToWatcher = async (item) => {
    const {
      watch,
      eventType,
      targetTitle,
      directory,
      prompt,
      allowDefer,
      cursor
    } = item;
    if (watch.callingSessionId === watch.targetSessionId) {
      return "failed";
    }
    if (!serviceHost) {
      const errMsg = "OpenChamber host callback is unavailable for sessions.send.";
      store.recordDeliveryError(watch.id, errMsg);
      pushActivity({
        kind: "failed",
        targetSessionId: watch.targetSessionId,
        callingSessionId: watch.callingSessionId,
        eventType,
        summary: `Failed ${eventType} (${watch.targetSessionId}): host callback unavailable`
      });
      return "failed";
    }
    if (allowDefer) {
      try {
        const statusRes = await serviceHost.sessions.status(watch.callingSessionId);
        if (statusRes.status === "waiting") {
          enqueueDeferred({
            watchId: watch.id,
            callingSessionId: watch.callingSessionId,
            targetSessionId: watch.targetSessionId,
            eventType,
            targetTitle,
            directory,
            prompt,
            ...cursor ? { cursor } : {},
            createdAt: now()
          });
          pushActivity({
            kind: "deferred",
            targetSessionId: watch.targetSessionId,
            callingSessionId: watch.callingSessionId,
            eventType,
            summary: `Deferred ${eventType} for ${watch.callingSessionId} while waiting on user input`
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
            summary: `Cleaned ${removed.length} watch(es): watcher session ${watch.callingSessionId} not found`
          });
          return "cleaned";
        }
      }
      const existingQueue = deferredByWatch.get(watch.id);
      if (existingQueue && existingQueue.length > 0) {
        while (existingQueue.length > 0) {
          const queuedItem = existingQueue[0];
          if (!queuedItem)
            break;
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
            ...queuedItem.cursor ? { cursor: queuedItem.cursor } : {}
          });
          if (drained === "delivered") {
            existingQueue.shift();
          } else if (drained === "cleaned") {
            deferredByWatch.delete(watch.id);
            return "cleaned";
          } else {
            enqueueDeferred({
              watchId: watch.id,
              callingSessionId: watch.callingSessionId,
              targetSessionId: watch.targetSessionId,
              eventType,
              targetTitle,
              directory,
              prompt,
              ...cursor ? { cursor } : {},
              createdAt: now()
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
      store.recordDeliverySuccess(latestWatch.id, eventType, targetTitle, directory, cursor);
      pushActivity({
        kind: "delivered",
        targetSessionId: watch.targetSessionId,
        callingSessionId: watch.callingSessionId,
        eventType,
        summary: `Pushed ${eventType} (${watch.targetSessionId} → ${watch.callingSessionId})`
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
          summary: `Cleaned ${removed.length} watch(es): watcher session ${watch.callingSessionId} not found`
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
        summary: `Failed ${eventType} → ${watch.callingSessionId}: ${message.slice(0, 120)}`
      });
      return "failed";
    }
  };
  const flushDeferredForSession = async (callingSessionId) => {
    if (!serviceHost || deferredByWatch.size === 0)
      return;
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
      let currentStatus = "idle";
      try {
        const statusRes = await serviceHost.sessions.status(watch.callingSessionId);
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
        if (!nextItem)
          break;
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
          ...nextItem.cursor ? { cursor: nextItem.cursor } : {}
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
  const evaluateTurnEvent = async (sessionId, eventType) => {
    if (opencodeClient) {
      const inspection = await opencodeClient.inspectLatestTurn(sessionId, {
        eventType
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
          inspection
        };
      }
      if (origin === "user") {
        pendingDeliveriesBySession.delete(sessionId);
        return { allow: true, inspection };
      }
      if (popLatestPendingDelivery(sessionId)) {
        return {
          allow: false,
          reason: "pending watch-delivery guard",
          inspection
        };
      }
      return { allow: true, inspection };
    }
    if (popLatestPendingDelivery(sessionId)) {
      return {
        allow: false,
        reason: "pending watch-delivery guard",
        inspection: null
      };
    }
    return { allow: true, inspection: null };
  };
  const handleSessionEventInternal = async (req) => {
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
          summary: `Cleaned ${removed.length} watch(es) on ${event.type} (${sessionId})`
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
      const reportedViaOpenChamber = verdict.inspection?.reportedViaOpenChamber === true;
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
          summary: `Skipped ${event.type} on ${sessionId} (${verdict.reason ?? "loop guard"})`
        });
      } else {
        const targetTitle = content?.sessionTitle;
        const directory = event.project.directory;
        for (const watch of targetWatches) {
          if (watch.callingSessionId === sessionId)
            continue;
          if (hasDeferredTurn(watch.id, completedIdleId, newestRecordId)) {
            continue;
          }
          if (completedIdleId) {
            if (watch.afterIdleId === completedIdleId && watch.unsettledIdleId !== completedIdleId) {
              continue;
            }
          }
          if (newestRecordId && watch.lastDeliveredRecordId === newestRecordId) {
            if (completedIdleId) {
              advanceCursorIfNoDeferred(watch.id, completedIdleId);
            }
            continue;
          }
          if (watch.onlyUnreported && event.type === "turn-finished" && reportedViaOpenChamber) {
            if (completedIdleId) {
              advanceCursorIfNoDeferred(watch.id, completedIdleId);
            }
            pushActivity({
              kind: "skipped",
              targetSessionId: sessionId,
              callingSessionId: watch.callingSessionId,
              eventType: event.type,
              summary: `Skipped ${event.type} on ${sessionId} (already reported via openchamber_report)`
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
              lastDeliveredRecordId: newestRecordId
            }
          });
        }
      }
    }
    await flushDeferredForSession(sessionId);
  };
  const runSerialized = (task) => {
    const next = queueTail.then(task, task);
    queueTail = next.then(() => {
      return;
    }, () => {
      return;
    });
    return next;
  };
  const processSessionEvent = (evt) => runSerialized(() => handleSessionEventInternal(evt));
  const startWatchInternal = async (input) => {
    const callingSessionId = normalizeSessionId(input.callingSessionId);
    const targetSessionId = normalizeSessionId(input.targetSessionId);
    const label = normalizeLabel(input.label);
    if (!callingSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "callingSessionId must be a valid non-empty session ID."
        }
      };
    }
    if (!targetSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "targetSessionId must be a valid non-empty session ID."
        }
      };
    }
    if (callingSessionId === targetSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "Cannot watch self: callingSessionId and targetSessionId must differ."
        }
      };
    }
    let targetTitle;
    let callingTitle;
    let directory;
    if (opencodeClient) {
      const [targetLookup, callingLookup] = await Promise.all([
        opencodeClient.getSession(targetSessionId),
        opencodeClient.getSession(callingSessionId)
      ]);
      if (targetLookup.status === "not-found") {
        return {
          status: 404,
          body: {
            ok: false,
            error: `Target session "${targetSessionId}" was not found.`
          }
        };
      }
      if (targetLookup.status === "found") {
        if (targetLookup.session.archived) {
          return {
            status: 409,
            body: {
              ok: false,
              error: `Target session "${targetSessionId}" is archived and cannot be watched.`
            }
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
            error: `Calling session "${callingSessionId}" was not found.`
          }
        };
      }
      if (callingLookup.status === "found") {
        if (callingLookup.session.archived) {
          return {
            status: 409,
            body: {
              ok: false,
              error: `Calling session "${callingSessionId}" is archived and cannot receive updates.`
            }
          };
        }
        callingTitle = callingLookup.session.title;
      }
    }
    const [hostStatus, treeActivity, latestIdle] = await Promise.all([
      serviceHost ? serviceHost.sessions.status(targetSessionId).then((res) => res.status, () => null) : Promise.resolve(null),
      opencodeClient ? opencodeClient.getSessionTreeActivity(targetSessionId) : Promise.resolve("unavailable"),
      opencodeClient ? opencodeClient.findLatestIdleId(targetSessionId) : Promise.resolve({ status: "unavailable" })
    ]);
    const targetStatus = hostStatus === "waiting" ? "waiting" : hostStatus === "busy" || treeActivity === "self-active" || treeActivity === "children-active" ? "busy" : "idle";
    if (targetStatus === "busy" || targetStatus === "waiting") {
      noteTargetActive(targetSessionId);
    }
    const afterIdleId = latestIdle.status === "found" ? latestIdle.idleId : undefined;
    const unsettledIdleId = treeActivity === "children-active" && hostStatus !== "busy" && typeof afterIdleId === "string" ? afterIdleId : undefined;
    const { watch, created } = store.upsertWatch({
      callingSessionId,
      targetSessionId,
      ...label !== undefined ? { label } : {},
      ...input.onlyUnreported !== undefined ? { onlyUnreported: input.onlyUnreported } : {},
      ...targetTitle !== undefined ? { targetTitle } : {},
      ...callingTitle !== undefined ? { callingTitle } : {},
      ...directory !== undefined ? { directory } : {},
      ...afterIdleId !== undefined ? { afterIdleId } : {},
      ...unsettledIdleId !== undefined ? { unsettledIdleId } : {}
    });
    const note = targetStatus === "busy" ? "Target session is currently busy; its turn completion or failure will be pushed automatically." : targetStatus === "waiting" ? "Target session is waiting on user input; its turn completion or failure will be pushed once it finishes." : "Target session is already idle (no turn is running right now). Read its latest messages if you were waiting on a prior turn; future turns will be pushed automatically.";
    pushActivity({
      kind: "started",
      targetSessionId,
      callingSessionId,
      summary: `${created ? "Started" : "Updated"} watch (${targetSessionId} → ${callingSessionId}, target ${targetStatus}${watch.onlyUnreported ? ", onlyUnreported" : ""})`
    });
    return {
      status: 200,
      body: { ok: true, watch, created, targetStatus, note }
    };
  };
  const stopWatchInternal = (input) => {
    const callingSessionId = normalizeSessionId(input.callingSessionId);
    const targetSessionId = normalizeSessionId(input.targetSessionId);
    if (!callingSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "callingSessionId must be a valid non-empty session ID."
        }
      };
    }
    if (!targetSessionId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "targetSessionId must be a valid non-empty session ID."
        }
      };
    }
    const { removed, watch } = store.removeWatch(callingSessionId, targetSessionId);
    const watchId = watch?.id ?? `${callingSessionId}::${targetSessionId}`;
    deferredByWatch.delete(watchId);
    if (removed) {
      pushActivity({
        kind: "stopped",
        targetSessionId,
        callingSessionId,
        summary: `Stopped watch (${targetSessionId} → ${callingSessionId})`
      });
    }
    return { status: 200, body: { ok: true, removed, watchId } };
  };
  const reconcileInternal = async () => {
    if (!opencodeClient)
      return 0;
    const initialWatches = store.listWatches();
    if (initialWatches.length === 0)
      return 0;
    const sessionIds = new Set;
    for (const watch of initialWatches) {
      sessionIds.add(watch.targetSessionId);
      sessionIds.add(watch.callingSessionId);
    }
    let removedCount = 0;
    for (const sessionId of sessionIds) {
      const lookup = await opencodeClient.getSession(sessionId);
      if (lookup.status === "not-found" || lookup.status === "found" && lookup.session.archived) {
        const removed = store.removeWatchesForSession(sessionId);
        purgeSessionAuxiliaryState(sessionId);
        removedCount += removed.length;
      } else if (lookup.status === "found") {
        store.refreshSessionMetadata(sessionId, {
          title: lookup.session.title,
          directory: lookup.session.directory
        });
      }
    }
    if (removedCount > 0) {
      pushActivity({
        kind: "cleaned",
        targetSessionId: "reconcile",
        summary: `Reconcile cleanup removed ${removedCount} archived/deleted watch(es)`
      });
    }
    const activeWatches = store.listWatches();
    if (activeWatches.length === 0)
      return removedCount;
    const watchesByTarget = new Map;
    for (const watch of activeWatches) {
      const group = watchesByTarget.get(watch.targetSessionId) ?? [];
      group.push(watch);
      watchesByTarget.set(watch.targetSessionId, group);
    }
    for (const [targetSessionId, targetWatches] of watchesByTarget.entries()) {
      const treeActivity = await opencodeClient.getSessionTreeActivity(targetSessionId);
      let isActive = treeActivity === "self-active" || treeActivity === "children-active" ? true : treeActivity === "inactive" ? false : null;
      if (isActive === null && serviceHost) {
        try {
          const statusRes = await serviceHost.sessions.status(targetSessionId);
          isActive = statusRes.status === "busy" || statusRes.status === "waiting";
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
      const turnDeliveryDecision = new Map;
      const shouldDeliverReconciledTurn = (idleId, origin) => {
        const cached = turnDeliveryDecision.get(idleId);
        if (cached !== undefined)
          return cached;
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
        if (!currentWatch || currentWatch.callingSessionId === targetSessionId) {
          continue;
        }
        const turnsResult = await opencodeClient.listCompletedTurnsAfter(targetSessionId, {
          ...currentWatch.afterIdleId !== undefined ? { afterIdleId: currentWatch.afterIdleId } : {},
          ...currentWatch.unsettledIdleId !== undefined ? { includeIdleId: currentWatch.unsettledIdleId } : {},
          sinceTimestamp: Math.max(currentWatch.lastDeliveredAt ?? 0, currentWatch.createdAt)
        });
        if (!turnsResult) {
          continue;
        }
        if (turnsResult.turns.length === 0) {
          if (currentWatch.afterIdleId === undefined || turnsResult.baselineMissing) {
            if (turnsResult.baselineMissing || turnsResult.latestIdleId !== null) {
              advanceCursorIfNoDeferred(currentWatch.id, turnsResult.latestIdleId);
            }
          }
          continue;
        }
        for (const turn of turnsResult.turns) {
          const freshWatch = store.getWatch(snapshotWatch.id);
          if (!freshWatch)
            break;
          if (hasDeferredTurn(freshWatch.id, turn.idleId, turn.newestTurnRecordId)) {
            continue;
          }
          if (turn.newestTurnRecordId && freshWatch.lastDeliveredRecordId === turn.newestTurnRecordId) {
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
          const eventType = turn.outcome === "failed" ? "turn-failed" : "turn-finished";
          if (freshWatch.onlyUnreported && eventType === "turn-finished" && turn.reportedViaOpenChamber) {
            advanceCursorIfNoDeferred(freshWatch.id, turn.idleId);
            pushActivity({
              kind: "skipped",
              targetSessionId,
              callingSessionId: freshWatch.callingSessionId,
              eventType,
              summary: `Skipped ${eventType} on ${targetSessionId} (already reported via openchamber_report)`
            });
            continue;
          }
          const event = {
            id: `catchup-${turn.idleId}`,
            type: eventType,
            at: turn.completedAt,
            session: { id: targetSessionId, parentId: null },
            project: { directory: freshWatch.directory ?? null },
            linked: []
          };
          const content = eventType === "turn-failed" ? {
            type: "turn-failed",
            sessionTitle: freshWatch.targetTitle ?? null,
            error: {
              type: turn.errorType,
              message: turn.errorMessage
            }
          } : {
            type: "turn-finished",
            sessionTitle: freshWatch.targetTitle ?? null,
            reply: turn.reply,
            replyTruncated: turn.replyTruncated
          };
          const prompt = formatWatchUpdatePrompt({
            watch: freshWatch,
            event,
            content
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
              lastDeliveredRecordId: turn.newestTurnRecordId
            }
          });
          if (outcome === "cleaned" || outcome === "failed") {
            break;
          }
        }
      }
    }
    return removedCount;
  };
  const reconcileWithOpenCode = () => runSerialized(reconcileInternal);
  const getStatusView = () => buildGuestStatusView({
    watches: store.listWatches(),
    recentActivity,
    deferredCount: totalDeferredCount(),
    opencodeConnected: Boolean(opencodeClient)
  });
  const handleStatusPost = (event) => {
    if (!event || typeof event.id !== "string") {
      return { status: 400, body: { message: "Missing control id." } };
    }
    const targetHash = parseStopActionHash(event.id);
    if (!targetHash) {
      return {
        status: 404,
        body: { message: `Unknown control id: ${event.id}` }
      };
    }
    const matched = store.listWatches().find((w) => watchActionHash(w.id) === targetHash);
    if (matched) {
      store.removeWatchById(matched.id);
      deferredByWatch.delete(matched.id);
      pushActivity({
        kind: "stopped",
        targetSessionId: matched.targetSessionId,
        callingSessionId: matched.callingSessionId,
        summary: `Stopped watch via Work Status (${matched.targetSessionId} → ${matched.callingSessionId})`
      });
    }
    return { status: 200, body: getStatusView() };
  };
  let server = null;
  let boundPort = null;
  const desiredPort = options.port !== undefined ? options.port : env.OPENCHAMBER_SERVICE_PORT ? Number(env.OPENCHAMBER_SERVICE_PORT) : null;
  if (desiredPort !== null && Number.isInteger(desiredPort) && desiredPort >= 0) {
    server = http.createServer((req, res) => {
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();
      (async () => {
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
              const event = rawBody ? JSON.parse(rawBody) : { id: "" };
              const out = await runSerialized(async () => handleStatusPost(event));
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
                error: "Invalid session event payload"
              });
              return;
            }
            sendJson(res, 200, { ok: true });
            processSessionEvent(parsed);
            return;
          }
          if (method === "GET" && pathname === "/watches") {
            const callingFilter = url.searchParams.get("callingSessionId")?.trim() || undefined;
            const targetFilter = url.searchParams.get("targetSessionId")?.trim() || undefined;
            const watches = await runSerialized(async () => store.listWatches({
              ...callingFilter ? { callingSessionId: callingFilter } : {},
              ...targetFilter ? { targetSessionId: targetFilter } : {}
            }));
            sendJson(res, 200, { ok: true, watches });
            return;
          }
          if (method === "POST" && pathname === "/watches/start") {
            const rawBody = await readRequestBody(req);
            const payload = rawBody ? JSON.parse(rawBody) : {};
            if (payload.onlyUnreported !== undefined && typeof payload.onlyUnreported !== "boolean") {
              sendJson(res, 400, {
                ok: false,
                error: "onlyUnreported must be a boolean when provided."
              });
              return;
            }
            const out = await runSerialized(() => startWatchInternal({
              callingSessionId: typeof payload.callingSessionId === "string" ? payload.callingSessionId : "",
              targetSessionId: typeof payload.targetSessionId === "string" ? payload.targetSessionId : "",
              ...typeof payload.label === "string" ? { label: payload.label } : {},
              ...typeof payload.onlyUnreported === "boolean" ? { onlyUnreported: payload.onlyUnreported } : {}
            }));
            sendJson(res, out.status, out.body);
            return;
          }
          if (method === "POST" && pathname === "/watches/stop") {
            const rawBody = await readRequestBody(req);
            const payload = rawBody ? JSON.parse(rawBody) : {};
            const out = await runSerialized(() => Promise.resolve(stopWatchInternal({
              callingSessionId: typeof payload.callingSessionId === "string" ? payload.callingSessionId : "",
              targetSessionId: typeof payload.targetSessionId === "string" ? payload.targetSessionId : ""
            })));
            sendJson(res, out.status, out.body);
            return;
          }
          sendJson(res, 404, {
            ok: false,
            error: `Unknown route ${method} ${pathname}`
          });
        } catch (err) {
          if (!res.headersSent) {
            sendJson(res, 400, { ok: false, error: formatErrorMessage(err) });
          }
        }
      })();
    });
    boundPort = await new Promise((resolve, reject) => {
      const onError = (err) => {
        server?.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server?.off("error", onError);
        const addr = server?.address();
        resolve(addr?.port ?? desiredPort);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(desiredPort, "127.0.0.1");
    });
    if (options.writeDiscovery !== false && boundPort > 0) {
      writeServiceDiscovery({
        port: boundPort,
        token,
        pid: process.pid,
        startedAt: now()
      }, env);
    }
  }
  const deferredTimer = setInterval(() => {
    if (closed || deferredByWatch.size === 0)
      return;
    runSerialized(() => flushDeferredForSession());
  }, options.deferredIntervalMs ?? DEFERRED_FLUSH_INTERVAL_MS);
  deferredTimer.unref?.();
  const reconcileTimer = setInterval(() => {
    if (closed || !opencodeClient || store.listWatches().length === 0)
      return;
    runSerialized(reconcileInternal);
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
    flushDeferredDeliveries: () => runSerialized(() => flushDeferredForSession()),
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
        await new Promise((resolve) => s.close(() => resolve()));
      }
    }
  };
}

// service/main.ts
function isMainEntry() {
  const entry = process.argv[1];
  if (!entry)
    return false;
  try {
    return path3.resolve(fileURLToPath(import.meta.url)) === path3.resolve(entry);
  } catch {
    return true;
  }
}
async function main() {
  const portRaw = process.env.OPENCHAMBER_SERVICE_PORT;
  const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
  const port = portRaw ? Number(portRaw) : NaN;
  if (!Number.isInteger(port) || port <= 0 || !token) {
    console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required.");
    process.exit(1);
  }
  const service = await createSessionWatcherService({
    env: process.env,
    port,
    token
  });
  service.reconcileWithOpenCode().catch(() => {});
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown)
      return;
    shuttingDown = true;
    service.close().finally(() => {
      process.exit(signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1);
    });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
if (isMainEntry()) {
  main();
}
