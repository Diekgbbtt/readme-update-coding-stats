# Pre-warmed repositories and streamed repo cards

## Context

The repo card endpoint fetches repository metadata and default-branch LOC on demand.
A large repository such as `Diekgbbtt/AIRTHE` needs 22 sequential GraphQL pages.
A cold request takes 35 to 47 seconds.
GitHub Camo times out after about 3 to 12 seconds of socket inactivity.
The card therefore fails to render in a GitHub README on a cold cache.
The current 10-day card cache hides the problem only after one successful origin request.

This feature adds two capabilities:

- A pre-warm service that keeps selected repositories in memory and refreshes them on a per-repo schedule.
- A streamed response path that sends the SVG prefix early and keeps the connection active with heartbeat chunks.

The feature is based on the default-branch LOC collector from `fix/default-branch-loc`.

## Goals

- Load a list of repositories at bootstrap from a JSONL file.
- Keep the collected repository data in memory.
- Serve pre-warmed repo cards from memory with consistent cache hits.
- Refresh each repository at its own configured period.
- Stream the SVG prefix before the slow LOC fetch completes.
- Keep the connection active with valid SVG heartbeat chunks.
- Reproduce the production constraints in an end-to-end test harness.

## Non-goals

- No persistent storage across process restarts.
- No pre-warming for `/top-langs` or `/wakatime`.
- No incremental commit fetching.
- No real Vercel deployment in the test suite.
- No real GitHub request in the test suite.
- No change to the deploy-prep workflow in this feature.

## Definitions

- Pre-warmed repository: a repository listed in the JSONL configuration file.
- Refresh period: the number of seconds between full refreshes for one repository.
- Entry: the in-memory record for one pre-warmed repository.
- Prefix: the SVG content up to and including the repository description.
- Suffix: the footer group with language, stars, forks, additions, and deletions, plus the closing tags.
- Heartbeat: a valid SVG comment chunk that keeps the socket active.
- Stale: an entry whose `nextRefreshAt` is at or before the current time.

## Configuration

The configuration file is JSONL.
Each non-blank line is one JSON object.
Blank lines are ignored.

Schema:

```jsonl
{"repo":"Diekgbbtt/AIRTHE","refresh_seconds":21600}
{"repo":"Diekgbbtt/readme-update-coding-stats","refresh_seconds":86400}
```

Fields:

- `repo` is required.
  It must match `^[^/\s]+\/[^/\s]+$`.
  It is case-insensitive.
- `refresh_seconds` is required.
  It must be an integer of at least 60.
  The config loader accepts a `minRefreshSeconds` option.
  The default is 60.
  Tests set it to 1.

Rules:

- Duplicate repository keys are a configuration error.
- An invalid row is a configuration error.
- A missing file disables the feature and writes one log line.
- An unreadable file is a configuration error.
- The default path is `./config/warm-repos.jsonl`.
- The `WARM_REPOS_FILE` environment variable overrides the path.
- The configuration is read once at bootstrap.
- A restart reloads the file.

## Architecture

New modules:

- `src/prewarm/config.js` loads and validates the JSONL file.
- `src/prewarm/store.js` owns entries, staleness, and in-flight deduplication.
- `src/prewarm/service.js` owns bootstrap, scheduling, the refresh queue, backoff, and shutdown.
- `src/prewarm/stream.js` owns the streaming writer, heartbeat, and error close.

Changed modules:

- `src/common/utils.js` reads `GITHUB_GRAPHQL_URL` from the environment.
  The default remains `https://api.github.com/graphql`.
  The request function also accepts an optional timeout.
- `src/fetchers/repo.js` exports `fetchRepoMeta` and `fetchRepoCommits`.
  `fetchRepo` remains the full orchestrator.
  The fetchers accept an optional `AbortSignal`.
- `src/cards/repo.js` adds `renderRepoCardParts`.
  The function returns `{prefix, renderSuffix}`.
  `renderRepoCard` remains the full renderer and concatenates both parts.
- `src/common/Card.js` adds `renderParts`.
  The function accepts a body prefix and a body suffix.
  `render` remains the full renderer and concatenates both parts.
- `api/pin.js` exposes `createPinHandler({prewarmService})`.
  The default export uses the process-wide service.
- `src/app.js` creates the Express app from a handler and a service.
  `express.js` starts the app and the pre-warm service.
- `vercel.json` sets `maxDuration` to 60.

New files:

- `config/warm-repos.jsonl` is an example configuration.
- `docs/prewarm.md` documents the schema, cache behavior, and serverless limits.
- `tests/prewarm/*.test.js` contains unit tests.
- `tests/e2e/prewarm/*.test.js` contains the production-like E2E tests.
- `tests/e2e/prewarm/harness/*.js` contains the mock servers.
- `jest.prewarm.config.js` configures the E2E suite.
- `package.json` adds a `test:prewarm` script.

## Data model

Each entry has these fields:

```js
{
  key,                  // lowercase owner/name
  owner,                // original case
  repo,                 // original case
  refreshSeconds,       // integer
  meta,                 // RepositoryMetaData or undefined
  data,                 // RepositoryData or undefined
  fetchedAt,            // epoch milliseconds or undefined
  nextRefreshAt,        // epoch milliseconds
  refreshing,           // boolean
  metaPromise,          // Promise or undefined
  dataPromise,          // Promise or undefined
  consecutiveFailures,  // integer
  lastError,            // Error or undefined
}
```

`meta` is the repository metadata.
`data` is the metadata plus the LOC counts.
`data` is only set after both fetches succeed.

## Fetch split

A refresh starts both fetches in parallel:

1. Fetch metadata with `fetchRepoMeta`.
2. Fetch default-branch LOC with `fetchRepoCommits`.

The service stores `meta` when the metadata promise resolves.
The service stores `data` when both promises resolve.
If either fetch fails, the refresh fails.
If metadata succeeds and LOC fails, `meta` remains available for the zero-LOC close.

A cold request can use `meta` to stream the prefix while the LOC fetch is still running.
The full card always uses `data`.

## In-memory store

`get(key)` returns the entry for a key.
If the entry has data and is stale, `get` starts a background refresh and returns the stale data.
If the entry has data and is fresh, `get` returns the data.
If the entry has no data, `get` returns undefined.

`warm(key)` returns the entry data.
If the entry has data, it returns the data immediately.
If a refresh is in flight, it returns the in-flight promise.
Otherwise, it starts a refresh and returns its promise.

`warmMeta(key)` returns the entry metadata.
It follows the same in-flight deduplication rules.

Only one refresh runs per entry at a time.

## Refresh schedule

Each entry has its own `refresh_seconds`.
The scheduler ticks every 30 seconds.
On each tick, it enqueues every stale entry that is not refreshing.
The queue runs one refresh at a time by default.
The `WARM_CONCURRENCY` environment variable can raise the limit.

A successful refresh sets:

```text
fetchedAt = now
nextRefreshAt = now + refresh_seconds * 1000
consecutiveFailures = 0
lastError = undefined
```

A failed refresh keeps the old data.
It sets:

```text
consecutiveFailures = consecutiveFailures + 1
retryDelay = min(60 * 2^(consecutiveFailures - 1), refresh_seconds)
nextRefreshAt = now + retryDelay * 1000
lastError = error
```

The service logs every refresh failure.

## Bootstrap

The service loads the configuration at startup.
It creates one entry per row.
It starts a background warm for every entry without data.
The warm uses the same queue and concurrency limit.

The service factory accepts `entries`, `configPath`, `fetchRepoFn`, `logger`, `concurrency`, `tickMs`, `minRefreshSeconds`, and `now`.
The production entry point uses `configPath`.
Tests use `entries` and the overrides.
The default handler lazily creates a process-wide service on first use.
The Express entry point creates the service at startup and passes it to the app.

The HTTP server starts immediately.
It does not wait for the warm to finish.

A request for a warming entry awaits the in-flight metadata fetch.
It streams the prefix when metadata is ready.
It awaits the in-flight LOC fetch.
It streams the suffix when the LOC is ready.

On a long-lived server, the scheduler keeps entries fresh.
On Vercel, the scheduler may be frozen between requests.
The handler therefore checks staleness on every request.
A stale entry serves its old data and starts a refresh.

## HTTP behavior

### Pre-warmed fresh entry

The handler renders the full SVG from memory.
It sets the refresh-driven cache header.
It sends the full SVG in one response.

### Pre-warmed stale entry

The handler renders the full SVG from memory.
It sets the refresh-driven cache header.
It starts a background refresh.
It sends the full SVG in one response.

### Pre-warmed warming entry

The handler awaits the in-flight metadata fetch.
It sets the stream cache header.
It writes the headers and the SVG prefix.
It starts the heartbeat.
It awaits the in-flight LOC fetch.
It writes the suffix and ends the response.

### Non-configured entry

