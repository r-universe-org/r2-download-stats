# r2-download-stats

Cloudflare Worker that serves the `r-universe-cdn` R2 bucket on
`r2.ropensci.org` (taking over from the plain R2 custom domain) and records
download counts per universe, entirely within Cloudflare:

```
download GET ──► Worker (route r2.ropensci.org/*) ──► edge cache / R2 binding
                    │ writeDataPoint()  (non-blocking)
                    ▼
        Workers Analytics Engine  (~90 day retention, sampled)
                    │ daily cron: SQL API query, upsert last 7 days
                    ▼
             D1: daily_downloads  (permanent history)
                    │
                    ▼
        GET https://r2.ropensci.org/stats/downloads?universe=ropensci
        → [{"month": "2026-08", "universe": "ropensci", "downloads": 12345}, ...]
```

The `universe` is read from the R2 object's custom metadata (set by
`deploy-r2.sh`), which is only accessible via the R2 binding — it is not
exposed on the public custom domain. On edge-cache hits the worker reads it
back from the `x-amz-meta-universe` header stored with the cached response.

## Performance

Downloads are streamed, never buffered: `bucket.get()` resolves after the
header roundtrip and the body pipes through. Since objects are content-addressed
(sha256 keys), full downloads are also cached at the edge with their existing
`immutable` cache-control — previously every request hit R2 (`cf-cache-status:
DYNAMIC`), so repeat downloads get faster and Class B operations go down.
The worker runs before the cache, so cache hits are still counted.

## Deploy

Requires the $5/month Workers Paid plan (for Analytics Engine).

1. Create the D1 database and paste the returned `database_id` into
   `wrangler.jsonc`, then create the table:

   ```sh
   wrangler d1 create r-universe-download-stats
   wrangler d1 execute r-universe-download-stats --remote --file schema.sql
   ```

2. Create an API token (dash → My Profile → API Tokens) with permission
   **Account Analytics: Read** on this account, for the cron job to query
   the Analytics Engine SQL API:

   ```sh
   wrangler secret put CF_API_TOKEN
   ```

3. Deploy (this atomically attaches the route, replacing the plain custom
   domain serving):

   ```sh
   wrangler deploy
   ```

   To roll back to the plain R2 custom domain: `wrangler delete` (or remove
   the route in the dash). Nothing else changes; the custom domain config
   stays in place underneath.

4. Verify: download a package and check the counter:

   ```sh
   curl -sI https://r2.ropensci.org/<some-sha256>   # expect 200 + cf-cache-status
   # after a minute, query AE directly:
   curl -s "https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/analytics_engine/sql" \
     -H "Authorization: Bearer $CF_API_TOKEN" \
     -d "SELECT index1, SUM(_sample_interval) FROM r_universe_downloads GROUP BY index1"
   ```

   The `/stats/downloads` endpoint stays empty until the first cron run;
   trigger one manually with:

   ```sh
   wrangler triggers deploy && curl "https://r2.ropensci.org/cdn-cgi/handler/scheduled" # or use dash "Trigger event"
   ```

## Notes and caveats

- **No retroactive data**: counting starts when the worker is deployed.
- Analytics Engine **samples** at high volume; `SUM(_sample_interval)`
  corrects for this, so monthly numbers are statistically accurate estimates,
  not exact counts.
- Counts are raw GETs (bots, mirrors and CI included). The user-agent and
  country are stored as blobs in AE, so bot filtering or per-country stats
  can be added to the cron query later. The object key (sha256) is also
  stored, so per-package stats are possible by joining against mongo.
- Only full downloads count: Range requests (resumed/segmented downloads)
  and 304 responses are excluded.
- Downloads of files that have expired from R2 (>100 days old) fall back to
  `cdn.r-universe.dev` (GridFS via the express app) and are not counted here.
- Worker requests cost ~$0.30/million after the included 10M/month.
