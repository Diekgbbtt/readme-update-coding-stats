import "dotenv/config";
import { createApp } from "./src/app.js";
import { createPrewarmService } from "./src/prewarm/service.js";

const prewarmService = createPrewarmService();
const warmStartedAt = Date.now();
await prewarmService.warmAll();

if (prewarmService.isEnabled()) {
  console.log(
    `[prewarm] bootstrap finished for ${
      prewarmService.store.list().length
    } configured repositories in ${Date.now() - warmStartedAt}ms`,
  );
}

prewarmService.start({ warm: false });

const app = createApp({ prewarmService });
const port = process.env.port || 9000;
const host = process.env.host || "0.0.0.0";
const server = app.listen(port, host);

let shuttingDown = false;

const shutdown = async () => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await prewarmService.stop();
  server.close(() => process.exit(0));
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
