// @ts-check
import { retryer } from "../common/retryer.js";
import { CustomError, MissingParamError, request } from "../common/utils.js";

/**
 * @typedef {import('axios').AxiosRequestHeaders} AxiosRequestHeaders Axios request headers.
 * @typedef {import('axios').AxiosResponse} AxiosResponse Axios response.
 */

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

/**
 * Validate a GitHub GraphQL response before reading its payload.
 *
 * @param {AxiosResponse} res The response.
 * @returns {void}
 */
const assertValidResponse = (res) => {
  if (!res || res.status < 200 || res.status >= 300) {
    throw new CustomError(
      `GitHub API request failed with status ${res?.status ?? "unknown"}`,
      CustomError.GITHUB_REST_API_ERROR,
    );
  }

  if (res.data?.errors?.length) {
    throw new CustomError(
      res.data.errors[0].message || "GitHub GraphQL error",
      CustomError.GRAPHQL_ERROR,
    );
  }

  if (!res.data?.data) {
    throw new CustomError(
      "GitHub API returned no data",
      CustomError.GRAPHQL_ERROR,
    );
  }
};

/**
 * @typedef {import("./types").RepositoryCommitsData} RepositoryCommitsData Repository data.
 */

/**
 * Fetch additions and deletions by the user from the default branch.
 *
 * The default branch is the main trunk. It is expected to hold the significant
 * work done in the repository. Commit history is paginated because a single
 * GraphQL request has a node and timeout limit.
 *
 * @param {string} username GitHub username.
 * @param {string} reponame GitHub repository name.
 * @param {{signal?: AbortSignal}} [options] Fetch options.
 * @returns {Promise<RepositoryCommitsData>} Repository data.
 */
const fetchRepoCommits = async (username, reponame, { signal } = {}) => {
  const q_id = `
  query ($login: String!) {
    user(login: $login) {
      id
    }
  }
  `;

  const resId = await retryer(withSignal(signal), {
    query: q_id,
    variables: { login: username },
  });

  assertValidResponse(resId);

  const id = resId.data.data.user?.id;

  if (!id) {
    throw new Error("Not found");
  }

  const q = `
  query ($login: String!, $repo: String!, $id: ID!, $after: String) {
    repository(owner: $login, name: $repo) {
      defaultBranchRef {
        target {
          ... on Commit {
            history(first: 100, author: {id: $id}, after: $after) {
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                additions
                deletions
              }
            }
          }
        }
      }
    }
  }
  `;

  let additionsCount = 0;
  let deletionsCount = 0;
  let after = null;

  do {
    const res = await retryer(withSignal(signal), {
      query: q,
      variables: { login: username, repo: reponame, id, after },
    });

    assertValidResponse(res);

    const repository = res.data.data.repository;
    const history = repository?.defaultBranchRef?.target?.history;

    if (!repository) {
      throw new Error("Repository not found");
    }

    if (!history) {
      throw new Error("Repository default branch not found");
    }

    for (const commit of history.nodes) {
      additionsCount += commit.additions || 0;
      deletionsCount += commit.deletions || 0;
    }

    if (history.pageInfo.hasNextPage && !history.pageInfo.endCursor) {
      throw new Error("GitHub API returned an incomplete commit page");
    }

    after = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
  } while (after);

  return {
    additionsCount,
    deletionsCount,
  };
};

/**
 * @typedef {import("./types").RepositoryMetaData} RepositoryMetaData Repository data.
 */

/**
 * Fetch repository metadata.
 *
 * @param {string} username GitHub username.
 * @param {string} reponame GitHub repository name.
 * @param {{signal?: AbortSignal}} [options] Fetch options.
 * @returns {Promise<RepositoryMetaData>} Repository data.
 */
const fetchRepoMeta = async (username, reponame, { signal } = {}) => {
  const q = `
    fragment RepoInfo on Repository {
      name
      nameWithOwner
      isPrivate
      isArchived
      isTemplate
      stargazers {
        totalCount
      }
      description
      primaryLanguage {
        color
        id
        name
      }
      forkCount
    }
    query getRepo($login: String!, $repo: String!) {
      repositoryOwner(login: $login) {
        __typename
        repository(name: $repo) {
          ...RepoInfo
        }
      }
    }
  `;

  const res = await retryer(withSignal(signal), {
    query: q,
    variables: { login: username, repo: reponame },
  });

  assertValidResponse(res);

  const owner = res.data.data.repositoryOwner;

  if (!owner) {
    throw new Error("Not found");
  }

  if (!owner.repository || owner.repository.isPrivate) {
    throw new Error(
      owner.__typename === "Organization"
        ? "Organization Repository Not found"
        : "User Repository Not found",
    );
  }

  return {
    ...owner.repository,
    starCount: owner.repository.stargazers.totalCount,
  };
};

const urlExample = "/api/pin?username=USERNAME&amp;repo=REPO_NAME";

/**
 * @typedef {import("./types").RepositoryData} RepositoryData Repository data.
 */

/**
 * Fetch repository data.
 *
 * @param {string} username GitHub username.
 * @param {string} reponame GitHub repository name.
 * @param {{signal?: AbortSignal}} [options] Fetch options.
 * @returns {Promise<RepositoryData>} Repository data.
 */
const fetchRepo = async (username, reponame, options = {}) => {
  if (!username && !reponame) {
    throw new MissingParamError(["username", "repo"], urlExample);
  }
  if (!username) {
    throw new MissingParamError(["username"], urlExample);
  }
  if (!reponame) {
    throw new MissingParamError(["repo"], urlExample);
  }

  const repoMeta = await fetchRepoMeta(username, reponame, options);
  const repoCommits = await fetchRepoCommits(username, reponame, options);

  return {
    ...repoMeta,
    ...repoCommits,
  };
};

export { fetchRepo, fetchRepoCommits, fetchRepoMeta };
export default fetchRepo;
