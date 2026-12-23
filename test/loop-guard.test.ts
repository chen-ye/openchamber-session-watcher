import { describe, expect, it } from "bun:test";
import {
  classifyTurnRecords,
  createOpenCodeReadClient,
} from "../src/opencode-client.ts";

function requestHref(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe("OpenCode turn-origin classifier", () => {
  it("detects a normal user turn even when OpenChamber attached synthetic context", () => {
    const recordsNewestFirst = [
      { id: "m5", type: "idle", time: { created: 500 } },
      { id: "m4", type: "assistant", time: { created: 400 } },
      {
        id: "m3",
        type: "user",
        text: "Implement feature X",
        time: { created: 300 },
      },
      {
        id: "m2",
        type: "synthetic",
        text: "Attached skill instructions",
        time: { created: 250 },
      },
      { id: "m1", type: "idle", time: { created: 100 } },
      {
        id: "m0",
        type: "user",
        text: '<session-watch sessionID="ses_other" title="" state="completed">\nhi\n</session-watch>',
        time: { created: 50 },
      },
    ];
    expect(classifyTurnRecords(recordsNewestFirst)).toBe("user");
  });

  it("detects a watch-delivery turn and skips past trailing idle/model-switched records", () => {
    const recordsNewestFirst = [
      { id: "m6", type: "model-switched", time: { created: 600 } },
      { id: "m5", type: "idle", time: { created: 500 } },
      { id: "m4", type: "assistant", time: { created: 400 } },
      {
        id: "m3",
        type: "user",
        text: '<session-watch sessionID="ses_worker" title="W" state="completed">\nReply:\ndone\n</session-watch>',
        time: { created: 300 },
      },
      { id: "m2", type: "idle", time: { created: 200 } },
      {
        id: "m1",
        type: "user",
        text: "Earlier real human prompt",
        time: { created: 100 },
      },
    ];
    expect(classifyTurnRecords(recordsNewestFirst)).toBe("watch-delivery");
  });

  it("classifies subagent, handover, session-result, and pr-watch synthetic wakeups as deliverable user turns", () => {
    // Subagent completion after intermediate idle + background compaction (subagent-resumed orchestrator shape)
    const subagentContinuation = [
      {
        id: "idle_3",
        type: "idle",
        outcome: "succeeded",
        time: { created: 900 },
      },
      {
        id: "asst_stop",
        type: "assistant",
        finish: "stop",
        content: [{ type: "text", text: "Completed Backend half." }],
        time: { created: 850 },
      },
      {
        id: "syn_subagent",
        type: "synthetic",
        metadata: {
          source: "subagent",
          childID: "ses_child_explore",
          agent: "Explore",
          state: "completed",
        },
        text: '<subagent sessionID="ses_child_explore" state="completed" description="Explore">\nDone\n</subagent>',
        time: { created: 800 },
      },
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 600 },
      },
      {
        id: "cmp_1",
        type: "compaction",
        metadata: { keepID: "usr_root" },
        time: { created: 590 },
      },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 200 },
      },
      {
        id: "asst_dispatch",
        type: "assistant",
        finish: "stop",
        time: { created: 150 },
      },
      {
        id: "usr_root",
        type: "user",
        metadata: {
          openchamber: { promptedBy: { sessionID: "ses_caller" } },
        },
        text: "Please implement the backend half of the feature.",
        time: { created: 100 },
      },
    ];
    expect(classifyTurnRecords(subagentContinuation)).toBe("user");

    // Lead handover -> child session result chain with no user record (handover-resumed orchestrator shape)
    const handoverToSessionResult = [
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 500 },
      },
      {
        id: "asst_2",
        type: "assistant",
        finish: "stop",
        time: { created: 450 },
      },
      {
        id: "syn_res",
        type: "synthetic",
        metadata: {
          source: "openchamber-session",
          sessionID: "ses_worker",
          state: "completed",
        },
        text: '<openchamber-session sessionID="ses_worker" state="completed" title="Worker">\nDone\n</openchamber-session>',
        time: { created: 400 },
      },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 300 },
      },
      {
        id: "asst_1",
        type: "assistant",
        finish: "stop",
        time: { created: 250 },
      },
      {
        id: "syn_handover",
        type: "synthetic",
        metadata: {
          source: "openchamber-lead-handover",
          sessionID: "ses_handed",
        },
        text: "The user handed you the session ses_handed.",
        time: { created: 200 },
      },
    ];
    expect(classifyTurnRecords(handoverToSessionResult)).toBe("user");

    // Standalone PR-watch wakeup after an earlier <session-watch> turn must still deliver
    const prWatchAfterWatchTurn = [
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 500 },
      },
      {
        id: "asst_2",
        type: "assistant",
        finish: "stop",
        time: { created: 450 },
      },
      {
        id: "syn_pr",
        type: "synthetic",
        metadata: {
          source: "openchamber-pr-watch",
          events: ["checks-passed"],
        },
        text: "<openchamber-pull-request>\nChecks passed\n</openchamber-pull-request>",
        time: { created: 400 },
      },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 200 },
      },
      {
        id: "asst_1",
        type: "assistant",
        finish: "stop",
        time: { created: 150 },
      },
      {
        id: "usr_watch",
        type: "user",
        text: '<session-watch sessionID="ses_other" title="Other" state="completed">\nReply:\nok\n</session-watch>',
        time: { created: 100 },
      },
    ];
    expect(classifyTurnRecords(prWatchAfterWatchTurn)).toBe("user");

    // All remaining OpenChamber standalone external/user synthetic wakeups after an earlier <session-watch> turn
    const priorWatchTail = [
      {
        id: "idle_prev",
        type: "idle",
        outcome: "succeeded",
        time: { created: 200 },
      },
      {
        id: "asst_prev",
        type: "assistant",
        finish: "stop",
        time: { created: 150 },
      },
      {
        id: "usr_watch",
        type: "user",
        text: '<session-watch sessionID="ses_other" title="Other" state="completed">\nReply:\nok\n</session-watch>',
        time: { created: 100 },
      },
    ];

    for (const metadata of [
      { source: "openchamber-lead-handover", sessionID: "ses_handed" },
      {
        source: "openchamber-page-answer",
        callId: "call_1",
        outcome: "answered",
      },
      { source: "openchamber-share-answer", shareId: "sh_1" },
      { source: "openchamber-wait", waitId: "wait_1", outcome: "fired" },
      { openchamberLeadAnswer: { question: "Proceed?", choice: "Yes" } },
      { openchamberUiBlockAnswer: { button: "Approve", values: {} } },
    ]) {
      expect(
        classifyTurnRecords([
          {
            id: "idle_now",
            type: "idle",
            outcome: "succeeded",
            time: { created: 500 },
          },
          {
            id: "asst_now",
            type: "assistant",
            finish: "stop",
            time: { created: 450 },
          },
          {
            id: "syn_wakeup",
            type: "synthetic",
            metadata,
            text: "Standalone external or UI answer wakeup",
            time: { created: 400 },
          },
          ...priorWatchTail,
        ]),
      ).toBe("user");
    }

    // User shell record (`type: "shell"`) and background shell continuation (`metadata.source: "shell"`)
    expect(
      classifyTurnRecords([
        { id: "idle_sh", type: "idle", time: { created: 500 } },
        {
          id: "asst_sh",
          type: "assistant",
          finish: "stop",
          time: { created: 450 },
        },
        { id: "sh_1", type: "shell", text: "bun test", time: { created: 400 } },
        ...priorWatchTail,
      ]),
    ).toBe("user");

    expect(
      classifyTurnRecords([
        { id: "idle_bg", type: "idle", time: { created: 600 } },
        {
          id: "asst_bg",
          type: "assistant",
          finish: "stop",
          time: { created: 550 },
        },
        {
          id: "syn_bg_sh",
          type: "synthetic",
          metadata: { source: "shell", shellID: "sh_bg", state: "completed" },
          text: "<shell>done</shell>",
          time: { created: 500 },
        },
        { id: "idle_mid", type: "idle", time: { created: 350 } },
        {
          id: "asst_init",
          type: "assistant",
          finish: "stop",
          time: { created: 320 },
        },
        {
          id: "usr_init",
          type: "user",
          text: "Run long build",
          time: { created: 300 },
        },
      ]),
    ).toBe("user");
  });

  it("suppresses subagent continuation chains whose root turn was a <session-watch> delivery", () => {
    const recordsNewestFirst = [
      {
        id: "idle_3",
        type: "idle",
        outcome: "succeeded",
        time: { created: 700 },
      },
      {
        id: "asst_2",
        type: "assistant",
        finish: "stop",
        time: { created: 650 },
      },
      {
        id: "syn_sub",
        type: "synthetic",
        metadata: {
          source: "subagent",
          childID: "ses_sub",
          agent: "Explore",
          state: "completed",
        },
        text: '<subagent sessionID="ses_sub" state="completed">\nChecked\n</subagent>',
        time: { created: 600 },
      },
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 500 },
      },
      { id: "cmp_1", type: "compaction", time: { created: 490 } },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 300 },
      },
      {
        id: "asst_1",
        type: "assistant",
        finish: "stop",
        time: { created: 250 },
      },
      {
        id: "usr_watch",
        type: "user",
        text: '<session-watch sessionID="ses_peer" title="Peer" state="completed">\nReply:\ndone\n</session-watch>',
        time: { created: 200 },
      },
      {
        id: "idle_0",
        type: "idle",
        outcome: "succeeded",
        time: { created: 100 },
      },
      {
        id: "usr_human",
        type: "user",
        text: "Old human prompt",
        time: { created: 50 },
      },
    ];
    expect(classifyTurnRecords(recordsNewestFirst)).toBe("watch-delivery");

    // Background shell continuation under a <session-watch> root is also suppressed
    const bgShellUnderWatch = [
      { id: "idle_2", type: "idle", time: { created: 500 } },
      {
        id: "asst_2",
        type: "assistant",
        finish: "stop",
        time: { created: 450 },
      },
      {
        id: "syn_sh",
        type: "synthetic",
        metadata: { source: "shell", shellID: "sh_1", state: "completed" },
        text: "<shell>ok</shell>",
        time: { created: 400 },
      },
      { id: "idle_1", type: "idle", time: { created: 300 } },
      {
        id: "asst_1",
        type: "assistant",
        finish: "stop",
        time: { created: 250 },
      },
      {
        id: "usr_watch",
        type: "user",
        text: '<session-watch sessionID="ses_peer" title="Peer" state="completed">\nReply:\ndone\n</session-watch>',
        time: { created: 200 },
      },
    ];
    expect(classifyTurnRecords(bgShellUnderWatch)).toBe("watch-delivery");
  });

  it("classifies standalone idle compaction and non-resuming context slices as compaction without re-triggering", () => {
    const bareCompaction = [
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 500 },
      },
      {
        id: "cmp_1",
        type: "compaction",
        metadata: { keepID: "u1" },
        time: { created: 490 },
      },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 200 },
      },
      {
        id: "asst_1",
        type: "assistant",
        finish: "stop",
        time: { created: 150 },
      },
      { id: "u1", type: "user", text: "Implement X", time: { created: 100 } },
    ];
    expect(classifyTurnRecords(bareCompaction)).toBe("compaction");

    const compactionWithPinnedContext = [
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 500 },
      },
      {
        id: "syn_ctx",
        type: "synthetic",
        text: "Pinned obligatory context after compaction",
        time: { created: 495 },
      },
      { id: "cmp_1", type: "compaction", time: { created: 490 } },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 200 },
      },
    ];
    expect(
      classifyTurnRecords(compactionWithPinnedContext, {
        eventType: "turn-finished",
      }),
    ).toBe("compaction");

    // Post-idle context-obligatory `synthetic(resume: false)` written AFTER `idle`:
    // 1) After compaction (`[syn_ctx, idle_2, cmp_1, idle_1, ...]`) -> still classifies as "compaction"
    const postIdlePinnedContextAfterCompaction = [
      {
        id: "syn_ctx_after_idle",
        type: "synthetic",
        text: "Pinned obligatory context injected after session.compacted",
        time: { created: 510 },
      },
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 500 },
      },
      { id: "cmp_1", type: "compaction", time: { created: 490 } },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 200 },
      },
      {
        id: "asst_1",
        type: "assistant",
        finish: "stop",
        time: { created: 150 },
      },
      { id: "u1", type: "user", text: "Implement X", time: { created: 100 } },
    ];
    expect(
      classifyTurnRecords(postIdlePinnedContextAfterCompaction, {
        eventType: "turn-finished",
      }),
    ).toBe("compaction");

    // 2) Post-idle `synthetic(resume: false)` or `system` record written right after a real turn's `idle_1`:
    // must NOT collapse the completed user turn to "empty"!
    const postIdleContextAfterUserTurn = [
      {
        id: "sys_after_idle",
        type: "system",
        text: "Updated session instructions",
        time: { created: 320 },
      },
      {
        id: "syn_after_idle",
        type: "synthetic",
        text: "Goal intro note (resume: false)",
        time: { created: 310 },
      },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 300 },
      },
      {
        id: "asst_1",
        type: "assistant",
        finish: "stop",
        time: { created: 200 },
      },
      { id: "u1", type: "user", text: "Ship release", time: { created: 100 } },
    ];
    expect(
      classifyTurnRecords(postIdleContextAfterUserTurn, {
        eventType: "turn-finished",
      }),
    ).toBe("user");

    // On turn-failed, a synthetic wakeup that failed before producing an assistant record still delivers
    const failedSyntheticBeforeAssistant = [
      {
        id: "syn_sub",
        type: "synthetic",
        metadata: { source: "subagent", state: "completed" },
        text: '<subagent sessionID="ses_sub" state="completed">\nDone\n</subagent>',
        time: { created: 300 },
      },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 200 },
      },
      { id: "u1", type: "user", text: "Run task", time: { created: 100 } },
    ];
    expect(
      classifyTurnRecords(failedSyntheticBeforeAssistant, {
        eventType: "turn-failed",
      }),
    ).toBe("user");
  });

  it("detects a synthetic <session-watch> delivery turn as watch-delivery", () => {
    const recordsNewestFirst = [
      { id: "m4", type: "idle", time: { created: 400 } },
      { id: "m3", type: "assistant", time: { created: 300 } },
      {
        id: "m2",
        type: "synthetic",
        text: '<session-watch sessionID="ses_worker" title="W" state="completed">\nReply:\ndone\n</session-watch>',
        description: "Session watch: W",
        time: { created: 200 },
      },
      { id: "m1", type: "idle", time: { created: 100 } },
    ];
    expect(classifyTurnRecords(recordsNewestFirst)).toBe("watch-delivery");
  });

  it("paginates across >50 assistant messages to find the true turn origin", async () => {
    const page1 = Array.from({ length: 50 }, (_, idx) => ({
      id: `a_${50 - idx}`,
      type: "assistant",
      time: { created: 1_000 - idx },
    }));
    const page2 = [
      { id: "a_0", type: "assistant", time: { created: 940 } },
      {
        id: "u_watch",
        type: "user",
        text: '<session-watch sessionID="ses_w" title="" state="completed">\nok\n</session-watch>',
        time: { created: 930 },
      },
      { id: "prev_idle", type: "idle", time: { created: 900 } },
    ];

    const requests: string[] = [];
    const client = createOpenCodeReadClient({
      opencodeUrl: "http://127.0.0.1:4999",
      token: "tok",
      fetchImpl: async (url: string | URL | Request) => {
        const href = requestHref(url);
        requests.push(href);
        const query = new URL(href).searchParams;
        if (query.get("cursor") === "p2") {
          return new Response(
            JSON.stringify({ data: page2, cursor: { next: null } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ data: page1, cursor: { next: "p2" } }),
          { status: 200 },
        );
      },
    });

    const origin = await client.classifyLatestTurn("ses_long");
    expect(origin).toBe("watch-delivery");
    expect(requests).toHaveLength(2);
  });

  it("paginates across prior idle boundaries for subagent continuations and returns unavailable instead of empty on >600-record ceiling", async () => {
    // Page 1 ends right at the intermediate idle boundary of a subagent continuation;
    // client must keep paginating into Page 2 to verify the root user prompt.
    const page1 = [
      { id: "idle_final", type: "idle", time: { created: 2_000 } },
      ...Array.from({ length: 47 }, (_, idx) => ({
        id: `a_${47 - idx}`,
        type: "assistant",
        finish: idx === 0 ? "stop" : "tool-calls",
        time: { created: 1_900 - idx },
      })),
      {
        id: "syn_sub",
        type: "synthetic",
        metadata: { source: "subagent", state: "completed" },
        text: '<subagent sessionID="ses_sub" state="completed">\nok\n</subagent>',
        time: { created: 1_400 },
      },
      { id: "idle_mid", type: "idle", time: { created: 1_300 } },
    ];
    const page2 = [
      {
        id: "a_init",
        type: "assistant",
        finish: "stop",
        time: { created: 1_200 },
      },
      {
        id: "u_root",
        type: "user",
        text: "Build mission bundle",
        time: { created: 1_100 },
      },
    ];

    let calls = 0;
    const subagentClient = createOpenCodeReadClient({
      opencodeUrl: "http://127.0.0.1:4999",
      token: "tok",
      fetchImpl: async (url: string | URL | Request) => {
        calls += 1;
        const query = new URL(requestHref(url)).searchParams;
        if (query.get("cursor") === "p2") {
          return new Response(
            JSON.stringify({ data: page2, cursor: { next: null } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ data: page1, cursor: { next: "p2" } }),
          { status: 200 },
        );
      },
    });
    expect(await subagentClient.classifyLatestTurn("ses_sub_chain")).toBe(
      "user",
    );
    expect(calls).toBe(2);

    // If a massive turn exceeds MAX_MESSAGE_PAGES (12 * 50 = 600 assistant steps),
    // return "unavailable" rather than falsely dropping as "empty".
    let ceilingCalls = 0;
    const ceilingClient = createOpenCodeReadClient({
      opencodeUrl: "http://127.0.0.1:4999",
      token: "tok",
      fetchImpl: async () => {
        ceilingCalls += 1;
        const fullAssistantPage = Array.from({ length: 50 }, (_, idx) => ({
          id: `step_${ceilingCalls}_${idx}`,
          type: "assistant",
          finish: "tool-calls",
          time: { created: 10_000 - ceilingCalls * 50 - idx },
        }));
        return new Response(
          JSON.stringify({
            data: fullAssistantPage,
            cursor: { next: `c_${ceilingCalls + 1}` },
          }),
          { status: 200 },
        );
      },
    });
    expect(await ceilingClient.classifyLatestTurn("ses_huge")).toBe(
      "unavailable",
    );
    expect(ceilingCalls).toBe(12);

    // Short page (< 50 items) with a valid cursor.next must continue paginating
    // rather than prematurely treating the transcript as complete ("user").
    let shortPageCalls = 0;
    const shortPageClient = createOpenCodeReadClient({
      opencodeUrl: "http://127.0.0.1:4999",
      token: "tok",
      fetchImpl: async (url: string | URL | Request) => {
        shortPageCalls += 1;
        const query = new URL(requestHref(url)).searchParams;
        if (query.get("cursor") === "short_p2") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "a_w",
                  type: "assistant",
                  finish: "stop",
                  time: { created: 200 },
                },
                {
                  id: "u_w",
                  type: "user",
                  text: '<session-watch sessionID="ses_peer" title="P" state="completed">\nhi\n</session-watch>',
                  time: { created: 100 },
                },
              ],
              cursor: { next: null },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: [
              { id: "idle_done", type: "idle", time: { created: 500 } },
              {
                id: "a_sub",
                type: "assistant",
                finish: "stop",
                time: { created: 450 },
              },
              {
                id: "syn_sub",
                type: "synthetic",
                metadata: { source: "subagent", state: "completed" },
                text: "<subagent>done</subagent>",
                time: { created: 400 },
              },
              { id: "idle_mid", type: "idle", time: { created: 300 } },
            ],
            cursor: { next: "short_p2" },
          }),
          { status: 200 },
        );
      },
    });
    expect(await shortPageClient.classifyLatestTurn("ses_short_page")).toBe(
      "watch-delivery",
    );
    expect(shortPageCalls).toBe(2);
  });

  it("reads session archive state and 404 from OpenCode session endpoint", async () => {
    const client = createOpenCodeReadClient({
      opencodeUrl: "http://127.0.0.1:4999",
      token: "tok",
      fetchImpl: async (url: string | URL | Request) => {
        const href = requestHref(url);
        if (href.endsWith("/ses_missing")) {
          return new Response("{}", { status: 404 });
        }
        if (href.endsWith("/ses_archived")) {
          return new Response(
            JSON.stringify({
              data: {
                id: "ses_archived",
                title: "Old",
                time: { archived: 1700000000 },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              id: "ses_live",
              title: "Live Task",
              location: { directory: "/tmp/opencode/proj" },
              time: {},
            },
          }),
          { status: 200 },
        );
      },
    });

    expect(await client.getSession("ses_missing")).toEqual({
      status: "not-found",
    });
    const archived = await client.getSession("ses_archived");
    expect(archived.status).toBe("found");
    if (archived.status === "found") {
      expect(archived.session.archived).toBe(true);
    }
    const live = await client.getSession("ses_live");
    expect(live).toEqual({
      status: "found",
      session: {
        id: "ses_live",
        title: "Live Task",
        directory: "/tmp/opencode/proj",
        parentId: null,
        archived: false,
      },
    });
  });

  it("detects completed openchamber_report calls in OpenCode v2 content[] and v1 parts[] strictly within the current turn slice", async () => {
    const makeClient = (records: ReadonlyArray<Record<string, unknown>>) =>
      createOpenCodeReadClient({
        opencodeUrl: "http://127.0.0.1:4999",
        token: "tok",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ data: records, cursor: { next: null } }),
            {
              status: 200,
            },
          ),
      });

    // OpenCode v2 shape: content[] with name === "openchamber_report" and state.status === "completed"
    const v2Reported = await makeClient([
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 300 },
      },
      {
        id: "asst_2",
        type: "assistant",
        content: [
          {
            type: "tool",
            id: "call_r1",
            name: "openchamber_report",
            state: { status: "completed", input: { action: "report.send" } },
          },
        ],
        time: { created: 200 },
      },
      { id: "usr_2", type: "user", text: "Do task", time: { created: 100 } },
    ]).inspectLatestTurn("ses_v2");
    expect(v2Reported.reportedViaOpenChamber).toBe(true);

    // OpenCode v1 shape: parts[] with tool === "openchamber_report" and state.status === "completed"
    const v1Reported = await makeClient([
      {
        id: "idle_v1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 300 },
      },
      {
        id: "asst_v1",
        type: "assistant",
        parts: [
          {
            type: "tool",
            tool: "openchamber_report",
            state: { status: "completed" },
          },
        ],
        time: { created: 200 },
      },
      { id: "usr_v1", type: "user", text: "Do task", time: { created: 100 } },
    ]).inspectLatestTurn("ses_v1");
    expect(v1Reported.reportedViaOpenChamber).toBe(true);

    // Error / running openchamber_report calls must NOT count as reported
    const erroredReport = await makeClient([
      {
        id: "idle_e",
        type: "idle",
        outcome: "succeeded",
        time: { created: 300 },
      },
      {
        id: "asst_e",
        type: "assistant",
        content: [
          {
            type: "tool",
            id: "call_err",
            name: "openchamber_report",
            state: { status: "error", input: { action: "report.send" } },
          },
          {
            type: "tool",
            id: "call_run",
            name: "openchamber_report",
            state: { status: "running", input: { action: "report.send" } },
          },
        ],
        time: { created: 200 },
      },
      { id: "usr_e", type: "user", text: "Do task", time: { created: 100 } },
    ]).inspectLatestTurn("ses_err");
    expect(erroredReport.reportedViaOpenChamber).toBe(false);

    // Earlier slice's completed openchamber_report must NOT bleed into a later continuation slice
    const subagentWithoutReport = await makeClient([
      {
        id: "idle_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 500 },
      },
      {
        id: "asst_2",
        type: "assistant",
        content: [{ type: "text", text: "Forgot to report after subagent" }],
        time: { created: 450 },
      },
      {
        id: "syn_sub",
        type: "synthetic",
        metadata: { source: "subagent", state: "completed" },
        text: "<subagent>done</subagent>",
        time: { created: 400 },
      },
      {
        id: "idle_1",
        type: "idle",
        outcome: "succeeded",
        time: { created: 300 },
      },
      {
        id: "asst_1",
        type: "assistant",
        content: [
          {
            type: "tool",
            id: "call_wait",
            name: "openchamber_report",
            state: {
              status: "completed",
              input: { parameters: { state: "waiting" } },
            },
          },
        ],
        time: { created: 200 },
      },
      { id: "usr_1", type: "user", text: "Start work", time: { created: 100 } },
    ]).listCompletedTurnsAfter("ses_cont", { sinceTimestamp: 0 });
    expect(subagentWithoutReport?.turns).toHaveLength(2);
    expect(subagentWithoutReport?.turns[0]?.idleId).toBe("idle_1");
    expect(subagentWithoutReport?.turns[0]?.reportedViaOpenChamber).toBe(true);
    expect(subagentWithoutReport?.turns[1]?.idleId).toBe("idle_2");
    expect(subagentWithoutReport?.turns[1]?.reportedViaOpenChamber).toBe(false);
  });
});
