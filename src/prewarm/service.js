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
  concurrency = Math.max(
    1,
    parseInt(process.env.WARM_CONCURRENCY || "1", 10) || 1,
  ),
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
    enqueueRefresh: enqueue,
    warmAll: refreshAll,
    refreshAll,
    whenIdle,
    tick,
    start({ warm = true } = {}) {
      if (started) {
        return service;
      }
      started = true;
      if (service.enabled) {
        if (warm) {
          refreshAll().catch(() => {});
        }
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
