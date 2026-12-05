# Pre-warmed Repositories Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep selected GitHub repositories warm in memory, refresh each on its own schedule, and stream repo card SVG responses so GitHub Camo does not time out.

**Architecture:** A JSONL config loader feeds an in-memory store.
The store deduplicates metadata and LOC fetches per repository.
A service schedules full refreshes and enforces concurrency.
The `/pin` handler serves fresh entries from memory.
For a cold configured entry, the handler streams the SVG prefix after metadata, sends heartbeat comments, and appends the LOC footer.
Non-configured repositories keep the existing on-demand path.

**Tech Stack:** Node.js 22, ESM, Express 5, Axios, Jest 29, Node HTTP servers for the E2E harness.

---

## File Structure

New files:

- `src/prewarm/config.js`: parse and load the JSONL configuration.
- `src/prewarm/store.js`: in-memory entries, freshness, in-flight deduplication, backoff.
- `src/prewarm/service.js`: bootstrap, scheduler, queue, concurrency, shutdown.
- `src/prewarm/stream.js`: full response fast path, streaming writer, heartbeat, error close.
- `src/app.js`: Express app factory for tests and the server entry point.
- `config/warm-repos.jsonl`: example configuration.
- `docs/prewarm.md`: schema, environment variables, cache and streaming behavior.
- `tests/prewarm/config.test.js`: config unit tests.
- `tests/prewarm/store.test.js`: store unit tests.
- `tests/prewarm/service.test.js`: service unit tests.
- `tests/prewarm/stream.test.js`: stream unit tests.
- `tests/renderRepoCardParts.test.js`: render split tests.
- `tests/fetchRepoParts.test.js`: fetcher split tests.
- `tests/e2e/prewarm/harness/github.js`: mock GitHub GraphQL server.
- `tests/e2e/prewarm/harness/camo.js`: mock Camo proxy.
- `tests/e2e/prewarm/harness/vercel.js`: mock Vercel function server.
- `tests/e2e/prewarm/harness/setup.js`: E2E environment setup.
- `tests/e2e/prewarm/prewarm.e2e.test.js`: production-like scenarios.
- `jest.prewarm.config.js`: E2E Jest config.

Modified files:

- `src/common/utils.js`: `GITHUB_GRAPHQL_URL` override and extra Axios config.
- `src/fetchers/repo.js`: export `fetchRepoMeta` and `fetchRepoCommits`, add `AbortSignal` support.
- `src/common/Card.js`: add `renderParts`.
- `src/cards/repo.js`: add `renderRepoCardParts`.
- `api/pin.js`: add `createPinHandler`, use the store for configured entries, keep the old path for other entries.
- `express.js`: start the service, use `createApp`, add graceful shutdown.
- `vercel.json`: set `maxDuration` to 60 and include the config directory.
- `package.json`: add `test:prewarm`.

---

## Task 1: JSONL Configuration Loader

**Files:**

- Create: `src/prewarm/config.js`
- Test: `tests/prewarm/config.test.js`

- [ ] **Step 1: Write the failing test**

