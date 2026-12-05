# Pre-warmed repositories

The `/pin` endpoint keeps selected repositories fully warm in memory.
A request for a seeded repository renders directly from memory.
The server collects metadata and LOC for every seeded repository at bootstrap.
After bootstrap, refreshes run in the background.

## Bootstrap

`express.js` waits for `warmAll()` before it starts listening.
The first request therefore hits the cache.
A failed bootstrap fetch is logged.
The server still starts.
The failed repository is retried according to the backoff.

On serverless, the first request for an uncached seeded repository waits for the full fetch.
The result is cached for later requests.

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
  Set it to 2 to warm two repositories in parallel.
- `GITHUB_GRAPHQL_URL`: GraphQL endpoint.
  The default is `https://api.github.com/graphql`.
- `PAT_1` to `PAT_n`: GitHub tokens.
  The retryer uses them in order.

## Refresh behavior

The service loads the configuration at startup.
Bootstrap warms every entry.
The scheduler ticks every 30 seconds.
Each entry refreshes after its own `refresh_seconds`.
Only one refresh runs per entry at a time.
A failed refresh keeps the old data and backs off.

The backoff is `min(60 * 2^(failures - 1), refresh_seconds)` seconds.

On Vercel the scheduler can be frozen between requests.
The handler checks freshness on every request.
A stale entry serves its old data and starts a background refresh.

## Cache behavior

A seeded response uses:

```text
Cache-Control: public, max-age=60, s-maxage=<refresh_seconds>, stale-while-revalidate=<refresh_seconds>
```

A cold seeded response uses the same header after the full fetch completes.
An error uses the standard error cache header.
Non-configured repositories keep the existing `cache_seconds` behavior.

## Production deployment

The production card is served by the Express app at `https://staging-bubble.com`.
The app runs as the `github-readme-stats` systemd service.
It binds to `127.0.0.1:9000`.
nginx proxies HTTPS to it.
The service warms every configured repository before it starts listening.
Certificate renewal uses the nginx webroot at `/var/www/html`.

To deploy the latest `master`:

```bash
cd /home/ubuntu/github-readme-stats
git fetch origin
git reset --hard origin/master
sudo systemctl restart github-readme-stats
```

The restart repeats the bootstrap.
Wait for the `[prewarm] bootstrap finished` log line before testing.

## Vercel alternative

The Vercel deployment remains available.
The Vercel function limit is 60 seconds.
A cold large repository can take 35 to 47 seconds.
On a long-lived server, bootstrap removes that fetch from the request path.
On Vercel, the first request for an uncached seeded repository can still take that long.
Camo may time out that first request.
Later requests hit the in-memory cache.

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
