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
