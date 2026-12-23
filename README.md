# Session Watcher extension for OpenChamber

Watches external/unowned OpenCode sessions (such as user-created, peer lead, or detached sessions) and pushes continuous turn-completion and turn-failure updates to a watching session via OpenChamber `contributes.sessionEvents` (`turn-finished`, `turn-failed`, `session-archived`, `session-deleted`, `content: true`) and `contributes.sessionControl` (`sessions.send`).

## Setup

### 1. Build (if developing locally)

```bash
bun install
bun run verify
```

### 2. Enable in OpenChamber

1. Open **Settings → Extensions** in OpenChamber and add the `session-watcher` extension directory (or select **Add folder**).
2. Approve the requested permissions:
   - **Service** (`keepRunning: true`)
   - **OpenCode read-only access** (`provides: ["opencode"]`)
   - **Session transcript & events** (`sessionEvents` with `content: true`)
   - **Session control** (`sessionControl` to push updates via `sessions.send`)
   - **OpenCode plugin** (`session_watch` agent tool)
3. Enable the extension. If OpenChamber indicates the OpenCode plugin requires a restart, restart OpenCode so the `session_watch` tool becomes available in sessions.

## Using Session Watcher

### `session_watch` OpenCode tool

Agents in any OpenCode session can manage watches directly using `session_watch` (the calling session's `sessionID` is inferred automatically from tool execution context).

> **When to use `session_watch`:** Keep `onlyUnreported: false` (default) for external/unowned sessions (user-created sessions, peer lead sessions, or detached sessions across workspaces), or when monitoring multi-turn/async sessions via `session.send` or `session.fork` where `returnResult: true` (without `ownWork: true`) only notifies once on the first—possibly intermediate—idle. Pass `onlyUnreported: true` when attaching `session_watch` strictly as an unreported-idle safety net for an `ownWork: true` child (especially after a mid-run `session.send`), suppressing `turn-finished` pushes for turns that completed `openchamber_report` while still delivering unreported finishes and `turn-failed` events.

- **Start watching a session** (returns `targetStatus`: `"busy" | "waiting" | "idle"` and a `note` indicating whether the target is actively running or already idle):
  ```json
  { "action": "start", "targetSessionId": "ses_worker123", "label": "API migration" }
  ```
- **Start an unreported-idle safety-net watch for an `ownWork: true` child**:
  ```json
  { "action": "start", "targetSessionId": "ses_child123", "label": "Worker safety net", "onlyUnreported": true }
  ```
- **List active watches for this session**:
  ```json
  { "action": "list" }
  ```
- **Stop watching a session**:
  ```json
  { "action": "stop", "targetSessionId": "ses_worker123" }
  ```

### Update payload format

Whenever a watched target session finishes or fails a non-watch turn, the watching session receives a structured push message via `sessions.send`:

```xml
<session-watch sessionID="ses_worker123" title="Worker Session" state="completed">
watch_id: ses_lead::ses_worker123
event: turn-finished
at: 2026-11-22T19:30:00.000Z
label: API migration

Reply:
...target turn reply...
</session-watch>
```

### Work Status section

The **Session Watcher** section in Work Status shows active watch count, each `target → watcher` pair with delivery count, recent activity/skips, and a two-click **Stop** button.

## Loop Prevention & Cleanup Guarantees

- **Self-watch rejection**: `callingSessionId === targetSessionId` is rejected at registration and skipped at dispatch.
- **Watch-delivery & compaction suppression**: Before notifying watchers on `turn-finished` or `turn-failed`, the service inspects the target session's turn records via OpenCode's read-only `/api/session/:id/message` endpoint (walking backward across subagent/child continuation slices and intermediate compactions to the root turn trigger). Turns rooted at `<session-watch ...>` watch-delivery prompts and non-assistant `compaction` housekeeping slices are suppressed to prevent recursive or mutual-watch infinite loops and duplicate compaction notifications, while turns resumed by `subagent`, `openchamber-session`, `openchamber-lead-handover`, `openchamber-pr-watch`, `openchamber-wait`, `openchamber-page-answer`, `openchamber-share-answer`, interactive UI block / Lead answers, or `shell` completions are delivered normally. An in-memory pending-delivery counter provides fallback protection when OpenCode read access is unavailable.
- **Unreported-idle safety net (`onlyUnreported: true`)**: When enabled on a watch, `turn-finished` deliveries (both live events and reconciliation catch-up) are suppressed and `afterIdleId` advances whenever an assistant message inside the completed turn slice contains a completed `openchamber_report` tool call (`content[].type === "tool"` with `name === "openchamber_report"` in OpenCode v2, or `parts[].type === "tool"` with `tool === "openchamber_report"` in OpenCode v1, and `state.status === "completed"`). Earlier turns do not suppress later unreported turns, and `turn-failed` or errored/missing `openchamber_report` turns are still delivered.
- **User form protection**: If the watching session is currently in `waiting` state (waiting on a user permission or form), updates are queued in memory and flushed once the session leaves `waiting`.
- **Automatic cleanup & `afterIdleId` cursor catch-up**: Subscribes to `session-archived` and `session-deleted` to remove watches when either session ends, and persists each watch's `afterIdleId` cursor in `OPENCHAMBER_SERVICE_DATA_DIR/watches.json`. On service startup and periodic OpenCode reconciliation, `session-watcher` catches up on any completed turns missed across restarts, rebuilds, or stranded subagents that exited without resuming their parent session.

## Development

```bash
bun run typecheck
bun run lint
bun run build
bun run check
bun test
bun run verify
```
