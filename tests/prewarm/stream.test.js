import { EventEmitter } from "node:events";
import { jest } from "@jest/globals";
import { expect, it, describe } from "@jest/globals";
import { sendStreamedRepoCard } from "../../src/prewarm/stream.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await delay(5);
  }
};

const meta = {
  name: "AIRTHE",
  starCount: 42,
  forkCount: 7,
  primaryLanguage: { name: "JavaScript", color: "#f1e05a" },
};

const data = {
  ...meta,
  additionsCount: 10,
  deletionsCount: 5,
};

const renderParts = (repo) => ({
  prefix: `<svg data-name="${repo.name}">`,
  renderSuffix: (repoData) =>
    `<footer>${repoData.additionsCount}/${repoData.deletionsCount}</footer></svg>`,
});

const renderError = (err) => `<error>${err.message}</error>`;

const createRes = () => {
  const res = new EventEmitter();
  res.headers = {};
  res.chunks = [];
  res.ended = false;
  res.setHeader = (key, value) => {
    res.headers[key] = value;
  };
  res.flushHeaders = () => {
    res.flushed = true;
  };
  res.write = (chunk) => {
    res.chunks.push(chunk);
    return true;
  };
  res.end = () => {
    res.ended = true;
  };
  res.send = (body) => {
    res.body = body;
    res.ended = true;
  };
  return res;
};

const options = (res, overrides = {}) => ({
  res,
  metaPromise: Promise.resolve(meta),
  dataPromise: Promise.resolve(data),
  renderParts,
  renderError,
  fullCacheControl: "full-cache",
  streamCacheControl: "stream-cache",
  errorCacheControl: "error-cache",
  fastPathMs: 20,
  heartbeatMs: 10,
  maxMs: 500,
  logger: { error: jest.fn() },
  ...overrides,
});

describe("sendStreamedRepoCard", () => {
  it("sends the full card when the data is ready", async () => {
    const res = createRes();

    const result = await sendStreamedRepoCard(options(res));

    expect(result).toBe("full");
    expect(res.body).toBe(
      '<svg data-name="AIRTHE"><footer>10/5</footer></svg>',
    );
    expect(res.headers["Cache-Control"]).toBe("full-cache");
    expect(res.flushed).toBeUndefined();
  });

  it("streams the prefix and sends heartbeats while data is pending", async () => {
    const res = createRes();
    let resolveData;
    const dataPromise = new Promise((resolve) => {
      resolveData = resolve;
    });

    const promise = sendStreamedRepoCard(options(res, { dataPromise }));

    await waitFor(() =>
      res.chunks.some((chunk) => chunk.includes("keep-alive")),
    );

    expect(res.flushed).toBe(true);
    expect(res.chunks.join("")).toContain('<svg data-name="AIRTHE">');
    expect(res.chunks.some((chunk) => chunk.includes("keep-alive"))).toBe(true);

    resolveData(data);
    await promise;

    expect(res.chunks.join("")).toContain("<footer>10/5</footer></svg>");
    expect(res.ended).toBe(true);
  });

  it("sends heartbeats before the prefix when metadata is pending", async () => {
    const res = createRes();
    let resolveMeta;
    const metaPromise = new Promise((resolve) => {
      resolveMeta = resolve;
    });

    const promise = sendStreamedRepoCard(
      options(res, {
        metaPromise,
        dataPromise: Promise.resolve(data),
      }),
    );

    await waitFor(() =>
      res.chunks.some((chunk) => chunk.includes("keep-alive")),
    );

    expect(res.chunks.some((chunk) => chunk.includes("keep-alive"))).toBe(true);
    expect(res.chunks.join("")).not.toContain("<svg");

    resolveMeta(meta);
    await promise;

    expect(res.chunks.join("")).toContain('<svg data-name="AIRTHE">');
  });

  it("sends the error SVG when metadata fails", async () => {
    const res = createRes();

    const result = await sendStreamedRepoCard(
      options(res, {
        metaPromise: Promise.reject(new Error("meta failed")),
        dataPromise: Promise.reject(new Error("data failed")),
      }),
    );

    expect(result).toBe("error");
    expect(res.body).toBe("<error>meta failed</error>");
    expect(res.headers["Cache-Control"]).toBe("error-cache");
  });

  it("sends a zero LOC card when data fails before the fast path window", async () => {
    const res = createRes();

    const result = await sendStreamedRepoCard(
      options(res, {
        dataPromise: Promise.reject(new Error("loc failed")),
      }),
    );

    expect(result).toBe("full");
    expect(res.body).toBe('<svg data-name="AIRTHE"><footer>0/0</footer></svg>');
    expect(res.headers["Cache-Control"]).toBe("stream-cache");
    expect(res.flushed).toBeUndefined();
  });

  it("writes an error SVG when metadata times out after the flush", async () => {
    const res = createRes();
    const never = new Promise(() => {});

    const result = await sendStreamedRepoCard(
      options(res, {
        metaPromise: never,
        dataPromise: never,
        fastPathMs: 0,
        heartbeatMs: 10,
        maxMs: 60,
      }),
    );

    expect(result).toBe("streamed");
    expect(res.flushed).toBe(true);
    expect(res.chunks.join("")).toContain(
      "<error>Repository metadata timed out</error>",
    );
    expect(res.ended).toBe(true);
  });

  it("closes with zero LOC when the data fails after the prefix", async () => {
    const res = createRes();
    let rejectData;
    const dataPromise = new Promise((_, reject) => {
      rejectData = reject;
    });

    const promise = sendStreamedRepoCard(options(res, { dataPromise }));

    await waitFor(() =>
      res.chunks.join("").includes('<svg data-name="AIRTHE">'),
    );
    rejectData(new Error("loc failed"));
    await promise;

    expect(res.chunks.join("")).toContain('<svg data-name="AIRTHE">');
    expect(res.chunks.join("")).toContain("<footer>0/0</footer></svg>");
    expect(res.ended).toBe(true);
  });

  it("closes with zero LOC when the data times out", async () => {
    const res = createRes();
    const never = new Promise(() => {});

    await sendStreamedRepoCard(
      options(res, {
        dataPromise: never,
        maxMs: 80,
      }),
    );

    expect(res.chunks.join("")).toContain("<footer>0/0</footer></svg>");
    expect(res.ended).toBe(true);
  });

  it("stops writing when the client disconnects", async () => {
    const res = createRes();
    const never = new Promise(() => {});

    const promise = sendStreamedRepoCard(
      options(res, {
        dataPromise: never,
        maxMs: 100,
      }),
    );

    await waitFor(() => res.flushed === true);
    res.emit("close");
    await promise;

    expect(res.ended).toBe(false);
  });
});