The handler keeps the existing on-demand path.
It calls `fetchRepo`.
It sends the full SVG in one response.
It does not write to the pre-warm store.
It uses the existing `cache_seconds` clamp from 1 day to 10 days.
This preserves the current behavior for every repository outside the configuration file.

### Cache headers

For pre-warmed full responses:

```text
Cache-Control: public, max-age=60, s-maxage=<refresh_seconds>, stale-while-revalidate=<refresh_seconds>
```

For streamed responses:

```text
Cache-Control: public, max-age=60, s-maxage=60, stale-while-revalidate=60
```

The short stream cache prevents a zero-LOC close from being cached for a full refresh period.
After the in-memory data is warm, the next request receives the full response and the refresh-driven header.
For non-configured full responses, the existing behavior remains.
For errors, the existing error cache header remains.

### Streaming

The handler sets these headers before the first write:

```text
Content-Type: image/svg+xml
Cache-Control: ...
X-Accel-Buffering: no
```

The writer waits up to 1000 milliseconds for the suffix.
If the suffix is ready, the handler calls `res.send(prefix + suffix)`.
This fast path preserves single-response behavior for small repositories.
If the suffix is not ready, the handler calls `res.flushHeaders()`.
It writes the prefix.
It writes `<!-- keep-alive -->` every 1000 milliseconds until the suffix is ready.
It writes the suffix.
It calls `res.end()`.
It clears the heartbeat in a `finally` block.

The heartbeat interval is shorter than the smallest observed Camo timeout.
Camo uses a socket inactivity timeout, so each heartbeat resets the timer.
Camo pipes chunked responses, so the chunks reach the client as they are written.

The handler waits up to 1000 milliseconds for the full card.
If the card is not ready, it flushes the headers and starts the heartbeat.
If metadata is still pending, heartbeat comments are written before the prefix.
An XML comment before the root `<svg>` element is valid.
If metadata fails after the flush, the handler writes the error SVG after the comments.
No card prefix is written in that case.

The handler stops streaming at `PREWARM_STREAM_MAX_MS`.
The default is 55000 milliseconds.
If the suffix is not ready at that point, the handler closes with a valid card that shows zero LOC.
The handler logs the timeout.

### Failure policy

- Metadata failure: send the normal error SVG.
  If the headers are already flushed, heartbeat comments may precede the error SVG.
  No card prefix is written.
- LOC failure after the prefix: close with a valid card that shows zero LOC and log the error.
- Refresh failure with stale data: keep serving stale data and retry with backoff.
- Client disconnect: clear the heartbeat, stop writing, and abort the in-flight fetch when a signal is available.
- Invalid query parameters: send the normal error SVG before any streaming.

## Rendering split

`renderRepoCardParts(repoMeta, options)` returns:

```js
{
  prefix,          // SVG opening through the repository description
  renderSuffix,    // function that accepts the full repository data
}
```

The prefix contains:

- The SVG opening tag.
- The title and description elements.
- The style block.
- The background rectangle.
- The card title.
- The main body opening.
- The repository description.

The suffix contains:

- The footer group with language, stars, forks, additions, and deletions.
- The closing main body tag.
- The closing SVG tag.

`renderRepoCard(repoData, options)` returns `prefix + renderSuffix(repoData)`.
The output must be byte-identical to the current renderer.
The existing renderer tests enforce this.

## Serverless constraints

- In-memory data is per instance.
- A cold start creates an empty store and starts a new warm.
- The scheduler may not run while the instance is frozen.
- The handler checks staleness on every request to compensate.
- The function limit is 60 seconds.
- The stream timeout is 55 seconds.
- A cold request may take up to 47 seconds for a large repository.
- The stream keeps Camo connected during that time.

## E2E harness

The harness has three mock servers.

### Mock GitHub GraphQL

The mock accepts POST requests at `/graphql`.
It detects the metadata query, the user id query, and the history query.
It returns the same JSON shapes as GitHub.
It supports:

- A configurable number of history pages.
- A configurable latency per page.
- A configurable number of commits per page.
- Configurable additions and deletions per commit.
- A GraphQL error on a selected request.
- An HTTP 502 on a selected request.

### Mock Camo

The mock fetches the card URL.
It enforces a socket inactivity timeout of 4000 milliseconds.
It enforces a total limit of 60000 milliseconds.
It accepts only `image/svg+xml`.
It records the first byte time, each chunk time, and the total time.
It returns 504 when the socket is idle for too long.
It returns the full body when the stream completes.

### Mock Vercel function

The mock runs the pin handler in an HTTP server.
It enforces a 60000 millisecond maximum duration.
It parses the query string into `req.query`.
It supports isolated instances for cold-start tests.