```js
// tests/prewarm/config.test.js
import { jest } from "@jest/globals";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, describe, afterEach } from "@jest/globals";
import { loadWarmRepos, parseWarmRepos } from "../../src/prewarm/config.js";

const directories = [];

const tempFile = (content) => {
  const directory = mkdtempSync(join(tmpdir(), "prewarm-config-"));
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

describe("parseWarmRepos", () => {
  it("parses valid rows and ignores blank lines", () => {
    const entries = parseWarmRepos(`
      {"repo":"Diekgbbtt/AIRTHE","refresh_seconds":21600}

      {"repo":"Diekgbbtt/readme-update-coding-stats","refresh_seconds":86400}
    `);

    expect(entries).toStrictEqual([
      {
        key: "diekgbbtt/airthe",
        owner: "Diekgbbtt",
        repo: "AIRTHE",
        refreshSeconds: 21600,
      },
      {
        key: "diekgbbtt/readme-update-coding-stats",
        owner: "Diekgbbtt",
        repo: "readme-update-coding-stats",
        refreshSeconds: 86400,
      },
    ]);
  });

  it("rejects invalid JSON with the line number", () => {
    expect(() => parseWarmRepos(`{"repo":"owner/repo"`)).toThrow(
      /Invalid JSON on line 1/,
    );
  });

  it("rejects a missing repo", () => {
    expect(() => parseWarmRepos(`{"refresh_seconds":60}`)).toThrow(
      /Line 1: "repo" must be a string in owner\/name format/,
    );
  });

  it("rejects a repo without an owner", () => {
    expect(() =>
      parseWarmRepos(`{"repo":"repo","refresh_seconds":60}`),
    ).toThrow(/Line 1: "repo" must be a string in owner\/name format/);
  });

  it("rejects a refresh period below the minimum", () => {
    expect(() =>
      parseWarmRepos(`{"repo":"owner/repo","refresh_seconds":59}`),
    ).toThrow(/Line 1: "refresh_seconds" must be an integer >= 60/);
  });

  it("rejects a non-integer refresh period", () => {
    expect(() =>
      parseWarmRepos(`{"repo":"owner/repo","refresh_seconds":60.5}`),
    ).toThrow(/Line 1: "refresh_seconds" must be an integer >= 60/);
  });

  it("rejects duplicate repository keys case-insensitively", () => {
    expect(() =>
      parseWarmRepos(`
        {"repo":"Owner/Repo","refresh_seconds":60}
        {"repo":"owner/repo","refresh_seconds":120}
      `),
    ).toThrow(/Line 3: duplicate repository "owner\/repo"/);
  });

  it("accepts a lower minimum for tests", () => {
    const entries = parseWarmRepos(
      `{"repo":"owner/repo","refresh_seconds":1}`,
      { minRefreshSeconds: 1 },
    );

    expect(entries[0].refreshSeconds).toBe(1);
  });
});

describe("loadWarmRepos", () => {
  it("loads a file from disk", () => {
    const filePath = tempFile(`{"repo":"owner/repo","refresh_seconds":60}\n`);

    expect(loadWarmRepos({ filePath })).toStrictEqual([
      {
        key: "owner/repo",
        owner: "owner",
        repo: "repo",
        refreshSeconds: 60,
      },
    ]);
  });

  it("returns an empty list and logs once when the file is missing", () => {
    const logger = { log: jest.fn(), error: jest.fn() };

    const entries = loadWarmRepos({
      filePath: join(tmpdir(), "prewarm-missing-file.jsonl"),
      logger,
    });

    expect(entries).toStrictEqual([]);
    expect(logger.log).toHaveBeenCalledTimes(1);
  });

  it("throws when the path is not readable as a file", () => {
    const directory = mkdtempSync(join(tmpdir(), "prewarm-config-"));
    directories.push(directory);

    expect(() => loadWarmRepos({ filePath: directory })).toThrow();
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/prewarm/config.test.js --runInBand
```

Expected: FAIL because `src/prewarm/config.js` does not exist.

- [ ] **Step 3: Write the implementation**

```js
// @ts-check
import { readFileSync } from "node:fs";

const DEFAULT_CONFIG_PATH = "./config/warm-repos.jsonl";
const DEFAULT_MIN_REFRESH_SECONDS = 60;
const REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;

/**
 * @typedef {object} WarmRepo
 * @property {string} key Lowercase owner/name.
 * @property {string} owner Repository owner.
 * @property {string} repo Repository name.
 * @property {number} refreshSeconds Refresh period in seconds.
 */

/**
 * Parse the JSONL configuration.
 *
 * @param {string} content File content.
 * @param {{minRefreshSeconds?: number}} [options] Parse options.
 * @returns {WarmRepo[]} Parsed entries.
 */
const parseWarmRepos = (
  content,
  { minRefreshSeconds = DEFAULT_MIN_REFRESH_SECONDS } = {},
) => {
  const entries = [];
  const seen = new Set();
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) {
      continue;
    }

    let row;
    try {
      row = JSON.parse(line);
    } catch (err) {
      throw new Error(`Invalid JSON on line ${index + 1}: ${err.message}`);
    }

    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`Line ${index + 1}: expected a JSON object`);
    }

    const { repo, refresh_seconds: refreshSeconds } = row;

    if (typeof repo !== "string" || !REPO_PATTERN.test(repo)) {
      throw new Error(
        `Line ${index + 1}: "repo" must be a string in owner/name format`,
      );
    }

    if (
      !Number.isInteger(refreshSeconds) ||
      refreshSeconds < minRefreshSeconds
    ) {
      throw new Error(
        `Line ${index + 1}: "refresh_seconds" must be an integer >= ${minRefreshSeconds}`,
      );
    }

    const [owner, name] = repo.split("/");
    const key = `${owner}/${name}`.toLowerCase();

    if (seen.has(key)) {
      throw new Error(`Line ${index + 1}: duplicate repository "${repo}"`);
    }

    seen.add(key);
    entries.push({ key, owner, repo: name, refreshSeconds });
  }

  return entries;
};

/**
 * Load the JSONL configuration.
 *
 * @param {object} [options] Load options.
 * @param {string} [options.filePath] Configuration path.
 * @param {number} [options.minRefreshSeconds] Minimum refresh period.
 * @param {Console} [options.logger] Logger.
 * @returns {WarmRepo[]} Parsed entries.
 */
const loadWarmRepos = ({
  filePath = process.env.WARM_REPOS_FILE || DEFAULT_CONFIG_PATH,
  minRefreshSeconds = DEFAULT_MIN_REFRESH_SECONDS,
  logger = console,
} = {}) => {
  try {
    const content = readFileSync(filePath, "utf8");
    return parseWarmRepos(content, { minRefreshSeconds });
  } catch (err) {
    if (err && err.code === "ENOENT") {
      logger.log?.(
        `[prewarm] config file not found at ${filePath}; pre-warming disabled`,
      );
      return [];
    }
    throw err;
  }
};

export {
  DEFAULT_CONFIG_PATH,
  DEFAULT_MIN_REFRESH_SECONDS,
  loadWarmRepos,
  parseWarmRepos,
};
export default loadWarmRepos;
```

- [ ] **Step 4: Run the test and confirm it passes**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/prewarm/config.test.js --runInBand
```

Expected: PASS, 10 tests.

- [ ] **Step 5: Commit**

```bash
git add src/prewarm/config.js tests/prewarm/config.test.js
git commit -m "feat: load prewarm repository config from JSONL"
```

---

## Task 2: In-Memory Store

**Files:**

- Create: `src/prewarm/store.js`
- Test: `tests/prewarm/store.test.js`

- [ ] **Step 1: Write the failing test**

```js
// tests/prewarm/store.test.js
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
```

- [ ] **Step 2: Run the test and confirm it fails**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/prewarm/store.test.js --runInBand
```

Expected: FAIL because `src/prewarm/store.js` does not exist.

- [ ] **Step 3: Write the implementation**

```js
// @ts-check

/**
 * @typedef {import("../fetchers/types").RepositoryMetaData} RepositoryMetaData
 * @typedef {import("../fetchers/types").RepositoryCommitsData} RepositoryCommitsData
 * @typedef {import("../fetchers/types").RepositoryData} RepositoryData
 */

/**
 * @typedef {object} PrewarmEntry
 * @property {string} key Lowercase owner/name.
 * @property {string} owner Repository owner.
 * @property {string} repo Repository name.
 * @property {number} refreshSeconds Refresh period in seconds.
 * @property {RepositoryMetaData=} meta Cached metadata.
 * @property {RepositoryData=} data Cached full data.
 * @property {number=} fetchedAt Last successful full fetch time.
 * @property {number} nextRefreshAt Next refresh time.
 * @property {boolean} refreshing Whether a refresh is running.
 * @property {Promise<RepositoryMetaData>=} metaPromise In-flight metadata fetch.
 * @property {Promise<RepositoryData>=} dataPromise In-flight full fetch.
 * @property {number} consecutiveFailures Failure count.
 * @property {Error=} lastError Last refresh error.
 */

/**
 * @typedef {object} PrewarmStoreOptions
 * @property {Array<{key: string, owner: string, repo: string, refreshSeconds: number}>} [entries] Entries.
 * @property {(owner: string, repo: string) => Promise<RepositoryMetaData>} fetchRepoMeta Metadata fetcher.
 * @property {(owner: string, repo: string) => Promise<RepositoryCommitsData>} fetchRepoCommits Commit fetcher.
 * @property {Console} [logger] Logger.
 * @property {() => number} [now] Clock.
 * @property {(key: string) => void} [onStale] Stale callback.
 */

class PrewarmStore {
  /**
   * @param {PrewarmStoreOptions} options Store options.
   */
  constructor({
    entries = [],
    fetchRepoMeta,
    fetchRepoCommits,
    logger = console,
    now = Date.now,
    onStale = () => {},
  }) {
    this.fetchRepoMeta = fetchRepoMeta;
    this.fetchRepoCommits = fetchRepoCommits;
    this.logger = logger;
    this.now = now;
    this.onStale = onStale;
    /** @type {Map<string, PrewarmEntry>} */
    this.entries = new Map();

    for (const entry of entries) {
      this.add(entry);
    }
  }

  /**
   * @param {{key: string, owner: string, repo: string, refreshSeconds: number}} entry Entry.
   * @returns {PrewarmEntry} The stored entry.
   */
  add(entry) {
    const stored = {
      ...entry,
      meta: undefined,
      data: undefined,
      fetchedAt: undefined,
      nextRefreshAt: 0,
      refreshing: false,
      metaPromise: undefined,
      dataPromise: undefined,
      consecutiveFailures: 0,
      lastError: undefined,
    };
    this.entries.set(stored.key, stored);
    return stored;
  }

  /**
   * @param {string} key Repository key.
   * @returns {PrewarmEntry | undefined} The entry.
   */
  getEntry(key) {
    return this.entries.get(key);
  }

  /**
   * @param {string} key Repository key.
   * @returns {boolean} Whether the entry exists.
   */
  has(key) {
    return this.entries.has(key);
  }

  /**
   * @returns {PrewarmEntry[]} All entries.
   */
  list() {
    return [...this.entries.values()];
  }

  /**
   * @param {string} key Repository key.
   * @returns {RepositoryData | undefined} Cached data.
   */
  get(key) {
    const entry = this.entries.get(key);
    if (!entry || !entry.data) {
      return undefined;
    }
    if (entry.nextRefreshAt <= this.now()) {
      this.onStale(key);
    }
    return entry.data;
  }

  /**
   * @param {string} key Repository key.
   * @returns {Promise<RepositoryData>} Full data.
   */
  warm(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      return Promise.reject(new Error(`Unknown pre-warmed repository: ${key}`));
    }
    if (entry.data) {
      return Promise.resolve(entry.data);
    }
    return this.refresh(key);
  }

  /**
   * @param {string} key Repository key.
   * @returns {Promise<RepositoryMetaData>} Metadata.
   */
  warmMeta(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      return Promise.reject(new Error(`Unknown pre-warmed repository: ${key}`));
    }
    if (entry.meta) {
      return Promise.resolve(entry.meta);
    }
    if (!entry.metaPromise) {
      this.refresh(key).catch(() => {});
    }
    return entry.metaPromise;
  }

  /**
   * @param {string} key Repository key.
   * @returns {Promise<RepositoryData>} Full data.
   */
  refresh(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      return Promise.reject(new Error(`Unknown pre-warmed repository: ${key}`));
    }
    if (entry.dataPromise) {
      return entry.dataPromise;
    }
    return this.startRefresh(entry);
  }

  /**
   * @param {PrewarmEntry} entry Entry.
   * @returns {Promise<RepositoryData>} Full data.
   */
  startRefresh(entry) {
    entry.refreshing = true;

    const metaPromise = Promise.resolve()
      .then(() => this.fetchRepoMeta(entry.owner, entry.repo))
      .then((meta) => {
        entry.meta = meta;
        return meta;
      });

    const commitsPromise = Promise.resolve().then(() =>
      this.fetchRepoCommits(entry.owner, entry.repo),
    );

    const dataPromise = Promise.allSettled([metaPromise, commitsPromise])
      .then(([metaResult, commitsResult]) => {
        if (metaResult.status === "rejected") {
          throw metaResult.reason;
        }
        if (commitsResult.status === "rejected") {
          throw commitsResult.reason;
        }

        const data = {
          ...metaResult.value,
          ...commitsResult.value,
        };

        entry.data = data;
        entry.fetchedAt = this.now();
        entry.nextRefreshAt = entry.fetchedAt + entry.refreshSeconds * 1000;
        entry.consecutiveFailures = 0;
        entry.lastError = undefined;
        return data;
      })
      .catch((err) => {
        entry.consecutiveFailures += 1;
        const retryDelay = Math.min(
          60 * 2 ** (entry.consecutiveFailures - 1),
          entry.refreshSeconds,
        );
        entry.nextRefreshAt = this.now() + retryDelay * 1000;
        entry.lastError = err;
        this.logger.error?.(
          `[prewarm] refresh failed for ${entry.key}: ${err.message}`,
        );
        throw err;
      })
      .finally(() => {
        entry.refreshing = false;
        entry.metaPromise = undefined;
        entry.dataPromise = undefined;
      });

    entry.metaPromise = metaPromise;
    entry.dataPromise = dataPromise;

    // Background refreshes must not surface as unhandled rejections.
    metaPromise.catch(() => {});
    commitsPromise.catch(() => {});
    dataPromise.catch(() => {});

    return dataPromise;
  }
}

export { PrewarmStore };
export default PrewarmStore;
```

- [ ] **Step 4: Run the test and confirm it passes**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/prewarm/store.test.js --runInBand
```

Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
git add src/prewarm/store.js tests/prewarm/store.test.js
git commit -m "feat: add in-memory prewarm store"
```

---

## Task 3: Pre-warm Service

**Files:**

- Create: `src/prewarm/service.js`
- Test: `tests/prewarm/service.test.js`

- [ ] **Step 1: Write the failing test**

```js
// tests/prewarm/service.test.js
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
```

- [ ] **Step 2: Run the test and confirm it fails**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/prewarm/service.test.js --runInBand
```

Expected: FAIL because `src/prewarm/service.js` does not exist.

- [ ] **Step 3: Write the implementation**

```js
// @ts-check
import {
  fetchRepoCommits as defaultFetchRepoCommits,
  fetchRepoMeta as defaultFetchRepoMeta,
} from "../fetchers/repo.js";
import { DEFAULT_CONFIG_PATH, loadWarmRepos } from "./config.js";
import { PrewarmStore } from "./store.js";

/**
 * @typedef {import("../fetchers/types").RepositoryCommitsData} RepositoryCommitsData
 * @typedef {import("../fetchers/types").RepositoryMetaData} RepositoryMetaData
 * @typedef {import("./config.js").WarmRepo} WarmRepo
 */

/**
 * @typedef {object} PrewarmServiceOptions
 * @property {string} [configPath] Configuration path.
 * @property {WarmRepo[]} [entries] Explicit entries.
 * @property {(owner: string, repo: string) => Promise<RepositoryMetaData>} [fetchRepoMeta] Metadata fetcher.
 * @property {(owner: string, repo: string) => Promise<RepositoryCommitsData>} [fetchRepoCommits] Commit fetcher.
 * @property {Console} [logger] Logger.
 * @property {number} [concurrency] Maximum concurrent refreshes.
 * @property {number} [tickMs] Scheduler tick interval.
 * @property {number} [minRefreshSeconds] Minimum refresh period.
 * @property {() => number} [now] Clock.
 */

/**
 * @param {PrewarmServiceOptions} [options] Service options.
 * @returns {object} Pre-warm service.
 */
const createPrewarmService = ({
  configPath = process.env.WARM_REPOS_FILE || DEFAULT_CONFIG_PATH,
  entries,
  fetchRepoMeta = defaultFetchRepoMeta,
  fetchRepoCommits = defaultFetchRepoCommits,
  logger = console,
  concurrency = parseInt(process.env.WARM_CONCURRENCY || "1", 10) || 1,
  tickMs = 30_000,
  minRefreshSeconds = 60,
  now = Date.now,
} = {}) => {
  const configuredEntries =
    entries ??
    loadWarmRepos({
      filePath: configPath,
      minRefreshSeconds,
      logger,
    });

  /** @type {string[]} */
  const queue = [];
  const queued = new Set();
  /** @type {Array<() => void>} */
  let idleWaiters = [];
  let active = 0;
  let started = false;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;

  const store = new PrewarmStore({
    entries: configuredEntries,
    fetchRepoMeta,
    fetchRepoCommits,
    logger,
    now,
  });

  const notifyIdle = () => {
    if (active === 0 && queue.length === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  };

  const drain = () => {
    while (active < concurrency && queue.length > 0) {
      const key = queue.shift();
      queued.delete(key);
      const entry = store.getEntry(key);
      if (!entry || entry.refreshing) {
        continue;
      }

      active += 1;
      store
        .refresh(key)
        .catch(() => {})
        .finally(() => {
          active -= 1;
          drain();
        });
    }
    notifyIdle();
  };

  /**
   * @param {string} key Repository key.
   * @returns {void}
   */
  const enqueue = (key) => {
    if (queued.has(key)) {
      return;
    }
    const entry = store.getEntry(key);
    if (!entry || entry.refreshing) {
      return;
    }
    queued.add(key);
    queue.push(key);
    drain();
  };

  store.onStale = enqueue;

  /**
   * @returns {Promise<void>} Resolves when no refresh is queued or active.
   */
  const whenIdle = async () => {
    while (true) {
      const pending = store
        .list()
        .map((entry) => entry.dataPromise)
        .filter(Boolean);

      if (active === 0 && queue.length === 0 && pending.length === 0) {
        return;
      }

      if (pending.length > 0) {
        await Promise.allSettled(pending);
      } else {
        await new Promise((resolve) => idleWaiters.push(resolve));
      }
    }
  };

  /**
   * @returns {Promise<void>} Resolves when every entry has been refreshed.
   */
  const refreshAll = () => {
    for (const entry of store.list()) {
      enqueue(entry.key);
    }
    return whenIdle();
  };

  /**
   * @returns {void}
   */
  const tick = () => {
    const current = now();
    for (const entry of store.list()) {
      if (!entry.refreshing && entry.nextRefreshAt <= current) {
        enqueue(entry.key);
      }
    }
  };

  const service = {
    configPath,
    store,
    get enabled() {
      return store.list().length > 0;
    },
    isEnabled: () => store.list().length > 0,
    getEntry: (key) => store.getEntry(key),
    warm: (key) => store.warm(key),
    warmMeta: (key) => store.warmMeta(key),
    enqueueRefresh: enqueue,
    refreshAll,
    whenIdle,
    tick,
    start() {
      if (started) {
        return service;
      }
      started = true;
      if (service.enabled) {
        refreshAll().catch(() => {});
        timer = setInterval(tick, tickMs);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }
      return service;
    },
    async stop() {
      started = false;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      queue.length = 0;
      queued.clear();
      await whenIdle();
    },
    get started() {
      return started;
    },
  };

  return service;
};

let defaultService;

/**
 * @returns {object | undefined} Process-wide service.
 */
const getDefaultPrewarmService = () => {
  if (process.env.NODE_ENV === "test") {
    return undefined;
  }
  if (!defaultService) {
    defaultService = createPrewarmService();
    defaultService.start();
  }
  return defaultService;
};

export { createPrewarmService, getDefaultPrewarmService };
export default createPrewarmService;
```

- [ ] **Step 4: Run the test and confirm it passes**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/prewarm/service.test.js --runInBand
```

Expected: PASS, 6 tests.

- [ ] **Step 5: Commit**

```bash
git add src/prewarm/service.js tests/prewarm/service.test.js
git commit -m "feat: schedule prewarm refreshes"
```

---

## Task 4: Split Card Rendering

**Files:**

- Modify: `src/common/Card.js`
- Modify: `src/cards/repo.js`
- Test: `tests/renderRepoCardParts.test.js`

- [ ] **Step 1: Write the failing test**

```js
// tests/renderRepoCardParts.test.js
import { expect, it, describe } from "@jest/globals";
import { Card } from "../src/common/Card.js";
import { renderRepoCard, renderRepoCardParts } from "../src/cards/repo.js";

const repo = {
  name: "AIRTHE",
  nameWithOwner: "Diekgbbtt/AIRTHE",
  description: "A pre-warmed repository",
  primaryLanguage: { color: "#f1e05a", id: "lang-id", name: "JavaScript" },
  isArchived: false,
  isTemplate: false,
  starCount: 42,
  forkCount: 7,
  additionsCount: 2200,
  deletionsCount: 220,
};

const optionSets = [
  {},
  { show_owner: true },
  { theme: "dark" },
  { description_lines_count: 1 },
  { hide_border: true, border_radius: 10 },
];

describe("renderRepoCardParts", () => {
  for (const options of optionSets) {
    it(`matches renderRepoCard for ${JSON.stringify(options)}`, () => {
      const parts = renderRepoCardParts(repo, options);

      expect(parts.prefix + parts.renderSuffix(repo)).toBe(
        renderRepoCard(repo, options),
      );
    });
  }

  it("splits the description from the footer", () => {
    const parts = renderRepoCardParts(repo);

    expect(parts.prefix).toContain("A pre-warmed repository");
    expect(parts.prefix).not.toContain("commitscoladded");
    expect(parts.renderSuffix(repo)).toContain("commitscoladded");
    expect(parts.renderSuffix(repo)).toContain("</svg>");
  });

  it("renders a zero LOC suffix", () => {
    const parts = renderRepoCardParts(repo);
    const suffix = parts.renderSuffix({
      ...repo,
      additionsCount: 0,
      deletionsCount: 0,
    });

    expect(suffix).toContain("commitscoladded");
    expect(suffix).toMatch(/>0</);
  });
});

describe("Card.renderParts", () => {
  it("matches the monolithic render", () => {
    const card = new Card({
      width: 400,
      height: 120,
      colors: {
        titleColor: "#ffffff",
        textColor: "#ffffff",
        iconColor: "#ffffff",
        bgColor: "#000000",
        borderColor: "#000000",
      },
    });

    const parts = card.renderParts("body", "");

    expect(parts.prefix + parts.suffix).toBe(card.render("body"));
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/renderRepoCardParts.test.js --runInBand
```

Expected: FAIL because `renderRepoCardParts` is not exported.

- [ ] **Step 3: Add `Card.renderParts`**

In `src/common/Card.js`, replace the existing `render` method with the following two methods.

```js
  /**
   * @param {string} bodyPrefix The body content before the split.
   * @param {string} bodySuffix The body content after the split.
   * @returns {{prefix: string, suffix: string}} The rendered parts.
   */
  renderParts(bodyPrefix, bodySuffix) {
    return {
      prefix: `
      <svg
        width="${this.width}"
        height="${this.height}"
        viewBox="0 0 ${this.width} ${this.height}"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        role="img"
        aria-labelledby="descId"
      >
        <title id="titleId">${this.a11yTitle}</title>
        <desc id="descId">${this.a11yDesc}</desc>
        <style>
          .header {
            font: 600 18px 'Segoe UI', Ubuntu, Sans-Serif;
            fill: ${this.colors.titleColor};
            animation: fadeInAnimation 0.8s ease-in-out forwards;
          }
          @supports(-moz-appearance: auto) {
            /* Selector detects Firefox */
            .header { font-size: 15.5px; }
          }
          ${this.css}

          ${process.env.NODE_ENV === "test" ? "" : this.getAnimations()}
          ${
            this.animations === false
              ? `* { animation-duration: 0s !important; animation-delay: 0s !important; }`
              : ""
          }
        </style>

        ${this.renderGradient()}

        <rect
          data-testid="card-bg"
          x="0.5"
          y="0.5"
          rx="${this.border_radius}"
          height="99%"
          stroke="${this.colors.borderColor}"
          width="${this.width - 1}"
          fill="${
            typeof this.colors.bgColor === "object"
              ? "url(#gradient)"
              : this.colors.bgColor
          }"
          stroke-opacity="${this.hideBorder ? 0 : 1}"
        />

        ${this.hideTitle ? "" : this.renderTitle()}

        <g
          data-testid="main-card-body"
          transform="translate(0, ${
            this.hideTitle ? this.paddingX : this.paddingY + 20
          })"
        >
          ${bodyPrefix}`,
      suffix: `${bodySuffix}
        </g>
      </svg>
    `,
    };
  }

  /**
   * @param {string} body The inner body of the card.
   * @returns {string} The rendered card.
   */
  render(body) {
    const { prefix, suffix } = this.renderParts(body, "");
    return prefix + suffix;
  }
```

