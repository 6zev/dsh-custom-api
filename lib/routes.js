/**
 * routes.js — Settings-tab status/refresh HTTP routes.
 *
 * Plugin routes are not behind DSH's token gate, so the POST routes
 * require a same-origin browser request (or a non-browser caller that
 * sends no Origin/Referer/sec-fetch-site at all). Responses never carry
 * credentials, provider headers or provider baseURLs: status is the
 * summarized shape from refresh.js and errors are scrubbed.
 */

function headerValue(req, name) {
  const headers = req?.headers ?? {};
  const direct = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(direct)) return direct[0];
  if (typeof direct === 'string') return direct;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

/**
 * Same-origin guard for POST routes. Rejects cross-site fetch metadata
 * and any Origin/Referer whose host differs from the Host header.
 * Requests with none of those headers (curl, health checks) pass: they
 * are not a browser being driven by another site.
 */
export function isSameOriginRequest(req) {
  const fetchSite = headerValue(req, 'sec-fetch-site');
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') return false;
  const host = headerValue(req, 'host');
  for (const name of ['origin', 'referer']) {
    const value = headerValue(req, name);
    if (typeof value !== 'string' || value.length === 0) continue;
    if (value === 'null') return false;
    let parsed;
    try { parsed = new URL(value); } catch { return false; }
    if (typeof host !== 'string' || host.length === 0) return false;
    if (parsed.host.toLowerCase() !== host.toLowerCase()) return false;
  }
  return true;
}

/** Scrub credential-shaped substrings from an error message. */
export function scrubRouteError(error) {
  let text = String(error?.message ?? error ?? 'unknown error');
  text = text.replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer [redacted]');
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
  text = text.replace(
    /((?:api[-_ ]?key|authorization|x-api-key|x-goog-api-key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
    '$1[redacted]',
  );
  return text;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  if (typeof res.writeHead === 'function') {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
  } else {
    res.statusCode = status;
    res.setHeader?.('content-type', 'application/json; charset=utf-8');
    res.setHeader?.('cache-control', 'no-store');
  }
  res.end(body);
}

/**
 * Build the three route definitions for ctx.webServer.register().
 * Handlers are plain (req, res) so tests can drive them without HTTP.
 */
export function createCustomApiRoutes({ getStatus, refresh, refreshMetadata, logger } = {}) {
  const guardPost = (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed; use POST' });
      return false;
    }
    if (!isSameOriginRequest(req)) {
      sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' });
      return false;
    }
    return true;
  };

  return [
    {
      kind: 'exact',
      path: '/custom-api/status',
      async handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'method not allowed; use GET' });
          return;
        }
        try {
          sendJson(res, 200, { ok: true, status: await getStatus() });
        } catch (error) {
          logger?.warn?.(`dsh-custom-api: status route failed (${scrubRouteError(error)})`);
          sendJson(res, 500, { ok: false, error: scrubRouteError(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/custom-api/refresh',
      async handler(req, res) {
        if (!guardPost(req, res)) return;
        try {
          const result = await refresh();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          logger?.warn?.(`dsh-custom-api: refresh route failed (${scrubRouteError(error)})`);
          sendJson(res, 500, { ok: false, error: scrubRouteError(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/custom-api/refresh-metadata',
      async handler(req, res) {
        if (!guardPost(req, res)) return;
        try {
          const result = await refreshMetadata();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          logger?.warn?.(`dsh-custom-api: metadata refresh route failed (${scrubRouteError(error)})`);
          sendJson(res, 500, { ok: false, error: scrubRouteError(error) });
        }
      },
    },
  ];
}
