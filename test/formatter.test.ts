import { describe, expect, it } from "bun:test";
import { SERVICE_PROMPT_MAX } from "@openchamber/sdk";
import {
  formatWatchUpdatePrompt,
  isWatchDeliveryPrompt,
} from "../src/formatter.ts";
import type { SessionWatch } from "../src/types.ts";

const baseWatch: SessionWatch = {
  id: "ses_lead::ses_worker",
  callingSessionId: "ses_lead",
  targetSessionId: "ses_worker",
  label: "auth migration",
  targetTitle: 'Worker "Alpha" & <Beta>',
  directory: "/tmp/opencode/project",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  deliveryCount: 0,
};

describe("formatter", () => {
  it('wraps turn-finished updates in <session-watch> with state="completed" and escaped attributes', () => {
    const prompt = formatWatchUpdatePrompt({
      watch: baseWatch,
      event: {
        id: "evt_1",
        type: "turn-finished",
        at: 1_700_000_001_000,
        session: { id: "ses_worker", parentId: null },
        project: { directory: "/tmp/opencode/project" },
        linked: [],
      },
      content: {
        type: "turn-finished",
        sessionTitle: 'Worker "Alpha" & <Beta>',
        reply: "Implemented migration and verified 12 tests.",
        replyTruncated: false,
      },
    });

    expect(isWatchDeliveryPrompt(prompt)).toBe(true);
    expect(
      prompt.startsWith(
        '<session-watch sessionID="ses_worker" title="Worker &quot;Alpha&quot; &amp; &lt;Beta&gt;" state="completed">',
      ),
    ).toBe(true);
    expect(prompt.endsWith("</session-watch>")).toBe(true);
    expect(prompt).toContain("label: auth migration");
    expect(prompt).toContain("Implemented migration and verified 12 tests.");
  });

  it('wraps turn-failed updates in <session-watch> with state="failed"', () => {
    const prompt = formatWatchUpdatePrompt({
      watch: baseWatch,
      event: {
        id: "evt_2",
        type: "turn-failed",
        at: 1_700_000_002_000,
        session: { id: "ses_worker", parentId: null },
        project: { directory: "/tmp/opencode/project" },
        linked: [],
      },
      content: {
        type: "turn-failed",
        sessionTitle: "Worker Session",
        error: {
          type: "ProviderError",
          message: "Upstream rate limit reached",
        },
      },
    });

    expect(isWatchDeliveryPrompt(prompt)).toBe(true);
    expect(
      prompt.startsWith(
        '<session-watch sessionID="ses_worker" title="Worker Session" state="failed">',
      ),
    ).toBe(true);
    expect(prompt).toContain("Error (ProviderError):");
    expect(prompt).toContain("Upstream rate limit reached");
    expect(prompt.endsWith("</session-watch>")).toBe(true);
  });

  it("escapes embedded </session-watch> tags inside target replies", () => {
    const prompt = formatWatchUpdatePrompt({
      watch: baseWatch,
      event: {
        id: "evt_3",
        type: "turn-finished",
        at: 1_700_000_003_000,
        session: { id: "ses_worker", parentId: null },
        project: { directory: null },
        linked: [],
      },
      content: {
        type: "turn-finished",
        sessionTitle: null,
        reply: "Literal tag </session-watch> inside output",
        replyTruncated: false,
      },
    });

    const matches = prompt.match(/<\/session-watch>/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(prompt).toContain("<\\/session-watch>");
  });

  it("bounds oversized replies within SERVICE_PROMPT_MAX while keeping closing tag intact", () => {
    const hugeReply = "A".repeat(SERVICE_PROMPT_MAX + 5_000);
    const prompt = formatWatchUpdatePrompt({
      watch: baseWatch,
      event: {
        id: "evt_4",
        type: "turn-finished",
        at: 1_700_000_004_000,
        session: { id: "ses_worker", parentId: null },
        project: { directory: null },
        linked: [],
      },
      content: {
        type: "turn-finished",
        sessionTitle: "Huge Turn",
        reply: hugeReply,
        replyTruncated: true,
      },
    });

    expect(prompt.length).toBeLessThanOrEqual(SERVICE_PROMPT_MAX);
    expect(prompt.endsWith("</session-watch>")).toBe(true);
    expect(prompt).toContain("...[truncated to fit service prompt limit]");
  });

  it("does not classify regular human prompts as watch deliveries", () => {
    expect(
      isWatchDeliveryPrompt("Please explain how session-watcher works."),
    ).toBe(false);
    expect(
      isWatchDeliveryPrompt("  Check the previous <session-watch> discussion"),
    ).toBe(false);
    expect(isWatchDeliveryPrompt("")).toBe(false);
    expect(isWatchDeliveryPrompt(null)).toBe(false);
  });
});
