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

  it("awaits a cold prewarmed entry", async () => {
    const metaDeferred = deferred();
    const commitsDeferred = deferred();
    const store = new PrewarmStore({
      entries: [entry],
      fetchRepoMeta: jest.fn(() => metaDeferred.promise),
      fetchRepoCommits: jest.fn(() => commitsDeferred.promise),
    });
    const handler = createPinHandler({
      prewarmService: createService(store),
    });
    const req = { query: { username: "Diekgbbtt", repo: "AIRTHE" } };
    const res = { setHeader: jest.fn(), send: jest.fn() };

    const promise = handler(req, res);
    await delay(0);
    expect(res.send).not.toHaveBeenCalled();

    metaDeferred.resolve(meta);
    commitsDeferred.resolve(commits);
    await promise;

    expect(res.send).toHaveBeenCalledTimes(1);
    expect(res.send.mock.calls[0][0]).toContain("AIRTHE");
    expect(res.send.mock.calls[0][0]).toContain("commitscoladded");
    expect(res.setHeader).toHaveBeenCalledWith(
      "Cache-Control",
      "public, max-age=60, s-maxage=60, stale-while-revalidate=60",
    );
  });

  it("returns an error card when a cold fetch fails", async () => {
    const store = new PrewarmStore({
      entries: [entry],
      fetchRepoMeta: jest.fn().mockRejectedValue(new Error("meta failed")),
      fetchRepoCommits: jest.fn().mockResolvedValue(commits),
      logger: { log: jest.fn(), error: jest.fn() },
    });
    const handler = createPinHandler({
      prewarmService: createService(store),
    });
    const req = { query: { username: "Diekgbbtt", repo: "AIRTHE" } };
    const res = { setHeader: jest.fn(), send: jest.fn() };

    await handler(req, res);

    expect(res.send).toHaveBeenCalledTimes(1);
    expect(res.send.mock.calls[0][0]).toContain("Something went wrong");
    expect(res.setHeader).toHaveBeenCalledWith(
      "Cache-Control",
      expect.stringContaining("s-maxage="),
    );
  });
});
