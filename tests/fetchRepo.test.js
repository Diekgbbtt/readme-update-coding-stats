import "@testing-library/jest-dom";
import axios from "axios";
import MockAdapter from "axios-mock-adapter";
import { fetchRepo } from "../src/fetchers/repo.js";
import { expect, it, describe, afterEach } from "@jest/globals";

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

const userMetaResponse = {
  data: {
    repositoryOwner: {
      __typename: "User",
      repository: repoMeta,
    },
  },
};

const orgMetaResponse = {
  data: {
    repositoryOwner: {
      __typename: "Organization",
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

const mockGraphQL = (responses) => {
  const queue = [...responses];
  mock.onPost("https://api.github.com/graphql").reply(() => {
    const next = queue.shift();
    if (!next) {
      throw new Error("Unexpected GraphQL request");
    }
    return next;
  });
  return queue;
};

afterEach(() => {
  mock.reset();
});

describe("Test fetchRepo", () => {
  it("should fetch a user repo and sum default branch commits", async () => {
    const queue = mockGraphQL([
      [200, userMetaResponse],
      [200, userIdResponse],
      [
        200,
        historyResponse([{ additions: 10, deletions: 5 }], true, "cursor-1"),
      ],
      [200, historyResponse([{ additions: 15, deletions: 3 }])],
    ]);

    const repo = await fetchRepo("diekgbbtt", "tlsscanner");

    expect(repo).toStrictEqual({
      ...repoMeta,
      starCount: repoMeta.stargazers.totalCount,
      additionsCount: 25,
      deletionsCount: 8,
    });
    expect(queue).toHaveLength(0);
  });

  it("should fetch an organization repo", async () => {
    mockGraphQL([
      [200, orgMetaResponse],
      [200, userIdResponse],
      [200, historyResponse([{ additions: 25, deletions: 8 }])],
    ]);

    const repo = await fetchRepo("diekgbbtt", "tlsscanner");

    expect(repo).toStrictEqual({
      ...repoMeta,
      starCount: repoMeta.stargazers.totalCount,
      additionsCount: 25,
      deletionsCount: 8,
    });
  });

  it("should throw an error if the owner is not found", async () => {
    mockGraphQL([[200, { data: { repositoryOwner: null } }]]);

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).rejects.toThrow(
      "Not found",
    );
  });

  it("should throw an error if a user repo is null", async () => {
    mockGraphQL([
      [
        200,
        {
          data: {
            repositoryOwner: {
              __typename: "User",
              repository: null,
            },
          },
        },
      ],
    ]);

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).rejects.toThrow(
      "User Repository Not found",
    );
  });

  it("should throw an error if an organization repo is null", async () => {
    mockGraphQL([
      [
        200,
        {
          data: {
            repositoryOwner: {
              __typename: "Organization",
              repository: null,
            },
          },
        },
      ],
    ]);

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).rejects.toThrow(
      "Organization Repository Not found",
    );
  });

  it("should throw an error if the repository is private", async () => {
    mockGraphQL([
      [
        200,
        {
          data: {
            repositoryOwner: {
              __typename: "User",
              repository: { ...repoMeta, isPrivate: true },
            },
          },
        },
      ],
    ]);

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).rejects.toThrow(
      "User Repository Not found",
    );
  });

  it("should check GraphQL errors before reading data", async () => {
    mockGraphQL([
      [
        200,
        {
          data: null,
          errors: [{ message: "Could not resolve to a Repository" }],
        },
      ],
    ]);

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).rejects.toThrow(
      "Could not resolve to a Repository",
    );
  });

  it("should throw an error for a non-2xx HTTP response", async () => {
    mockGraphQL([[502, "<html>502 Bad Gateway</html>"]]);

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).rejects.toThrow(
      "GitHub API request failed with status 502",
    );
  });

  it("should check GraphQL errors on the user id request", async () => {
    mockGraphQL([
      [200, userMetaResponse],
      [
        200,
        {
          data: { user: null },
          errors: [{ message: "Could not resolve to a User" }],
        },
      ],
    ]);

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).rejects.toThrow(
      "Could not resolve to a User",
    );
  });

  it("should throw an error if the default branch is missing", async () => {
    mockGraphQL([
      [200, userMetaResponse],
      [200, userIdResponse],
      [200, { data: { repository: { defaultBranchRef: null } } }],
    ]);

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).rejects.toThrow(
      "Repository default branch not found",
    );
  });

  it("should return zero when the default branch has no user commits", async () => {
    mockGraphQL([
      [200, userMetaResponse],
      [200, userIdResponse],
      [200, historyResponse([])],
    ]);

    const repo = await fetchRepo("diekgbbtt", "tlsscanner");

    expect(repo).toStrictEqual({
      ...repoMeta,
      starCount: repoMeta.stargazers.totalCount,
      additionsCount: 0,
      deletionsCount: 0,
    });
  });

  it("should throw an error if a commit page is incomplete", async () => {
    mockGraphQL([
      [200, userMetaResponse],
      [200, userIdResponse],
      [200, historyResponse([{ additions: 1, deletions: 1 }], true, null)],
    ]);

    await expect(fetchRepo("diekgbbtt", "tlsscanner")).rejects.toThrow(
      "GitHub API returned an incomplete commit page",
    );
  });
});
