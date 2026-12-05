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