- [ ] **Step 4: Add `renderRepoCardParts`**

In `src/cards/repo.js`, replace the existing `renderRepoCard` function and the exports at the end of the file with the following code.

```js
/**
 * Renders the repository card in two parts.
 *
 * @param {import("../fetchers/types").RepositoryMetaData} repo Repository metadata.
 * @param {Partial<RepoCardOptions>} options Card options.
 * @returns {{prefix: string, renderSuffix: (data: import("../fetchers/types").RepositoryData) => string}} Card parts.
 */
const renderRepoCardParts = (repo, options = {}) => {
  const { name, nameWithOwner, description, isArchived, isTemplate } = repo;
  const {
    hide_border = false,
    title_color,
    icon_color,
    text_color,
    bg_color,
    show_owner = false,
    theme = "default_repocard",
    border_radius,
    border_color,
    locale,
    description_lines_count,
  } = options;

  const lineHeight = 10;
  const header = show_owner ? nameWithOwner : name;
  const descriptionMaxLines = description_lines_count
    ? clampValue(description_lines_count, 1, DESCRIPTION_MAX_LINES)
    : DESCRIPTION_MAX_LINES;

  const desc = parseEmojis(description || "No description provided");
  const multiLineDescription = wrapTextMultiline(
    desc,
    DESCRIPTION_LINE_WIDTH,
    descriptionMaxLines,
  );
  const descriptionLinesCount = description_lines_count
    ? clampValue(description_lines_count, 1, DESCRIPTION_MAX_LINES)
    : multiLineDescription.length;

  const descriptionSvg = multiLineDescription
    .map((line) => `<tspan dy="1.2em" x="25">${encodeHTML(line)}</tspan>`)
    .join("");

  const height =
    (descriptionLinesCount > 1 ? 120 : 110) +
    descriptionLinesCount * lineHeight;

  const i18n = new I18n({
    locale,
    translations: repoCardLocales,
  });

  const colors = getCardColors({
    title_color,
    icon_color,
    text_color,
    bg_color,
    border_color,
    theme,
  });

  const card = new Card({
    defaultTitle: header.length > 35 ? `${header.slice(0, 35)}...` : header,
    titlePrefixIcon: icons.contribs,
    width: 400,
    height,
    border_radius,
    colors,
  });

  card.disableAnimations();
  card.setHideBorder(hide_border);
  card.setHideTitle(false);
  card.setCSS(`
    .description { font: 400 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: ${colors.textColor} }
    .gray { font: 400 12px 'Segoe UI', Ubuntu, Sans-Serif; fill: ${colors.textColor} }
    .icon { fill: ${colors.iconColor} }
    .badge { font: 600 11px 'Segoe UI', Ubuntu, Sans-Serif; }
    .badge rect { opacity: 0.2 }
  `);

  const descriptionBody = `
    ${
      isTemplate
        ? getBadgeSVG(i18n.t("repocard.template"), colors.textColor)
        : isArchived
          ? getBadgeSVG(i18n.t("repocard.archived"), colors.textColor)
          : ""
    }

    <text class="description" x="25" y="-5">
      ${descriptionSvg}
    </text>

