import crypto from "node:crypto";
import type { GuestStatusRow, GuestStatusView } from "@openchamber/sdk";
import type { SessionWatch, WatchActivityEntry } from "./types.ts";

const MAX_WATCH_ROWS = 12;

export function watchActionHash(watchId: string): string {
  return crypto.createHash("sha256").update(watchId).digest("hex").slice(0, 12);
}

export function stopActionId(watchId: string): string {
  return `stop-${watchActionHash(watchId)}`;
}

export function parseStopActionHash(actionId: string): string | null {
  const match = /^stop-([0-9a-f]{12})$/.exec(actionId);
  return match?.[1] ?? null;
}

function shortSessionLabel(id: string, title?: string | null): string {
  if (title && title.trim().length > 0) {
    return title.trim().slice(0, 22);
  }
  return id.length > 14 ? `${id.slice(0, 10)}…${id.slice(-3)}` : id;
}

export function buildGuestStatusView(input: {
  readonly watches: ReadonlyArray<SessionWatch>;
  readonly recentActivity: ReadonlyArray<WatchActivityEntry>;
  readonly deferredCount: number;
  readonly opencodeConnected: boolean;
}): GuestStatusView {
  const { watches, recentActivity, deferredCount, opencodeConnected } = input;
  const rows: GuestStatusRow[] = [];

  const summaryValue =
    deferredCount > 0
      ? `${watches.length} active · ${deferredCount} queued`
      : `${watches.length} active`;

  rows.push({
    kind: "line",
    id: "summary",
    label: "Active watches",
    dot: watches.length > 0 ? "success" : "muted",
    value: summaryValue.slice(0, 80),
    tooltip: opencodeConnected
      ? "Connected to OpenCode read-only session API for validation and loop guards"
      : "Running without OpenCode read-only URL (in-memory delivery loop guard active)",
  });

  const visible = watches.slice(0, MAX_WATCH_ROWS);
  for (const watch of visible) {
    const hash = watchActionHash(watch.id);
    const targetName = shortSessionLabel(
      watch.targetSessionId,
      watch.targetTitle,
    );
    const callerName = shortSessionLabel(
      watch.callingSessionId,
      watch.callingTitle,
    );
    const label = `${targetName} → ${callerName}`.slice(0, 60);

    const tooltipParts = [
      `Target: ${watch.targetTitle ? `${watch.targetTitle} (${watch.targetSessionId})` : watch.targetSessionId}`,
      `Watcher: ${watch.callingTitle ? `${watch.callingTitle} (${watch.callingSessionId})` : watch.callingSessionId}`,
      watch.label ? `Label: ${watch.label}` : null,
      watch.lastEventType ? `Last: ${watch.lastEventType}` : null,
      watch.lastError ? `Error: ${watch.lastError}` : null,
    ].filter((part): part is string => Boolean(part));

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
          confirm: "Stop?",
        },
      ],
    });
  }

  if (watches.length > MAX_WATCH_ROWS) {
    rows.push({
      kind: "note",
      id: "more-watches",
      text: `+${watches.length - MAX_WATCH_ROWS} more active watch(es)`,
      tone: "muted",
    });
  }

  const latest = recentActivity[0];
  if (latest) {
    const noteTone =
      latest.kind === "failed"
        ? "error"
        : latest.kind === "skipped" || latest.kind === "deferred"
          ? "warning"
          : "muted";
    rows.push({
      kind: "note",
      id: "latest-activity",
      text: latest.summary.slice(0, 300),
      tone: noteTone,
    });
  } else if (watches.length === 0) {
    rows.push({
      kind: "note",
      id: "empty-watches",
      text: "No active watches. Agents can subscribe via the session_watch tool.",
      tone: "muted",
    });
  }

  return { rows: rows.slice(0, 16) };
}
