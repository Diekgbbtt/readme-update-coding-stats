import { jest } from "@jest/globals";
import { expect, it, describe } from "@jest/globals";
import { PrewarmStore } from "../../src/prewarm/store.js";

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

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const createStore = (overrides = {}) => {
  const fetchRepoMeta = jest.fn().mockResolvedValue(meta);
  const fetchRepoCommits = jest.fn().mockResolvedValue(commits);
  const logger = { log: jest.fn(), error: jest.fn() };
  let currentTime = 1000;

  const store = new PrewarmStore({
    entries: [entry],
    fetchRepoMeta,
    fetchRepoCommits,
    logger,
    now: () => currentTime,
    ...overrides,
  });

  return {
    store,
    fetchRepoMeta,
    fetchRepoCommits,
    logger,
    setNow: (value) => {
      currentTime = value;
    },
  };
};

describe("PrewarmStore", () => {
  it("deduplicates concurrent warm calls", async () => {
    const metaDeferred = deferred();
    const commitsDeferred = deferred();
    const fetchRepoMeta = jest.fn(() => metaDeferred.promise);
    const fetchRepoCommits = jest.fn(() => commitsDeferred.promise);
    const { store } = createStore({ fetchRepoMeta, fetchRepoCommits });

    const first = store.warm(entry.key);
    const second = store.warm(entry.key);

    expect(first).toBe(second);

    metaDeferred.resolve(meta);
    commitsDeferred.resolve(commits);

    await expect(first).resolves.toStrictEqual({ ...meta, ...commits });
    expect(fetchRepoMeta).toHaveBeenCalledTimes(1);
    expect(fetchRepoCommits).toHaveBeenCalledTimes(1);
  });

  it("resolves metadata before the LOC fetch finishes", async () => {
    const metaDeferred = deferred();
    const commitsDeferred = deferred();
    const { store } = createStore({
      fetchRepoMeta: jest.fn(() => metaDeferred.promise),
      fetchRepoCommits: jest.fn(() => commitsDeferred.promise),
    });

    const metaPromise = store.warmMeta(entry.key);
    const dataPromise = store.getEntry(entry.key).dataPromise;

    metaDeferred.resolve(meta);

    await expect(metaPromise).resolves.toStrictEqual(meta);
    expect(store.get(entry.key)).toBeUndefined();

    commitsDeferred.resolve(commits);
    await expect(dataPromise).resolves.toStrictEqual({ ...meta, ...commits });
  });

  it("returns fresh data without marking it stale", async () => {
    const { store } = createStore();
    await store.refresh(entry.key);

    const onStale = jest.fn();
    store.onStale = onStale;

    expect(store.get(entry.key)).toStrictEqual({ ...meta, ...commits });
    expect(onStale).not.toHaveBeenCalled();
  });

  it("marks stale data and triggers a background refresh", async () => {
    const { store, setNow } = createStore();
    await store.refresh(entry.key);

    const onStale = jest.fn();
    store.onStale = onStale;
    setNow(1000 + 60_000);

    expect(store.get(entry.key)).toStrictEqual({ ...meta, ...commits });
    expect(onStale).toHaveBeenCalledWith(entry.key);
  });

  it("keeps old data and backs off after a failed refresh", async () => {
    const failureEntry = { ...entry, refreshSeconds: 300 };
    const { store, logger, setNow } = createStore({
      entries: [failureEntry],
    });
    await store.refresh(entry.key);

    store.fetchRepoMeta = jest.fn().mockRejectedValue(new Error("boom"));
    store.fetchRepoCommits = jest.fn().mockResolvedValue(commits);
    setNow(301_000);

    await expect(store.refresh(entry.key)).rejects.toThrow("boom");

    const stored = store.getEntry(entry.key);
    expect(stored.data).toStrictEqual({ ...meta, ...commits });
    expect(stored.consecutiveFailures).toBe(1);
    expect(stored.nextRefreshAt).toBe(361_000);
    expect(logger.error).toHaveBeenCalledTimes(1);

    setNow(361_000);
    await expect(store.refresh(entry.key)).rejects.toThrow("boom");

    expect(stored.consecutiveFailures).toBe(2);
    expect(stored.nextRefreshAt).toBe(481_000);
  });

  it("records the fetch time and next refresh time after success", async () => {
    const { store, setNow } = createStore();
    setNow(5000);

    await store.refresh(entry.key);

    const stored = store.getEntry(entry.key);
    expect(stored.fetchedAt).toBe(5000);
    expect(stored.nextRefreshAt).toBe(65_000);
    expect(stored.lastError).toBeUndefined();
  });

  it("rejects an unknown repository key", async () => {
    const { store } = createStore();

    await expect(store.warm("unknown/repo")).rejects.toThrow(
      "Unknown pre-warmed repository",
    );
  });
});
