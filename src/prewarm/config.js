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
