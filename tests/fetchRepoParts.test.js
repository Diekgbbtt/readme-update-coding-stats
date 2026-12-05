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
