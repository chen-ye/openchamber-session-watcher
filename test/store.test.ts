import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { WatchStore } from "../src/store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync("/tmp/opencode/sw-store-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("WatchStore", () => {
  it("persists watches atomically and reloads them across restarts", () => {
    const dir = makeTempDir();
    let tick = 1_000;
    const store1 = new WatchStore({ dataDir: dir, now: () => ++tick });

    const first = store1.upsertWatch({
      callingSessionId: "ses_lead",
      targetSessionId: "ses_worker",
      label: "build check",
      targetTitle: "Worker",
      directory: "/tmp/opencode/repo",
    });
    expect(first.created).toBe(true);
    expect(first.watch.deliveryCount).toBe(0);

    // Idempotent update preserves createdAt, deliveryCount, and afterIdleId
    store1.recordDeliverySuccess(
      first.watch.id,
      "turn-finished",
      "Worker",
      "/tmp/opencode/repo",
      { afterIdleId: "idle_1", lastDeliveredRecordId: "asst_1" },
    );
    const second = store1.upsertWatch({
      callingSessionId: "ses_lead",
      targetSessionId: "ses_worker",
      label: "updated label",
      afterIdleId: "idle_should_not_overwrite",
      unsettledIdleId: "idle_should_not_attach_unsettled",
    });
    expect(second.created).toBe(false);
    expect(second.watch.createdAt).toBe(first.watch.createdAt);
    expect(second.watch.deliveryCount).toBe(1);
    expect(second.watch.label).toBe("updated label");
    expect(second.watch.afterIdleId).toBe("idle_1");
    expect(second.watch.unsettledIdleId).toBeUndefined();
    expect(second.watch.lastDeliveredRecordId).toBe("asst_1");

    // advanceCursor updates afterIdleId without bumping deliveryCount or updatedAt
    const updatedBeforeAdvance = second.watch.updatedAt;
    store1.advanceCursor(first.watch.id, "idle_2_compaction");

    const store2 = new WatchStore({ dataDir: dir });
    const reloaded = store2.listWatches();
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.id).toBe("ses_lead::ses_worker");
    expect(reloaded[0]?.deliveryCount).toBe(1);
    expect(reloaded[0]?.updatedAt).toBe(updatedBeforeAdvance);
    expect(reloaded[0]?.afterIdleId).toBe("idle_2_compaction");
    expect(reloaded[0]?.lastDeliveredRecordId).toBe("asst_1");
    expect(reloaded[0]?.label).toBe("updated label");

    const rawJson = JSON.parse(
      readFileSync(path.join(dir, "watches.json"), "utf8"),
    ) as { version: number };
    expect(rawJson.version).toBe(1);
  });

  it("round-trips onlyUnreported and preserves backward compatibility when omitted", () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "watches.json"),
      JSON.stringify({
        version: 1,
        watches: [
          {
            id: "ses_old::ses_target",
            callingSessionId: "ses_old",
            targetSessionId: "ses_target",
            createdAt: 100,
            updatedAt: 100,
            deliveryCount: 2,
          },
        ],
      }),
      "utf8",
    );

    const store1 = new WatchStore({ dataDir: dir });
    const legacy = store1.getWatch("ses_old::ses_target");
    expect(legacy).not.toBeNull();
    expect(legacy?.onlyUnreported).toBeUndefined();

    const safetyNet = store1.upsertWatch({
      callingSessionId: "ses_parent",
      targetSessionId: "ses_child",
      onlyUnreported: true,
      label: "safety net",
    });
    expect(safetyNet.watch.onlyUnreported).toBe(true);

    // Updating label without specifying onlyUnreported preserves true
    const relabeled = store1.upsertWatch({
      callingSessionId: "ses_parent",
      targetSessionId: "ses_child",
      label: "updated safety net",
    });
    expect(relabeled.watch.onlyUnreported).toBe(true);

    const store2 = new WatchStore({ dataDir: dir });
    expect(
      store2.getWatch("ses_old::ses_target")?.onlyUnreported,
    ).toBeUndefined();
    expect(store2.getWatch("ses_parent::ses_child")?.onlyUnreported).toBe(true);

    // Explicitly passing false overrides true and persists cleanly
    store2.upsertWatch({
      callingSessionId: "ses_parent",
      targetSessionId: "ses_child",
      onlyUnreported: false,
    });
    const store3 = new WatchStore({ dataDir: dir });
    expect(store3.getWatch("ses_parent::ses_child")?.onlyUnreported).toBe(
      false,
    );
  });

  it("rejects self-watch attempts", () => {
    const store = new WatchStore({ dataDir: makeTempDir() });
    expect(() =>
      store.upsertWatch({
        callingSessionId: "ses_same",
        targetSessionId: "ses_same",
      }),
    ).toThrow(/Cannot watch self/);
  });

  it("cleans up watches when either target or calling session is removed", () => {
    const store = new WatchStore({ dataDir: makeTempDir() });
    store.upsertWatch({
      callingSessionId: "ses_lead_1",
      targetSessionId: "ses_worker_1",
    });
    store.upsertWatch({
      callingSessionId: "ses_lead_2",
      targetSessionId: "ses_worker_1",
    });
    store.upsertWatch({
      callingSessionId: "ses_worker_1",
      targetSessionId: "ses_subworker",
    });
    store.upsertWatch({
      callingSessionId: "ses_lead_2",
      targetSessionId: "ses_worker_2",
    });

    const removed = store.removeWatchesForSession("ses_worker_1");
    expect(removed).toHaveLength(3);
    expect(store.listWatches().map((w) => w.id)).toEqual([
      "ses_lead_2::ses_worker_2",
    ]);
  });

  it("recovers cleanly from corrupt watches.json", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "watches.json"), "{not-valid-json", "utf8");
    const store = new WatchStore({ dataDir: dir });
    expect(store.listWatches()).toEqual([]);
  });
});
