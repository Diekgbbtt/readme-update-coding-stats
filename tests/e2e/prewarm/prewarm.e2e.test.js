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

describe("bootstrapped repo cards", () => {
  it("serves a bootstrapped card from cache", async () => {
    const pages = Array.from({ length: 22 }, () => [
      { additions: 100, deletions: 10 },
    ]);
    const stack = await startStack({
      githubOptions: { historyPages: pages, latencyMs: 20 },
    });

    await stack.service.warmAll();

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toContain("image/svg+xml");
    expect(result.body).toContain("commitscoladded");
    expect(result.body).toContain("2.2k");
    expect(result.firstByteMs).toBeLessThan(1000);
    expect(result.totalMs).toBeLessThan(1000);
    expect(result.headers["cache-control"]).toContain("s-maxage=60");
  });

  it("does not call GitHub on a cached request", async () => {
    const stack = await startStack();
    await stack.service.warmAll();

    const metaRequests = stack.github.state.metaRequests;
    const historyRequests = stack.github.state.historyRequests;

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(stack.github.state.metaRequests).toBe(metaRequests);
    expect(stack.github.state.historyRequests).toBe(historyRequests);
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

    await stack.service.warmAll();
    stack.service.start({ warm: false });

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

    await stack.service.warmAll();
    stack.service.start({ warm: false });

    stack.github.setFailHistory({ status: 502, body: "bad gateway" });
    await delay(1200);
    stack.service.tick();
    await stack.service.whenIdle();

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.body).toContain(">10<");
    expect(logger.error).toHaveBeenCalled();
  });

  it("returns an error card when bootstrap fails", async () => {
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

    await stack.service.warmAll();

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.body).toContain("Something went wrong");
    expect(result.body).not.toContain('data-testid="main-card-body"');
  });

  it("awaits a cold seeded repo when bootstrap did not run", async () => {
    const stack = await startStack({
      githubOptions: {
        historyPages: [
          [{ additions: 10, deletions: 5 }],
          [{ additions: 20, deletions: 8 }],
        ],
        historyLatencyMs: 100,
      },
    });

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.body).toMatch(/data-testid="commitscoladded"[^>]*>30</);
    expect(result.body).toMatch(/data-testid="commitscoldeleted"[^>]*>13</);
  });

  it("avoids the Camo timeout by warming before the request", async () => {
    const stack = await startStack({
      githubOptions: {
        historyPages: [[{ additions: 10, deletions: 5 }]],
        historyLatencyMs: 3000,
      },
      camoOptions: { inactivityTimeoutMs: 1000 },
    });

    await stack.service.warmAll();

    const result = await stack.camo.fetchCard(stack.cardUrl);

    expect(result.status).toBe(200);
    expect(result.firstByteMs).toBeLessThan(1000);
    expect(result.body).toContain(">10<");
  });
});
