import { jest } from "@jest/globals";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, describe, afterEach } from "@jest/globals";
import { createPrewarmService } from "../../src/prewarm/service.js";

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

const logger = () => ({ log: jest.fn(), error: jest.fn() });

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const directories = [];

const tempFile = (content) => {
  const directory = mkdtempSync(join(tmpdir(), "prewarm-service-"));
  directories.push(directory);
  const filePath = join(directory, "warm-repos.jsonl");
  writeFileSync(filePath, content);
  return filePath;
};

afterEach(() => {
  while (directories.length > 0) {
    rmSync(directories.pop(), { recursive: true, force: true });
  }
});

describe("createPrewarmService", () => {
  it("warms every entry on start", async () => {
    const fetchRepoMeta = jest.fn().mockResolvedValue(meta);
    const fetchRepoCommits = jest.fn().mockResolvedValue(commits);
    const service = createPrewarmService({
      entries: [entry],
      fetchRepoMeta,
      fetchRepoCommits,
      tickMs: 100_000,
      logger: logger(),
    });

    service.start();
    await service.whenIdle();

    expect(service.store.get(entry.key)).toStrictEqual({
      ...meta,
      ...commits,
    });
    expect(fetchRepoMeta).toHaveBeenCalledTimes(1);
    expect(fetchRepoCommits).toHaveBeenCalledTimes(1);

    await service.stop();
  });

  it("warms all entries explicitly", async () => {
    const fetchRepoMeta = jest.fn().mockResolvedValue(meta);
    const fetchRepoCommits = jest.fn().mockResolvedValue(commits);
    const service = createPrewarmService({
      entries: [entry],
      fetchRepoMeta,
      fetchRepoCommits,
      tickMs: 100_000,
      logger: logger(),
    });

    await service.warmAll();

    expect(service.store.get(entry.key)).toStrictEqual({
      ...meta,
      ...commits,
    });
    expect(fetchRepoMeta).toHaveBeenCalledTimes(1);
    expect(fetchRepoCommits).toHaveBeenCalledTimes(1);

    await service.stop();
  });

  it("can start without an initial warm", async () => {
    const fetchRepoMeta = jest.fn().mockResolvedValue(meta);
    const fetchRepoCommits = jest.fn().mockResolvedValue(commits);
    const service = createPrewarmService({
      entries: [entry],
      fetchRepoMeta,
      fetchRepoCommits,
      tickMs: 100_000,
      logger: logger(),
    });

    service.start({ warm: false });
    await service.whenIdle();

    expect(fetchRepoMeta).not.toHaveBeenCalled();
    expect(fetchRepoCommits).not.toHaveBeenCalled();

    await service.stop();
  });

  it("refreshes stale entries on a scheduler tick", async () => {
    let currentTime = 1000;
    const fetchRepoMeta = jest.fn().mockResolvedValue(meta);
    const fetchRepoCommits = jest.fn().mockResolvedValue(commits);
    const service = createPrewarmService({
      entries: [entry],
      fetchRepoMeta,
      fetchRepoCommits,
      tickMs: 100_000,
      now: () => currentTime,
      logger: logger(),
    });

    service.start();
    await service.whenIdle();

    currentTime = 1000 + 60_000;
    service.tick();
    await service.whenIdle();

    expect(fetchRepoMeta).toHaveBeenCalledTimes(2);
    expect(fetchRepoCommits).toHaveBeenCalledTimes(2);

    await service.stop();
  });

  it("limits concurrent refreshes", async () => {
    let active = 0;
    let maxActive = 0;
    const fetchRepoMeta = jest.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(20);
      active -= 1;
      return meta;
    });
    const fetchRepoCommits = jest.fn(async () => {
      await delay(20);
      return commits;
    });
    const secondEntry = {
      ...entry,
      key: "owner/other",
      owner: "owner",
      repo: "other",
    };
    const service = createPrewarmService({
      entries: [entry, secondEntry],
      fetchRepoMeta,
      fetchRepoCommits,
      concurrency: 1,
      tickMs: 100_000,
      logger: logger(),
    });

    service.start();
    await service.whenIdle();

    expect(maxActive).toBe(1);

    await service.stop();
  });

  it("normalizes a non-positive concurrency", async () => {
    const previous = process.env.WARM_CONCURRENCY;
    process.env.WARM_CONCURRENCY = "-1";

    try {
      const fetchRepoMeta = jest.fn().mockResolvedValue(meta);
      const fetchRepoCommits = jest.fn().mockResolvedValue(commits);
      const service = createPrewarmService({
        entries: [entry],
        fetchRepoMeta,
        fetchRepoCommits,
        tickMs: 100_000,
        logger: logger(),
      });

      service.start();
      await service.whenIdle();

      expect(fetchRepoMeta).toHaveBeenCalledTimes(1);
      expect(fetchRepoCommits).toHaveBeenCalledTimes(1);

      await service.stop();
    } finally {
      if (previous === undefined) {
        delete process.env.WARM_CONCURRENCY;
      } else {
        process.env.WARM_CONCURRENCY = previous;
      }
    }
  });

  it("waits for active refreshes on stop", async () => {
    const fetchRepoMeta = jest.fn(async () => {
      await delay(20);
      return meta;
    });
    const fetchRepoCommits = jest.fn().mockResolvedValue(commits);
    const service = createPrewarmService({
      entries: [entry],
      fetchRepoMeta,
      fetchRepoCommits,
      tickMs: 100_000,
      logger: logger(),
    });

    service.start();
    await service.stop();

    expect(service.started).toBe(false);
    expect(fetchRepoMeta).toHaveBeenCalledTimes(1);
  });

  it("disables the feature when the config file is missing", () => {
    const testLogger = logger();
    const service = createPrewarmService({
      configPath: join(tmpdir(), "prewarm-missing-config.jsonl"),
      logger: testLogger,
    });

    expect(service.isEnabled()).toBe(false);
    expect(testLogger.log).toHaveBeenCalledTimes(1);
  });

  it("throws for an invalid config file", () => {
    const filePath = tempFile("not json");

    expect(() => createPrewarmService({ configPath: filePath })).toThrow(
      /Invalid JSON/,
    );
  });
});