`;

  const cardParts = card.renderParts(descriptionBody, "");

  /**
   * @param {import("../fetchers/types").RepositoryData} data Repository data.
   * @returns {string} Footer and closing tags.
   */
  const renderSuffix = (data) => {
    const footerLangName =
      (data.primaryLanguage && data.primaryLanguage.name) || "Unspecified";
    const footerLangColor =
      (data.primaryLanguage && data.primaryLanguage.color) || "#333";
    const svgLanguage = data.primaryLanguage
      ? createLanguageNode(footerLangName, footerLangColor)
      : "";

    const totalStars = kFormatter(data.starCount);
    const totalForks = kFormatter(data.forkCount);
    const totalAdditions = kFormatter(data.additionsCount);
    const totalDeletions = kFormatter(data.deletionsCount);
    const svgStars = iconWithLabel(
      icons.star,
      totalStars,
      "stargazers",
      ICON_SIZE,
    );
    const svgForks = iconWithLabel(
      icons.fork,
      totalForks,
      "forkcount",
      ICON_SIZE,
    );
    const svgAdditions = iconWithLabel(
      icons.add,
      totalAdditions,
      "commitscoladded",
      ICON_SIZE,
    );
    const svgDeletions = iconWithLabel(
      icons.delete,
      totalDeletions,
      "commitscoldeleted",
      ICON_SIZE,
    );

    const footer = flexLayout({
      items: [svgLanguage, svgStars, svgForks, svgAdditions, svgDeletions],
      sizes: [
        measureText(footerLangName, 12),
        ICON_SIZE + measureText(`${totalStars}`, 12),
        ICON_SIZE + measureText(`${totalForks}`, 12),
        ICON_SIZE + measureText(`${totalAdditions}`, 12),
        ICON_SIZE + measureText(`${totalDeletions}`, 12),
      ],
      gap: 25,
    }).join("");

    return `    <g transform="translate(30, ${height - 75})">
      ${footer}
    </g>

  ${cardParts.suffix}`;
  };

  return {
    prefix: cardParts.prefix,
    renderSuffix,
  };
};

/**
 * Renders a repository card.
 *
 * @param {import("../fetchers/types").RepositoryData} repo Repository data.
 * @param {Partial<RepoCardOptions>} options Card options.
 * @returns {string} Repository card SVG object.
 */
const renderRepoCard = (repo, options = {}) => {
  const parts = renderRepoCardParts(repo, options);
  return parts.prefix + parts.renderSuffix(repo);
};

export { renderRepoCard, renderRepoCardParts };
export default renderRepoCard;
```

Note: `primaryLanguage` is still used by `renderRepoCardParts` for the prefix? It is destructured but no longer used in the prefix. The footer reads it from `data`. Remove `primaryLanguage` from the destructuring to avoid an unused variable warning. The final code should destructure only `name`, `nameWithOwner`, `description`, `isArchived`, `isTemplate`.

- [ ] **Step 5: Run the tests and confirm they pass**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/renderRepoCardParts.test.js tests/renderRepoCard.test.js tests/card.test.js --runInBand
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/common/Card.js src/cards/repo.js tests/renderRepoCardParts.test.js
git commit -m "feat: split repo card rendering into prefix and suffix"
```

---

## Task 5: Split Fetchers and Add GraphQL URL Override

**Files:**

- Modify: `src/common/utils.js`
- Modify: `src/fetchers/repo.js`
- Test: `tests/fetchRepoParts.test.js`

- [ ] **Step 1: Write the failing test**

```js
// tests/fetchRepoParts.test.js
import axios from "axios";
import MockAdapter from "axios-mock-adapter";
import { expect, it, describe, afterEach } from "@jest/globals";
import {
  fetchRepo,
  fetchRepoCommits,
  fetchRepoMeta,
} from "../src/fetchers/repo.js";

const repoMeta = {
  name: "tlsscanner",
  nameWithOwner: "diekgbbtt/tlsscanner",
  isPrivate: false,
  isArchived: false,
  isTemplate: false,
  stargazers: { totalCount: 7 },
  description: "TLS scanner",
  primaryLanguage: {
    color: "#f1e05a",
    id: "lang-id",
    name: "JavaScript",
  },
  forkCount: 2,
};

const metaResponse = {
  data: {
    repositoryOwner: {
      __typename: "User",
      repository: repoMeta,
    },
  },
};

const userIdResponse = {
  data: {
    user: {
      id: "user-id",
    },
  },
};

const historyResponse = (nodes, hasNextPage = false, endCursor = null) => ({
  data: {
    repository: {
      defaultBranchRef: {
        target: {
          history: {
            pageInfo: {
              hasNextPage,
              endCursor,
            },
            nodes,
          },
        },
      },
    },
  },
});

const mock = new MockAdapter(axios);

afterEach(() => {
  mock.reset();
  delete process.env.GITHUB_GRAPHQL_URL;
});

describe("fetchRepoMeta", () => {
  it("returns metadata with a star count", async () => {
    mock.onPost("https://api.github.com/graphql").replyOnce(200, metaResponse);

    await expect(
      fetchRepoMeta("diekgbbtt", "tlsscanner"),
    ).resolves.toStrictEqual({
      ...repoMeta,
      starCount: repoMeta.stargazers.totalCount,
    });
  });

  it("uses GITHUB_GRAPHQL_URL when set", async () => {
    process.env.GITHUB_GRAPHQL_URL = "http://127.0.0.1:9999/graphql";
    mock.onPost("http://127.0.0.1:9999/graphql").replyOnce(200, metaResponse);

    await expect(
      fetchRepoMeta("diekgbbtt", "tlsscanner"),
    ).resolves.toStrictEqual({
      ...repoMeta,
      starCount: repoMeta.stargazers.totalCount,
    });
  });
});

