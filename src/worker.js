/* Cloudflare Worker for r2.ropensci.org
 *
 * Serves the r-universe-cdn R2 bucket (replacing the plain R2 custom domain)
 * and counts downloads per universe using the 'universe' custom metadata on
 * each object:
 *
 *  - Every full GET is recorded in Workers Analytics Engine. writeDataPoint()
 *    is non-blocking and objects are streamed (never buffered), so this adds
 *    no meaningful latency over the plain custom domain.
 *  - Full downloads also populate the Cloudflare edge cache. Object keys are
 *    sha256 content hashes so cached copies can never be stale. The worker
 *    runs before the cache, so cache hits are counted too.
 *  - Analytics Engine only retains data for ~90 days, so a daily cron copies
 *    per-day per-universe totals into a D1 database for permanent history.
 *  - Monthly summaries: https://r2.ropensci.org/stats/downloads{?universe=}
 */

const SHA256_RE = /^[0-9a-f]{64}$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if(url.pathname === '/robots.txt'){
      return new Response('User-agent: *\nDisallow: /\n');
    }

    if(url.pathname === '/stats/downloads'){
      return serve_stats(url, env);
    }

    if(request.method !== 'GET' && request.method !== 'HEAD'){
      return new Response('Method Not Allowed', {status: 405, headers: {'allow': 'GET, HEAD'}});
    }

    const key = url.pathname.replace(/^\//, '');
    if(!SHA256_RE.test(key)){
      return new Response('File not found', {status: 404});
    }

    if(request.method === 'HEAD'){
      const obj = await env.CDN_BUCKET.head(key);
      if(!obj){
        return new Response(null, {status: 404});
      }
      return new Response(null, {headers: object_headers(obj)});
    }

    /* Only simple requests (no Range or If-*) go through the edge cache;
       everything else is answered by R2 directly. */
    const simple = !request.headers.has('range') &&
      !request.headers.has('if-none-match') &&
      !request.headers.has('if-modified-since');

    if(simple){
      const cached = await caches.default.match(request);
      if(cached){
        count_download(env, request, key, cached.headers.get('x-amz-meta-universe'));
        return cached;
      }
    }

    let obj;
    try {
      obj = await env.CDN_BUCKET.get(key, {range: request.headers, onlyIf: request.headers});
    } catch(err) {
      if(request.headers.has('range')){
        return new Response('Invalid range', {status: 416});
      }
      throw err;
    }
    if(obj === null){
      return new Response('File not found', {status: 404});
    }

    const headers = object_headers(obj);
    if(obj.body === undefined){
      return new Response(null, {status: 304, headers}); //onlyIf precondition failed
    }

    /* The await on get() above only waits for the header roundtrip; obj.body
       is a ReadableStream that pipes through without buffering. Resumed
       (Range) downloads are not counted to avoid double counting. */
    const response = new Response(obj.body, {status: obj.range ? 206 : 200, headers});
    if(!obj.range){
      count_download(env, request, key, obj.customMetadata?.universe);
    }
    if(simple){
      ctx.waitUntil(caches.default.put(request, response.clone()));
    }
    return response;
  },

  async scheduled(event, env, ctx) {
    return update_stats_db(env);
  }
}

function object_headers(obj){
  const headers = new Headers();
  obj.writeHttpMetadata(headers); //content-type, content-disposition, cache-control
  headers.set('etag', obj.httpEtag);
  headers.set('accept-ranges', 'bytes');
  if(obj.customMetadata?.universe){
    //propagate into the edge cache so cache hits can be attributed
    headers.set('x-amz-meta-universe', obj.customMetadata.universe);
  }
  if(obj.range){
    let {offset, length, suffix} = obj.range;
    if(suffix !== undefined){
      offset = obj.size - suffix;
      length = suffix;
    }
    offset = offset || 0;
    if(length === undefined){
      length = obj.size - offset;
    }
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set('content-length', String(length));
  } else {
    headers.set('content-length', String(obj.size));
  }
  return headers;
}

function count_download(env, request, key, universe){
  env.DOWNLOADS.writeDataPoint({
    indexes: [universe || 'unknown'], //index allows fast filtering per universe
    blobs: [key, request.headers.get('user-agent') || '', request.cf?.country || ''],
    doubles: [1]
  });
}

/* Monthly downloads per universe from D1, e.g:
   curl 'https://r2.ropensci.org/stats/downloads?universe=ropensci' */
function serve_stats(url, env){
  const universe = url.searchParams.get('universe');
  const where = universe ? 'WHERE universe = ?1' : '';
  const sql = `SELECT substr(day, 1, 7) AS month, universe, SUM(count) AS downloads
    FROM daily_downloads ${where} GROUP BY month, universe ORDER BY month DESC, downloads DESC`;
  const stmt = universe ? env.STATS_DB.prepare(sql).bind(universe) : env.STATS_DB.prepare(sql);
  return stmt.all().then(function({results}){
    return Response.json(results, {headers: {'cache-control': 'public, max-age=3600'}});
  });
}

/* Analytics Engine samples data under high load; SUM(_sample_interval)
   estimates the true count. Each run recomputes only the last 7 days, so
   older days stay frozen in D1 even after AE drops them (~90 day retention). */
async function update_stats_db(env){
  const query = `
    SELECT index1 AS universe,
           toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day,
           SUM(_sample_interval) AS n
    FROM r_universe_downloads
    WHERE timestamp > NOW() - INTERVAL '7' DAY
    GROUP BY universe, day`;
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/analytics_engine/sql`, {
    method: 'POST',
    headers: {'authorization': `Bearer ${env.CF_API_TOKEN}`},
    body: query
  });
  if(!res.ok){
    throw new Error(`Analytics Engine query failed (HTTP ${res.status}): ${await res.text()}`);
  }
  const {data} = await res.json();
  if(!data || !data.length){
    return;
  }
  const stmt = env.STATS_DB.prepare(`INSERT INTO daily_downloads (day, universe, count) VALUES (?1, ?2, ?3)
    ON CONFLICT (day, universe) DO UPDATE SET count = excluded.count`);
  await env.STATS_DB.batch(data.map(x => stmt.bind(x.day.substring(0, 10), x.universe, Math.round(x.n))));
}
