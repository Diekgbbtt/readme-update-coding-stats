import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const createMockCamo = ({
  inactivityTimeoutMs = 4000,
  totalTimeoutMs = 60_000,
} = {}) => {
  const fetchCard = (url) =>
    new Promise((resolve) => {
      const parsed = new URL(url);
      const transport =
        parsed.protocol === "https:" ? httpsRequest : httpRequest;
      const startedAt = Date.now();
      const chunks = [];
      let firstByteMs;
      let settled = false;
      let totalTimer;

      const body = () => chunks.map((chunk) => chunk.body).join("");

      const finish = (result) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(totalTimer);
        resolve(result);
      };

      const req = transport(parsed, (res) => {
        firstByteMs = Date.now() - startedAt;
        const contentType = res.headers["content-type"] || "";

        if (!contentType.includes("image/svg+xml")) {
          res.resume();
          finish({
            status: 400,
            error: "invalid content type",
            contentType,
            headers: res.headers,
            body: body(),
            chunks,
            firstByteMs,
            totalMs: Date.now() - startedAt,
          });
          return;
        }

        res.on("data", (chunk) => {
          chunks.push({
            at: Date.now() - startedAt,
            body: chunk.toString("utf8"),
          });
        });

        res.on("end", () => {
          finish({
            status: res.statusCode,
            headers: res.headers,
            body: body(),
            chunks,
            firstByteMs,
            totalMs: Date.now() - startedAt,
          });
        });

        res.on("error", (err) => {
          finish({
            status: 0,
            error: err.message,
            headers: res.headers,
            body: body(),
            chunks,
            firstByteMs,
            totalMs: Date.now() - startedAt,
          });
        });
      });

      req.setTimeout(inactivityTimeoutMs, () => {
        finish({
          status: 504,
          error: "inactivity timeout",
          headers: {},
          body: body(),
          chunks,
          firstByteMs,
          totalMs: Date.now() - startedAt,
        });
        req.destroy();
      });

      req.on("error", (err) => {
        finish({
          status: 0,
          error: err.message,
          headers: {},
          body: body(),
          chunks,
          firstByteMs,
          totalMs: Date.now() - startedAt,
        });
      });

      totalTimer = setTimeout(() => {
        finish({
          status: 504,
          error: "total timeout",
          headers: {},
          body: body(),
          chunks,
          firstByteMs,
          totalMs: Date.now() - startedAt,
        });
        req.destroy();
      }, totalTimeoutMs);

      req.end();
    });

  return { fetchCard };
};

export { createMockCamo };
export default createMockCamo;