describe("fetchRepoCommits", () => {
  it("sums additions and deletions across pages", async () => {
    mock
      .onPost("https://api.github.com/graphql")
      .replyOnce(200, userIdResponse);
    mock
      .onPost("https://api.github.com/graphql")
      .replyOnce(
        200,
        historyResponse([{ additions: 10, deletions: 5 }], true, "cursor-1"),
      );
    mock
      .onPost("https://api.github.com/graphql")
      .replyOnce(200, historyResponse([{ additions: 15, deletions: 3 }]));

    await expect(
      fetchRepoCommits("diekgbbtt", "tlsscanner"),
    ).resolves.toStrictEqual({
      additionsCount: 25,
      deletionsCount: 8,
    });
  });
});

describe("fetchRepo", () => {
  it("merges metadata and commit data", async () => {
    mock.onPost("https://api.github.com/graphql").replyOnce(200, metaResponse);
    mock
      .onPost("https://api.github.com/graphql")
      .replyOnce(200, userIdResponse);
    mock
      .onPost("https://api.github.com/graphql")
      .replyOnce(200, historyResponse([{ additions: 25, deletions: 8 }]));

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).resolves.toStrictEqual({
      ...repoMeta,
      starCount: repoMeta.stargazers.totalCount,
      additionsCount: 25,
      deletionsCount: 8,
    });
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/fetchRepoParts.test.js --runInBand
```

Expected: FAIL because `fetchRepoMeta` and `fetchRepoCommits` are not exported.

- [ ] **Step 3: Add the GraphQL URL override**

In `src/common/utils.js`, replace the existing `request` function with the following code.

```js
/**
 * Send GraphQL request to GitHub API.
 *
 * @param {AxiosRequestConfigData} data Request data.
 * @param {AxiosRequestConfigHeaders} headers Request headers.
 * @param {object} [config] Extra Axios configuration.
 * @returns {Promise<any>} Request response.
 */
const request = (data, headers, config = {}) => {
  return axios({
    ...config,
    url: process.env.GITHUB_GRAPHQL_URL || "https://api.github.com/graphql",
    method: "post",
    headers,
    data,
  });
};
```

- [ ] **Step 4: Split the repo fetchers**

In `src/fetchers/repo.js`, replace the existing `fetcher` function with the following code.

```js
/**
 * Repo data fetcher.
 *
 * @param {object} reqPayload Fetcher graphQL post request data.
 * @param {string} token GitHub token.
 * @param {AbortSignal=} signal Optional abort signal.
 * @returns {Promise<AxiosResponse>} The response.
 */
const fetcher = (reqPayload, token, signal) => {
  return request(
    {
      query: reqPayload.query,
      variables: reqPayload.variables,
    },
    {
      Authorization: `token ${token}`,
    },
    signal ? { signal } : {},
  );
};

/**
 * Bind an abort signal to a fetcher.
 *
 * @param {AbortSignal=} signal Optional abort signal.
 * @returns {(reqPayload: object, token: string) => Promise<AxiosResponse>} Bound fetcher.
 */
const withSignal = (signal) => (reqPayload, token) => {
  return fetcher(reqPayload, token, signal);
};
```

Change the `fetchRepoCommits` signature and its two retryer calls.

```js
/**
 * Fetch additions and deletions by the user from the default branch.
 *
 * @param {string} username GitHub username.
 * @param {string} reponame GitHub repository name.
 * @param {{signal?: AbortSignal}} [options] Fetch options.
 * @returns {Promise<RepositoryCommitsData>} Repository data.
 */
const fetchRepoCommits = async (username, reponame, { signal } = {}) => {
```

```js
const resId = await retryer(withSignal(signal), {
  query: q_id,
  variables: { login: username },
});
```

```js
const res = await retryer(withSignal(signal), {
  query: q,
  variables: { login: username, repo: reponame, id, after },
});
```

Change the `fetchRepoMeta` signature and its retryer call.

```js
/**
 * Fetch repository metadata.
 *
 * @param {string} username GitHub username.
 * @param {string} reponame GitHub repository name.
 * @param {{signal?: AbortSignal}} [options] Fetch options.
 * @returns {Promise<RepositoryMetaData>} Repository data.
 */
const fetchRepoMeta = async (username, reponame, { signal } = {}) => {
```

```js
const res = await retryer(withSignal(signal), {
  query: q,
  variables: { login: username, repo: reponame },
});
```

Change the `fetchRepo` signature and its two calls.

```js
/**
 * Fetch repository data.
 *
 * @param {string} username GitHub username.
 * @param {string} reponame GitHub repository name.
 * @param {{signal?: AbortSignal}} [options] Fetch options.
 * @returns {Promise<RepositoryData>} Repository data.
 */
const fetchRepo = async (username, reponame, options = {}) => {
```

```js
const repoMeta = await fetchRepoMeta(username, reponame, options);
const repoCommits = await fetchRepoCommits(username, reponame, options);
```

Change the exports at the end of the file.

```js
export { fetchRepo, fetchRepoCommits, fetchRepoMeta };
export default fetchRepo;
```

- [ ] **Step 5: Run the tests and confirm they pass**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/fetchRepoParts.test.js tests/fetchRepo.test.js tests/pin.test.js --runInBand
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/common/utils.js src/fetchers/repo.js tests/fetchRepoParts.test.js
git commit -m "feat: split repo metadata and commit fetchers"
```

---

## Task 6: Streaming Response Writer

**Files:**

- Create: `src/prewarm/stream.js`
- Test: `tests/prewarm/stream.test.js`

- [ ] **Step 1: Write the failing test**

```js
// tests/prewarm/stream.test.js
import { EventEmitter } from "node:events";
import { jest } from "@jest/globals";
import { expect, it, describe } from "@jest/globals";
import { sendStreamedRepoCard } from "../../src/prewarm/stream.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

    await delay(60);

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

    await delay(35);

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

  it("closes with zero LOC when the data fails after the prefix", async () => {
    const res = createRes();
    let rejectData;
    const dataPromise = new Promise((_, reject) => {
      rejectData = reject;
    });

    const promise = sendStreamedRepoCard(options(res, { dataPromise }));

    await delay(35);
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

    await delay(30);
    res.emit("close");
    await promise;

    expect(res.ended).toBe(false);
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/prewarm/stream.test.js --runInBand
```

Expected: FAIL because `src/prewarm/stream.js` does not exist.

- [ ] **Step 3: Write the implementation**

```js
// @ts-check

const DEFAULT_FAST_PATH_MS = 1000;
const DEFAULT_HEARTBEAT_MS = 1000;
const DEFAULT_MAX_MS = 55_000;
const HEARTBEAT_CHUNK = "<!-- keep-alive -->\n";

/**
 * @param {Promise<any>} promise Promise to race.
 * @param {number} ms Timeout in milliseconds.
 * @returns {Promise<{status: "fulfilled", value: any} | {status: "rejected", reason: any} | {status: "timeout"}>} Race result.
 */
const raceWithTimeout = (promise, ms) => {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(
      () => {
        if (!settled) {
          settled = true;
          resolve({ status: "timeout" });
        }
      },
      Math.max(0, ms),
    );

    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ status: "fulfilled", value });
        }
      },
      (reason) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ status: "rejected", reason });
        }
      },
    );
  });
};

/**
 * @param {object} options Writer options.
 * @param {import("express").Response} options.res Response.
 * @param {Promise<any>} options.metaPromise Metadata promise.
 * @param {Promise<any>} options.dataPromise Full data promise.
 * @param {(meta: any) => {prefix: string, renderSuffix: (data: any) => string}} options.renderParts Renderer.
 * @param {(err: Error) => string} options.renderError Error renderer.
 * @param {string} options.fullCacheControl Full response cache header.
 * @param {string} options.streamCacheControl Streamed response cache header.
 * @param {string} options.errorCacheControl Error response cache header.
 * @param {number} [options.fastPathMs] Fast path window.
 * @param {number} [options.heartbeatMs] Heartbeat interval.
 * @param {number} [options.maxMs] Maximum stream duration.
 * @param {Console} [options.logger] Logger.
 * @returns {Promise<"full" | "streamed" | "error" | "aborted">} Response mode.
 */
const sendStreamedRepoCard = async ({
  res,
  metaPromise,
  dataPromise,
  renderParts,
  renderError,
  fullCacheControl,
  streamCacheControl,
  errorCacheControl,
  fastPathMs = DEFAULT_FAST_PATH_MS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  maxMs = DEFAULT_MAX_MS,
  logger = console,
}) => {
  const deadline = Date.now() + maxMs;
  let heartbeat;
  let closed = false;
  let aborted = false;

  const cleanup = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
  };

  const onClose = () => {
    if (closed || res.writableEnded) {
      return;
    }
    aborted = true;
    cleanup();
  };

  const detach = () => {
    if (typeof res.off === "function") {
      res.off("close", onClose);
    }
  };

  const finish = () => {
    closed = true;
    cleanup();
    detach();
  };

  if (typeof res.on === "function") {
    res.on("close", onClose);
  }

  const sendFull = (body, cacheControl) => {
    res.setHeader("Cache-Control", cacheControl);
    res.send(body);
    finish();
    return "full";
  };

  const sendError = (err) => {
    res.setHeader("Cache-Control", errorCacheControl);
    res.send(renderError(err));
    finish();
    return "error";
  };

  const write = (chunk) => {
    if (aborted || closed) {
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch (err) {
      logger.error?.(`[prewarm] stream write failed: ${err.message}`);
      cleanup();
      return false;
    }
  };

  const startStream = () => {
    res.setHeader("Cache-Control", streamCacheControl);
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }
    if (heartbeatMs > 0) {
      heartbeat = setInterval(() => {
        if (!aborted && !closed) {
          write(HEARTBEAT_CHUNK);
        }
      }, heartbeatMs);
      if (typeof heartbeat.unref === "function") {
        heartbeat.unref();
      }
    }
  };

  const endStream = () => {
    if (aborted) {
      finish();
      return;
    }
    try {
      res.end();
    } catch (err) {
      logger.error?.(`[prewarm] stream end failed: ${err.message}`);
    }
    finish();
  };

  const first = await raceWithTimeout(dataPromise, fastPathMs);

  if (first.status === "fulfilled") {
    let meta;
    try {
      meta = await metaPromise;
    } catch (err) {
      return sendError(err);
    }
    const parts = renderParts(meta);
    return sendFull(
      parts.prefix + parts.renderSuffix(first.value),
      fullCacheControl,
    );
  }

  if (first.status === "rejected") {
    const meta = await raceWithTimeout(metaPromise, fastPathMs);
    if (meta.status === "fulfilled") {
      const parts = renderParts(meta.value);
      return sendFull(
        parts.prefix +
          parts.renderSuffix({
            ...meta.value,
            additionsCount: 0,
            deletionsCount: 0,
          }),
        streamCacheControl,
      );
    }
    if (meta.status === "rejected") {
      return sendError(meta.reason);
    }
    return sendError(first.reason);
  }

  startStream();

  const meta = await raceWithTimeout(
    metaPromise,
    Math.max(0, deadline - Date.now()),
  );

  if (meta.status === "rejected") {
    write(renderError(meta.reason));
    endStream();
    return "streamed";
  }

  if (meta.status === "timeout") {
    write(renderError(new Error("Repository metadata timed out")));
    endStream();
    return "streamed";
  }

  const parts = renderParts(meta.value);
  if (!write(parts.prefix)) {
    return "aborted";
  }

  const final = await raceWithTimeout(
    dataPromise,
    Math.max(0, deadline - Date.now()),
  );

  if (final.status === "fulfilled") {
    write(parts.renderSuffix(final.value));
  } else {
    const reason =
      final.status === "rejected"
        ? final.reason
        : new Error("Repository LOC timed out");
    logger.error?.(`[prewarm] stream closed with zero LOC: ${reason.message}`);
    write(
      parts.renderSuffix({
        ...meta.value,
        additionsCount: 0,
        deletionsCount: 0,
      }),
    );
  }

  endStream();
  return "streamed";
};

export { sendStreamedRepoCard, raceWithTimeout };
export default sendStreamedRepoCard;
```

- [ ] **Step 4: Run the test and confirm it passes**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/prewarm/stream.test.js --runInBand
```

Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
git add src/prewarm/stream.js tests/prewarm/stream.test.js
git commit -m "feat: stream repo cards with heartbeats"
```

---

## Task 7: Handler, App Factory, and Server Startup

**Files:**

- Modify: `api/pin.js`
- Create: `src/app.js`
- Modify: `express.js`
- Test: `tests/pinPrewarm.test.js`

- [ ] **Step 1: Write the failing test**

```js
// tests/pinPrewarm.test.js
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

    await delay(30);

    expect(res.flushed).toBe(true);
    expect(res.chunks.join("")).toContain("AIRTHE");
    expect(res.chunks.some((chunk) => chunk.includes("keep-alive"))).toBe(true);

    commitsDeferred.resolve(commits);
    await promise;

    expect(res.chunks.join("")).toContain("commitscoladded");
    expect(res.ended).toBe(true);
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/pinPrewarm.test.js --runInBand
```

Expected: FAIL because `createPinHandler` is not exported.

- [ ] **Step 3: Rewrite `api/pin.js`**

```js
import { renderRepoCard, renderRepoCardParts } from "../src/cards/repo.js";
import { blacklist } from "../src/common/blacklist.js";
import {
  clampValue,
  CONSTANTS,
  parseBoolean,
  renderError,
} from "../src/common/utils.js";
import { fetchRepo } from "../src/fetchers/repo.js";
import { isLocaleAvailable } from "../src/translations.js";
import { getDefaultPrewarmService } from "../src/prewarm/service.js";
import { sendStreamedRepoCard } from "../src/prewarm/stream.js";

const errorCacheControl = () =>
  `max-age=${CONSTANTS.ERROR_CACHE_SECONDS / 2}, s-maxage=${
    CONSTANTS.ERROR_CACHE_SECONDS
  }, stale-while-revalidate=${CONSTANTS.ONE_DAY}`;

const prewarmCacheControl = (refreshSeconds) =>
  `public, max-age=60, s-maxage=${refreshSeconds}, stale-while-revalidate=${refreshSeconds}`;

const streamCacheControl =
  "public, max-age=60, s-maxage=60, stale-while-revalidate=60";

/**
 * @param {object} [options] Handler options.
 * @param {object} [options.prewarmService] Pre-warm service.
 * @param {object} [options.streamOptions] Stream options.
 * @returns {Function} Express handler.
 */
const createPinHandler = ({ prewarmService, streamOptions = {} } = {}) => {
  return async (req, res) => {
    const {
      username,
      repo,
      hide_border,
      title_color,
      icon_color,
      text_color,
      bg_color,
      theme,
      show_owner,
      cache_seconds,
      locale,
      border_radius,
      border_color,
      description_lines_count,
    } = req.query;

    res.setHeader("Content-Type", "image/svg+xml");

    if (blacklist.includes(username)) {
      return res.send(
        renderError("Something went wrong", "This username is blacklisted", {
          title_color,
          text_color,
          bg_color,
          border_color,
          theme,
        }),
      );
    }

    if (locale && !isLocaleAvailable(locale)) {
      return res.send(
        renderError("Something went wrong", "Language not found", {
          title_color,
          text_color,
          bg_color,
          border_color,
          theme,
        }),
      );
    }

    const cardOptions = {
      hide_border: parseBoolean(hide_border),
      title_color,
      icon_color,
      text_color,
      bg_color,
      theme,
      border_radius,
      border_color,
      show_owner: parseBoolean(show_owner),
      locale: locale ? locale.toLowerCase() : null,
      description_lines_count,
    };

    const colorOptions = {
      title_color,
      text_color,
      bg_color,
      border_color,
      theme,
    };

    let service;
    try {
      service = prewarmService ?? getDefaultPrewarmService();
    } catch (err) {
      res.setHeader("Cache-Control", errorCacheControl());
      return res.send(
        renderError("Pre-warm configuration error", err.message, colorOptions),
      );
    }

    const key =
      username && repo ? `${username}/${repo}`.toLowerCase() : undefined;
    const entry = key && service ? service.store.getEntry(key) : undefined;

    if (entry) {
      const cached = service.store.get(key);
      if (cached) {
        res.setHeader(
          "Cache-Control",
          prewarmCacheControl(entry.refreshSeconds),
        );
        return res.send(renderRepoCard(cached, cardOptions));
      }

      return sendStreamedRepoCard({
        res,
        metaPromise: service.store.warmMeta(key),
        dataPromise: service.store.warm(key),
        renderParts: (meta) => renderRepoCardParts(meta, cardOptions),
        renderError: (err) =>
          renderError(err.message, err.secondaryMessage, colorOptions),
        fullCacheControl: prewarmCacheControl(entry.refreshSeconds),
        streamCacheControl,
        errorCacheControl: errorCacheControl(),
        ...streamOptions,
      });
    }

    try {
      const repoData = await fetchRepo(username, repo);

      let cacheSeconds = clampValue(
        parseInt(cache_seconds || CONSTANTS.PIN_CARD_CACHE_SECONDS, 10),
        CONSTANTS.ONE_DAY,
        CONSTANTS.TEN_DAY,
      );
      cacheSeconds = process.env.CACHE_SECONDS
        ? parseInt(process.env.CACHE_SECONDS, 10) || cacheSeconds
        : cacheSeconds;

      res.setHeader(
        "Cache-Control",
        `max-age=${cacheSeconds}, s-maxage=${cacheSeconds}`,
      );

      return res.send(renderRepoCard(repoData, cardOptions));
    } catch (err) {
      res.setHeader("Cache-Control", errorCacheControl());
      return res.send(
        renderError(err.message, err.secondaryMessage, colorOptions),
      );
    }
  };
};

export { createPinHandler };
export default createPinHandler();
```

- [ ] **Step 4: Create `src/app.js`**

```js
import express from "express";
import { createPinHandler } from "../api/pin.js";
import langCard from "../api/top-langs.js";
import wakatimeCard from "../api/wakatime.js";

/**
 * @param {object} [options] App options.
 * @param {object} [options.prewarmService] Pre-warm service.
 * @param {object} [options.streamOptions] Stream options.
 * @returns {import("express").Express} Express app.
 */
const createApp = ({ prewarmService, streamOptions } = {}) => {
  const app = express();
  app.get("/pin", createPinHandler({ prewarmService, streamOptions }));
  app.get("/top-langs", langCard);
  app.get("/wakatime", wakatimeCard);
  return app;
};

export { createApp };
export default createApp;
```

- [ ] **Step 5: Update `express.js`**

```js
import "dotenv/config";
import { createApp } from "./src/app.js";
import { createPrewarmService } from "./src/prewarm/service.js";

const prewarmService = createPrewarmService();
prewarmService.start();

const app = createApp({ prewarmService });
const server = app.listen(process.env.port || 9000);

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
```

- [ ] **Step 6: Run the tests and confirm they pass**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/pinPrewarm.test.js tests/pin.test.js --runInBand
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add api/pin.js src/app.js express.js tests/pinPrewarm.test.js
git commit -m "feat: serve prewarmed repo cards through the pin handler"
```

---

## Task 8: Production-like E2E Harness

**Files:**

- Create: `tests/e2e/prewarm/harness/setup.js`
- Create: `tests/e2e/prewarm/harness/github.js`
- Create: `tests/e2e/prewarm/harness/camo.js`
- Create: `tests/e2e/prewarm/harness/vercel.js`
- Create: `jest.prewarm.config.js`

- [ ] **Step 1: Write the setup file**

```js
// tests/e2e/prewarm/harness/setup.js
process.env.PAT_1 = process.env.PAT_1 || "dummy";
```

- [ ] **Step 2: Write the mock GitHub server**

```js
// tests/e2e/prewarm/harness/github.js
import { createServer } from "node:http";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const createMockGitHub = ({
  meta = {
    name: "AIRTHE",
    nameWithOwner: "Diekgbbtt/AIRTHE",
    isPrivate: false,
    isArchived: false,
    isTemplate: false,
    stargazers: { totalCount: 42 },
    description: "A pre-warmed repository",
    primaryLanguage: {
      color: "#f1e05a",
      id: "lang-id",
      name: "JavaScript",
    },
    forkCount: 7,
  },
  userId = "user-id",
  historyPages = [[{ additions: 10, deletions: 5 }]],
  latencyMs = 0,
  metaLatencyMs,
  historyLatencyMs,
  failMeta = null,
  failHistory = null,
} = {}) => {
  const state = {
    metaRequests: 0,
    userIdRequests: 0,
    historyRequests: 0,
    requests: [],
    historyPages,
    failMeta,
    failHistory,
    metaLatencyMs: metaLatencyMs ?? latencyMs,
    historyLatencyMs: historyLatencyMs ?? latencyMs,
  };

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url.startsWith("/graphql")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }

    const body = JSON.parse(await readBody(req));
    const query = body.query || "";
    let type = "unknown";

    if (query.includes("repositoryOwner")) {
      type = "meta";
    } else if (query.includes("user(login:")) {
      type = "userId";
    } else if (query.includes("history(first:")) {
      type = "history";
    }

    state.requests.push({
      type,
      variables: body.variables,
      at: Date.now(),
    });

    const latency =
      type === "meta"
        ? state.metaLatencyMs
        : type === "history"
          ? state.historyLatencyMs
          : 0;

    if (latency > 0) {
      await delay(latency);
    }

    const failure =
      type === "meta"
        ? state.failMeta
        : type === "history"
          ? state.failHistory
          : null;

    if (failure) {
      res.statusCode = failure.status || 502;
      if (typeof failure.body === "string") {
        res.setHeader("Content-Type", "text/html");
        res.end(failure.body);
      } else {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(failure.body));
      }
      return;
    }

    res.setHeader("Content-Type", "application/json");

    if (type === "meta") {
      state.metaRequests += 1;
      res.end(
        JSON.stringify({
          data: {
            repositoryOwner: {
              __typename: "User",
              repository: meta,
            },
          },
        }),
      );
      return;
    }

    if (type === "userId") {
      state.userIdRequests += 1;
      res.end(JSON.stringify({ data: { user: { id: userId } } }));
      return;
    }

    if (type === "history") {
      const after = body.variables?.after;
      const index = after
        ? parseInt(String(after).replace("cursor-", ""), 10)
        : 0;
      const page = state.historyPages[index];

      if (!page) {
        res.statusCode = 500;
        res.end(
          JSON.stringify({
            errors: [{ message: "missing history page" }],
          }),
        );
        return;
      }

      state.historyRequests += 1;
      const hasNextPage = index < state.historyPages.length - 1;

      res.end(
        JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: {
                target: {
                  history: {
                    pageInfo: {
                      hasNextPage,
                      endCursor: hasNextPage ? `cursor-${index + 1}` : null,
                    },
                    nodes: page,
                  },
                },
              },
            },
          },
        }),
      );
      return;
    }

    res.statusCode = 400;
    res.end(JSON.stringify({ errors: [{ message: "unknown query" }] }));
  });

  return {
    state,
    listen: () =>
      new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve(`http://127.0.0.1:${server.address().port}/graphql`);
        });
      }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      }),
    setHistoryPages: (pages) => {
      state.historyPages = pages;
    },
    setFailMeta: (value) => {
      state.failMeta = value;
    },
    setFailHistory: (value) => {
      state.failHistory = value;
    },
  };
};

