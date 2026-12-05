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
