import { createServer } from "node:http";
import { createApp } from "../../../../src/app.js";

const createMockVercel = ({
  prewarmService,
  streamOptions,
  maxDurationMs = 60_000,
} = {}) => {
  const app = createApp({ prewarmService, streamOptions });
  const state = { requests: 0 };

  const server = createServer((req, res) => {
    state.requests += 1;

    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        if (!res.headersSent) {
          res.statusCode = 504;
        }
        res.end();
      }
    }, maxDurationMs);

    res.on("close", () => clearTimeout(timer));
    app(req, res);
  });

  return {
    state,
    listen: () =>
      new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve(`http://127.0.0.1:${server.address().port}`);
        });
      }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      }),
  };
};

export { createMockVercel };
export default createMockVercel;
