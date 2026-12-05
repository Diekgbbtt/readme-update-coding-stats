# Pre-warmed repositories

The `/pin` endpoint can keep selected repositories warm in memory.
A warm entry serves from memory without a GitHub request.
A cold configured entry streams the SVG prefix and keeps the connection alive until the LOC fetch finishes.

## Configuration

The configuration file is JSONL.
Each non-blank line is one JSON object.

```jsonl
{"repo":"Diekgbbtt/AIRTHE","refresh_seconds":21600}
{"repo":"Diekgbbtt/readme-update-coding-stats","refresh_seconds":86400}
```

Fields:

- `repo` is required.
  It must be `owner/name`.
  The key is case-insensitive.
- `refresh_seconds` is required.
  It must be an integer of at least 60.

The default path is `config/warm-repos.jsonl`.
Set `WARM_REPOS_FILE` to use another path.
A missing file disables pre-warming and writes one log line.
An invalid file fails startup.

## Environment variables

- `WARM_REPOS_FILE`: configuration path.
- `WARM_CONCURRENCY`: maximum concurrent refreshes.
  The default is 1.
- `PREWARM_STREAM_MAX_MS`: maximum stream duration.
  The default is 55000.
- `GITHUB_GRAPHQL_URL`: GraphQL endpoint.
  The default is `https://api.github.com/graphql`.
- `PAT_1` to `PAT_n`: GitHub tokens.
  The retryer uses them in order.

## Refresh behavior

The service loads the configuration at startup.
It warms every entry in the background.
The scheduler ticks every 30 seconds.
Each entry refreshes after its own `refresh_seconds`.
Only one refresh runs per entry at a time.
A failed refresh keeps the old data and backs off.

The backoff is `min(60 * 2^(failures - 1), refresh_seconds)` seconds.

On Vercel the scheduler can be frozen between requests.
The handler checks freshness on every request.
A stale entry serves its old data and starts a background refresh.

## Cache behavior

A full response for a pre-warmed entry uses:

```text
Cache-Control: public, max-age=60, s-maxage=<refresh_seconds>, stale-while-revalidate=<refresh_seconds>
```

A streamed response uses:

```text
Cache-Control: public, max-age=60, s-maxage=60, stale-while-revalidate=60
```

The short stream cache prevents a zero-LOC close from being cached for a full refresh period.
Non-configured repositories keep the existing `cache_seconds` behavior.

## Streaming behavior

The handler waits up to 1000 milliseconds for the full card.
If the card is ready, it sends one response.
If the card is not ready, it flushes the headers and starts the heartbeat.
It writes the prefix when metadata arrives.
It writes `<!-- keep-alive -->` every 1000 milliseconds.
It writes the suffix when the LOC fetch finishes.
If the LOC fetch fails or times out, it closes with a valid card that shows zero LOC.

GitHub Camo uses a socket inactivity timeout.
The heartbeat resets that timer.
Camo pipes chunked responses and accepts `image/svg+xml`.
Camo rejects bodies above 5 MiB.
The card is far below that limit.

## Serverless limits

The Vercel function limit is 60 seconds.
The stream limit is 55 seconds.
A cold large repository can take 35 to 47 seconds.
The heartbeat keeps Camo connected during that time.

## Tests

Run the unit tests:

```bash
npm test
```

Run the pre-warm E2E tests:

```bash
npm run test:prewarm
```

The E2E tests use mock GitHub, Camo, and Vercel servers.
They do not call GitHub or Vercel.