export { createMockGitHub };
export default createMockGitHub;
```

- [ ] **Step 3: Write the mock Camo proxy**

```js
// tests/e2e/prewarm/harness/camo.js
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
```

- [ ] **Step 4: Write the mock Vercel function server**

```js
// tests/e2e/prewarm/harness/vercel.js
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
```

- [ ] **Step 5: Write the E2E Jest config**

```js
// jest.prewarm.config.js
export default {
  clearMocks: true,
  transform: {},
  testEnvironment: "node",
  coverageProvider: "v8",
  testMatch: ["<rootDir>/tests/e2e/prewarm/**/*.test.js"],
  setupFiles: ["<rootDir>/tests/e2e/prewarm/harness/setup.js"],
  testTimeout: 30_000,
};
```

- [ ] **Step 6: Commit the harness**

```bash
git add tests/e2e/prewarm/harness jest.prewarm.config.js
git commit -m "test: add prewarm e2e harness"
```

---

## Task 9: Production-like E2E Scenarios

**Files:**

- Create: `tests/e2e/prewarm/prewarm.e2e.test.js`

- [ ] **Step 1: Write the E2E test**

```js
// tests/e2e/prewarm/prewarm.e2e.test.js
import { jest } from "@jest/globals";
import { expect, it, describe, afterEach } from "@jest/globals";
import { createPrewarmService } from "../../../src/prewarm/service.js";
import { createMockGitHub } from "./harness/github.js";
import { createMockCamo } from "./harness/camo.js";
import { createMockVercel } from "./harness/vercel.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ENTRY = {
  key: "diekgbbtt/airthe",
  owner: "Diekgbbtt",
  repo: "AIRTHE",
  refreshSeconds: 60,
};

