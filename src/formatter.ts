import {
  SERVICE_PROMPT_MAX,
  type GuestSessionEventContent,
  type GuestSessionEventRequest,
} from "@openchamber/sdk";
import type { SessionWatch } from "./types.ts";

export const WATCH_DELIVERY_OPEN_TAG_PREFIX = "<session-watch ";
export const WATCH_DELIVERY_CLOSE_TAG = "</session-watch>";

const TRUNCATION_NOTICE = "\n...[truncated to fit service prompt limit]";

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function sanitizeEmbeddedBody(text: string): string {
  return text.replaceAll("</session-watch>", "<\\/session-watch>");
}

/**
 * Identifies prompts produced by this extension's watch-delivery sender so
 * downstream turn-finished/turn-failed events on the watching session never
 * recursively re-trigger watch notifications.
 */
export function isWatchDeliveryPrompt(
  text: string | null | undefined,
): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith(WATCH_DELIVERY_OPEN_TAG_PREFIX) ||
    trimmed.startsWith("<session-watch>")
  );
}

export function formatWatchUpdatePrompt(input: {
  readonly watch: SessionWatch;
  readonly event: GuestSessionEventRequest["event"];
  readonly content?: GuestSessionEventContent;
}): string {
  const { watch, event, content } = input;
  const isoAt = new Date(event.at).toISOString();
  const state = event.type === "turn-failed" ? "failed" : "completed";
  const title = content?.sessionTitle ?? watch.targetTitle ?? "";

  const openTag =
    `<session-watch sessionID="${escapeXmlAttr(watch.targetSessionId)}" ` +
    `title="${escapeXmlAttr(title)}" ` +
    `state="${state}">`;

  const metaLines: string[] = [
    `watch_id: ${watch.id}`,
    `event: ${event.type}`,
    `at: ${isoAt}`,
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
      const truncatedNote = content.replyTruncated
        ? " (truncated by OpenChamber)"
        : "";
      bodyHeader = `Reply${truncatedNote}:`;
      bodyContent =
        content.reply.trim().length > 0
          ? sanitizeEmbeddedBody(content.reply)
          : "(no text reply)";
    } else {
      bodyHeader = "Reply:";
      bodyContent = "(transcript unavailable)";
    }
  } else if (event.type === "turn-failed") {
    if (content?.type === "turn-failed") {
      bodyHeader = `Error (${content.error.type}):`;
      bodyContent =
        content.error.message.trim().length > 0
          ? sanitizeEmbeddedBody(content.error.message)
          : "(no error message)";
    } else {
      bodyHeader = "Error:";
      bodyContent = "(turn failed without error details)";
    }
  } else {
    bodyHeader = "Details:";
    bodyContent = `(event: ${event.type})`;
  }

  const headerPrefix = `${openTag}\n${metaLines.join("\n")}\n\n${bodyHeader}\n`;
  const suffix = `\n${WATCH_DELIVERY_CLOSE_TAG}`;
  const maxBodyLength = Math.max(
    0,
    SERVICE_PROMPT_MAX - headerPrefix.length - suffix.length,
  );

  let boundedBody = bodyContent;
  if (boundedBody.length > maxBodyLength) {
    const sliceLimit = Math.max(0, maxBodyLength - TRUNCATION_NOTICE.length);
    boundedBody = `${boundedBody.slice(0, sliceLimit)}${TRUNCATION_NOTICE.slice(0, maxBodyLength - sliceLimit)}`;
  }

  return `${headerPrefix}${boundedBody}${suffix}`;
}