The harness sets `PAT_1=dummy` before it imports the app modules.
The retryer requires at least one token, and the mock GitHub server does not validate it.
The harness uses `GITHUB_GRAPHQL_URL` to point the fetcher at the mock GitHub server.
The harness uses `WARM_REPOS_FILE` or an in-memory entry list to configure the service.
The service factory accepts `tickMs` and `minRefreshSeconds` overrides for tests.
The production minimum refresh period is 60 seconds.
The test minimum is 1 second.
The harness does not use a real GitHub token.
The harness does not use a real Vercel deployment.

## Test scenarios

### Pre-warmed hit

1. Warm a repository with 22 history pages at 500 milliseconds per page.
2. Wait for the warm to finish.
3. Request the card through the mock Camo.
4. Assert HTTP 200.
5. Assert `image/svg+xml`.
6. Assert the LOC values.
7. Assert the first byte time is below 4000 milliseconds.
8. Assert the total time is below 60000 milliseconds.

### Cold stream

1. Configure the repository but do not warm it.
2. Request the card through the mock Camo.
3. Assert HTTP 200.
4. Assert the first byte time is below 4000 milliseconds.
5. Assert at least one heartbeat chunk arrives before the final history page.
6. Assert the final SVG is valid and shows the correct LOC.

### Refresh update

1. Warm a repository with a short refresh period.
2. Change the mock commit data.
3. Wait for the refresh period.
4. Request the card again.
5. Assert the new LOC values.

### Refresh failure

1. Warm a repository.
2. Make the mock GitHub server return 502.
3. Wait for the refresh period.
4. Request the card again.
5. Assert the stale data is served.
6. Assert the response is a valid SVG.
7. Assert the failure is logged.

### Metadata failure

1. Make the metadata query return a GraphQL error.
2. Request the card.
3. Assert the error SVG is returned.
4. Assert no card prefix is streamed.

### LOC failure

1. Make the history query fail.
2. Request the card.
3. Assert the prefix is streamed.
4. Assert the response closes with a valid SVG that shows zero LOC.

### Camo timeout guard

1. Configure the mock Camo with a 1000 millisecond inactivity timeout.
2. Delay the metadata response beyond the timeout.
3. Assert the mock Camo returns 504.
4. Enable the heartbeat.
5. Assert the same scenario returns 200.

## Unit tests

- `tests/prewarm/config.test.js` covers valid rows, invalid JSON, missing fields, duplicate keys, missing files, and unreadable files.
- `tests/prewarm/store.test.js` covers freshness, staleness, in-flight deduplication, success, failure, and backoff.
- `tests/prewarm/service.test.js` covers bootstrap, scheduling, concurrency, and shutdown.
- `tests/prewarm/stream.test.js` covers prefix, heartbeat, suffix, error close, timeout, and disconnect.
- `tests/renderRepoCardParts.test.js` proves that `renderRepoCard` equals the concatenated parts.
- `tests/fetchRepoParts.test.js` proves that the split fetchers and the full orchestrator agree.

## Acceptance criteria

- A valid JSONL file loads at bootstrap.
- An invalid JSONL file fails fast with a clear error.
- A missing JSONL file disables the feature with one log line.
- Pre-warmed repositories serve from memory.
- Each repository refreshes at its configured period.
- A failed refresh keeps the stale data and backs off.
- A cold repo streams the prefix before the LOC fetch completes.
- The heartbeat keeps the connection alive for the full fetch.
- The final SVG is valid in every success and failure path.
- Pre-warmed full responses use `s-maxage` equal to the refresh period.
- Streamed responses use a short cache to avoid caching a zero-LOC close.
- The existing 231 tests still pass.
- The fast path keeps their single-response mocks valid.
- The new unit tests pass.
- The new E2E tests pass with `npm run test:prewarm`.
- `vercel.json` contains `"maxDuration": 60`.

## Deploy-prep finding

`deploy-prep.py` is a deployment-prep helper.
It replaces the exact string `"maxDuration": 10` with `"maxDuration": 15`.
It is invoked by `deploy-prep.yml` only when the repository is `anuraghazra/github-readme-stats`.
The workflow is dormant in this fork.
It commits to a `vercel` branch and force-pushes it.
It does not deploy.
It does not override `"maxDuration": 60`, because the exact replacement string does not match.

This feature leaves the deploy-prep workflow unchanged.
`vercel.json` is the source of truth for the function limit in this fork.

## Open questions

None.