let stacks = [];

const startStack = async ({
  githubOptions = {},
  serviceOptions = {},
  camoOptions = {},
  streamOptions,
  maxDurationMs,
} = {}) => {
  const github = createMockGitHub(githubOptions);
  const githubUrl = await github.listen();
  process.env.GITHUB_GRAPHQL_URL = githubUrl;

  const service = createPrewarmService({
    entries: [ENTRY],
    tickMs: 50,
    concurrency: 1,
    logger: { log: jest.fn(), error: jest.fn() },
    ...serviceOptions,
  });
  const vercel = createMockVercel({
    prewarmService: service,
    streamOptions,
    maxDurationMs,
  });
  const vercelUrl = await vercel.listen();
  const camo = createMockCamo({
    inactivityTimeoutMs: 4000,
    ...camoOptions,
  });
  const cardUrl = `${vercelUrl}/pin?username=Diekgbbtt&repo=AIRTHE`;

  const stack = { github, service, vercel, camo, cardUrl };
  stacks.push(stack);
  return stack;
};

const closeStack = async (stack) => {
  await stack.service.stop();
  await Promise.all([stack.github.close(), stack.vercel.close()]);
};

afterEach(async () => {
  const current = stacks;
  stacks = [];
  await Promise.all(current.map(closeStack));
  delete process.env.GITHUB_GRAPHQL_URL;
});

