import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSessionWatcherService } from "../src/watcher-service.ts";

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entry);
  } catch {
    return true;
  }
}

async function main(): Promise<void> {
  const portRaw = process.env.OPENCHAMBER_SERVICE_PORT;
  const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
  const port = portRaw ? Number(portRaw) : NaN;

  if (!Number.isInteger(port) || port <= 0 || !token) {
    console.error(
      "OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required.",
    );
    process.exit(1);
  }

  const service = await createSessionWatcherService({
    env: process.env,
    port,
    token,
  });

  // Reconcile persisted watches with OpenCode asynchronously after /health is listening
  void service.reconcileWithOpenCode().catch(() => {
    // OpenCode reconciliation failure is non-fatal on startup
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void service.close().finally(() => {
      process.exit(signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (isMainEntry()) {
  void main();
}
