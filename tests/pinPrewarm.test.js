import { EventEmitter } from "node:events";
import { jest } from "@jest/globals";
import { expect, it, describe } from "@jest/globals";
import { createPinHandler } from "../api/pin.js";
import { PrewarmStore } from "../src/prewarm/store.js";

const meta = {
  name: "AIRTHE",
  nameWithOwner: "Diekgbbtt/AIRTHE",
  isPrivate: false,
  isArchived: false,
  isTemplate: false,
  stargazers: { totalCount: 42 },
  description: "A pre-warmed repository",
  primaryLanguage: { color: "#f1e05a", id: "lang-id", name: "JavaScript" },
  forkCount: 7,
  starCount: 42,
};

const commits = { additionsCount: 10, deletionsCount: 5 };

const entry = {
  key: "diekgbbtt/airthe",
  owner: "Diekgbbtt",
  repo: "AIRTHE",
  refreshSeconds: 60,
};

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

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const createService = (store) => ({ store });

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

describe("createPinHandler with a prewarm service", () => {
  it("serves a fresh prewarmed entry from memory", async () => {
    const store = new PrewarmStore({
      entries: [entry],
      fetchRepoMeta: jest.fn().mockResolvedValue(meta),
      fetchRepoCommits: jest.fn().mockResolvedValue(commits),
    });
    await store.refresh(entry.key);

    const handler = createPinHandler({
      prewarmService: createService(store),
    });
    const req = { query: { username: "Diekgbbtt", repo: "AIRTHE" } };
    const res = { setHeader: jest.fn(), send: jest.fn() };

    await handler(req, res);

    expect(res.setHeader).toHaveBeenCalledWith(
      "Cache-Control",
      "public, max-age=60, s-maxage=60, stale-while-revalidate=60",
    );
    expect(res.send).toHaveBeenCalledTimes(1);
    expect(res.send.mock.calls[0][0]).toContain("AIRTHE");
    expect(res.send.mock.calls[0][0]).toContain("commitscoladded");
  });

  it("streams a cold prewarmed entry", async () => {
    const metaDeferred = deferred();
    const commitsDeferred = deferred();
    const store = new PrewarmStore({
      entries: [entry],
      fetchRepoMeta: jest.fn(() => metaDeferred.promise),
      fetchRepoCommits: jest.fn(() => commitsDeferred.promise),
    });
    const handler = createPinHandler({
      prewarmService: createService(store),
      streamOptions: {
        fastPathMs: 10,
        heartbeatMs: 10,
        maxMs: 500,
      },
    });
    const req = { query: { username: "Diekgbbtt", repo: "AIRTHE" } };
    const res = createRes();

    const promise = handler(req, res);
    metaDeferred.resolve(meta);

    await waitFor(() =>
      res.chunks.some((chunk) => chunk.includes("keep-alive")),
    );

    expect(res.flushed).toBe(true);
    expect(res.chunks.join("")).toContain("AIRTHE");
    expect(res.chunks.some((chunk) => chunk.includes("keep-alive"))).toBe(true);

    commitsDeferred.resolve(commits);
    await promise;

    expect(res.chunks.join("")).toContain("commitscoladded");
    expect(res.ended).toBe(true);
  });
});