describe("prewarmed repo cards", () => {
  it("serves a pre-warmed card from memory", async () => {
    const pages = Array.from({ length: 22 }, () => [
      { additions: 100, deletions: 10 },
    ]);
    const stack = await startStack({
      githubOptions: { historyPages: pages, latencyMs: 20 },
    });

    await stack.service.refreshAll();

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toContain("image/svg+xml");
    expect(result.body).toContain("commitscoladded");
    expect(result.body).toContain("2.2k");
    expect(result.firstByteMs).toBeLessThan(4000);
    expect(result.totalMs).toBeLessThan(60_000);
    expect(result.headers["cache-control"]).toContain("s-maxage=60");
  });

  it("streams a cold configured repository", async () => {
    const pages = Array.from({ length: 22 }, () => [
      { additions: 100, deletions: 10 },
    ]);
    const stack = await startStack({
      githubOptions: {
        historyPages: pages,
        historyLatencyMs: 100,
      },
    });

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.firstByteMs).toBeLessThan(4000);
    expect(
      result.chunks.some((chunk) => chunk.body.includes("keep-alive")),
    ).toBe(true);
    expect(result.body).toContain("2.2k");
    expect(result.headers["cache-control"]).toContain("s-maxage=60");
  });

  it("refreshes on the configured period", async () => {
    const logger = { log: jest.fn(), error: jest.fn() };
    const stack = await startStack({
      githubOptions: {
        historyPages: [[{ additions: 10, deletions: 5 }]],
      },
      serviceOptions: {
        entries: [{ ...ENTRY, refreshSeconds: 1 }],
        logger,
      },
    });

    stack.service.start();
    await stack.service.whenIdle();

    let result = await stack.camo.fetchCard(stack.cardUrl);
    expect(result.body).toContain(">10<");

    stack.github.setHistoryPages([[{ additions: 20, deletions: 8 }]]);
    await delay(1200);
    stack.service.tick();
    await stack.service.whenIdle();

    result = await stack.camo.fetchCard(stack.cardUrl);
    expect(result.body).toContain(">20<");
  });

  it("keeps stale data when a refresh fails", async () => {
    const logger = { log: jest.fn(), error: jest.fn() };
    const stack = await startStack({
      githubOptions: {
        historyPages: [[{ additions: 10, deletions: 5 }]],
      },
      serviceOptions: {
        entries: [{ ...ENTRY, refreshSeconds: 1 }],
        logger,
      },
    });

    stack.service.start();
    await stack.service.whenIdle();

    stack.github.setFailHistory({ status: 502, body: "bad gateway" });
    await delay(1200);
    stack.service.tick();
    await stack.service.whenIdle();

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.body).toContain(">10<");
    expect(logger.error).toHaveBeenCalled();
  });

  it("returns an error card when metadata fails", async () => {
    const stack = await startStack({
      githubOptions: {
        historyPages: [[{ additions: 10, deletions: 5 }]],
        failMeta: {
          status: 200,
          body: {
            data: null,
            errors: [{ message: "Could not resolve to a Repository" }],
          },
        },
      },
    });

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.body).toContain("Something went wrong");
    expect(result.body).not.toContain('data-testid="main-card-body"');
  });

  it("closes with zero LOC when the history query fails after the prefix", async () => {
    const stack = await startStack({
      githubOptions: {
        historyPages: [[{ additions: 10, deletions: 5 }]],
        historyLatencyMs: 1500,
        failHistory: { status: 502, body: "bad gateway" },
      },
    });

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.body).toContain("A pre-warmed repository");
    expect(result.body).toMatch(/data-testid="commitscoladded"[\s\S]*?>0</);
    expect(result.body).toMatch(/data-testid="commitscoldeleted"[\s\S]*?>0</);
  });

  it("keeps Camo alive with heartbeat chunks", async () => {
    const slow = await startStack({
      githubOptions: {
        historyPages: [[{ additions: 10, deletions: 5 }]],
        metaLatencyMs: 2500,
      },
      camoOptions: { inactivityTimeoutMs: 1000 },
      streamOptions: {
        fastPathMs: 0,
        heartbeatMs: 60_000,
        maxMs: 5000,
      },
    });

    const timedOut = await slow.camo.fetchCard(slow.cardUrl);
    expect(timedOut.status).toBe(504);

    const alive = await startStack({
      githubOptions: {
        historyPages: [[{ additions: 10, deletions: 5 }]],
        metaLatencyMs: 2500,
      },
      camoOptions: { inactivityTimeoutMs: 1000 },
      streamOptions: {
        fastPathMs: 0,
        heartbeatMs: 200,
        maxMs: 5000,
      },
    });

    const keptAlive = await alive.camo.fetchCard(alive.cardUrl);

    expect(keptAlive.status).toBe(200);
    expect(
      keptAlive.chunks.some((chunk) => chunk.body.includes("keep-alive")),
    ).toBe(true);
  });
});
```

- [ ] **Step 2: Run the E2E suite and confirm it passes**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js --config jest.prewarm.config.js --runInBand
```

Expected: PASS, 7 tests.

- [ ] **Step 3: Commit**

```bash
git add tests/e2e/prewarm/prewarm.e2e.test.js
git commit -m "test: cover prewarm streaming and refresh scenarios"
```

---

## Task 10: Configuration, Documentation, and Verification

**Files:**

- Create: `config/warm-repos.jsonl`
- Create: `docs/prewarm.md`
- Modify: `vercel.json`
- Modify: `package.json`

- [ ] **Step 1: Add the example configuration**

```jsonl
{"repo":"Diekgbbtt/AIRTHE","refresh_seconds":21600}
{"repo":"Diekgbbtt/readme-update-coding-stats","refresh_seconds":86400}
```

- [ ] **Step 2: Add the documentation**

````markdown
# Pre-warmed repositories

The `/pin` endpoint can keep selected repositories warm in memory.
A warm entry serves from memory without a GitHub request.
A cold configured entry streams the SVG prefix and keeps the connection alive until the LOC fetch finishes.

## Configuration

The configuration file is JSONL.
Each non-blank line is one JSON object.

```jsonl
{"repo":"Diekgbbtt/AIRTHE","refresh_seconds":21600}
{"repo":"Diekgbbtt/readme-update-coding-stats","refresh_seconds":86400}
```

Fields:

- `repo` is required.
  It must be `owner/name`.
  The key is case-insensitive.
- `refresh_seconds` is required.
  It must be an integer of at least 60.

The default path is `config/warm-repos.jsonl`.
Set `WARM_REPOS_FILE` to use another path.
A missing file disables pre-warming and writes one log line.
An invalid file fails startup.

## Environment variables

- `WARM_REPOS_FILE`: configuration path.
- `WARM_CONCURRENCY`: maximum concurrent refreshes.
  The default is 1.
- `PREWARM_STREAM_MAX_MS`: maximum stream duration.
  The default is 55000.
- `GITHUB_GRAPHQL_URL`: GraphQL endpoint.
  The default is `https://api.github.com/graphql`.
- `PAT_1` to `PAT_n`: GitHub tokens.
  The retryer uses them in order.

## Refresh behavior

The service loads the configuration at startup.
It warms every entry in the background.
The scheduler ticks every 30 seconds.
Each entry refreshes after its own `refresh_seconds`.
Only one refresh runs per entry at a time.
A failed refresh keeps the old data and backs off.
The backoff is `min(60 * 2^(failures - 1), refresh_seconds)` seconds.

On Vercel the scheduler can be frozen between requests.
The handler checks freshness on every request.
A stale entry serves its old data and starts a background refresh.

## Cache behavior

A full response for a pre-warmed entry uses:

```text
Cache-Control: public, max-age=60, s-maxage=<refresh_seconds>, stale-while-revalidate=<refresh_seconds>
```

A streamed response uses:

```text
Cache-Control: public, max-age=60, s-maxage=60, stale-while-revalidate=60
```

The short stream cache prevents a zero-LOC close from being cached for a full refresh period.
Non-configured repositories keep the existing `cache_seconds` behavior.

## Streaming behavior

The handler waits up to 1000 milliseconds for the full card.
If the card is ready, it sends one response.
If the card is not ready, it flushes the headers and starts the heartbeat.
It writes the prefix when metadata arrives.
It writes `<!-- keep-alive -->` every 1000 milliseconds.
It writes the suffix when the LOC fetch finishes.
If the LOC fetch fails or times out, it closes with a valid card that shows zero LOC.

GitHub Camo uses a socket inactivity timeout.
The heartbeat resets that timer.
Camo pipes chunked responses and accepts `image/svg+xml`.
Camo rejects bodies above 5 MiB.
The card is far below that limit.

## Serverless limits

The Vercel function limit is 60 seconds.
The stream limit is 55 seconds.
A cold large repository can take 35 to 47 seconds.
The heartbeat keeps Camo connected during that time.

## Tests

Run the unit tests:

```bash
npm test
```

Run the pre-warm E2E tests:

```bash
npm run test:prewarm
```

The E2E tests use mock GitHub, Camo, and Vercel servers.
They do not call GitHub or Vercel.
````

- [ ] **Step 3: Update `vercel.json`**

```json
{
  "functions": {
    "api/*.js": {
      "memory": 128,
      "maxDuration": 60,
      "includeFiles": "config/**"
    }
  },
  "redirects": [
    {
      "source": "/",
      "destination": "https://github.com/diekgbbtt/readme-update-coding-stats"
    }
  ]
}
```

- [ ] **Step 4: Add the `test:prewarm` script**

In `package.json`, add this line after `test:e2e`:

```json
    "test:prewarm": "node --experimental-vm-modules node_modules/jest/bin/jest.js --config jest.prewarm.config.js --runInBand",
```

- [ ] **Step 5: Run the full unit suite**

Run:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand
```

Expected: PASS.
The existing 231 tests and the new unit tests pass.

- [ ] **Step 6: Run the pre-warm E2E suite**

Run:

```bash
npm run test:prewarm
```

Expected: PASS, 7 tests.

- [ ] **Step 7: Run lint and formatting**

Run:

```bash
npm run lint
npx prettier --check .
```

Expected: both pass.

- [ ] **Step 8: Commit**

```bash
git add config/warm-repos.jsonl docs/prewarm.md vercel.json package.json
git commit -m "docs: document prewarmed repositories and raise function limit"
```

---

## Self-Review

Spec coverage:

- JSONL bootstrap: Task 1 and Task 3.
- In-memory store: Task 2.
- Per-repo refresh period: Task 2 and Task 3.
- Background warm with in-flight deduplication: Task 2 and Task 3.
- Metadata prefix and heartbeat: Task 4 and Task 6.
- Zero-LOC close: Task 6.
- `/pin` only: Task 7.
- Non-configured behavior preserved: Task 7.
- Refresh-driven cache: Task 7.
- Short stream cache: Task 7.
- Vercel and Camo constraints: Task 8 and Task 9.
- Configuration and docs: Task 10.

Placeholder scan:

- No TBD, TODO, or "implement later" steps.
- Every code step contains the code to apply.
- Every test step contains the test code.

Type consistency:

- `WarmRepo` uses `key`, `owner`, `repo`, and `refreshSeconds`.
- `PrewarmEntry` uses the same fields plus cache and promise state.
- `createPrewarmService` accepts `entries` and `configPath`.
- `createPinHandler` accepts `prewarmService` and `streamOptions`.
- `sendStreamedRepoCard` accepts `renderParts`, `renderError`, and the three cache headers.
- `renderRepoCardParts` returns `prefix` and `renderSuffix`.
- `Card.renderParts` returns `prefix` and `suffix`.
