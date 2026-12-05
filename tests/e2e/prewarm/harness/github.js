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
