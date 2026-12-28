import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { FhirClient, idPattern } from './fhir.js';
import { History, summarize } from './history.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const loopbackHosts = ['localhost', '127.0.0.1', '[::1]'];
const exportByteLimit = 32 * 1024 * 1024;

function isDate(value) {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
  // Date.parse accepts days such as 2026-02-30, so require a round trip.
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value);
}

function validateFilters(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'filters must be an object');
  const filters = {};
  for (const key of ['q', 'from', 'to']) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > 300) throw new HttpError(400, 'Invalid ' + key);
    if (value.trim()) filters[key] = value.trim();
  }
  if (['from', 'to'].some(key => filters[key] && !isDate(filters[key]))) {
    throw new HttpError(400, 'Dates must be valid YYYY-MM-DD values');
  }
  if (filters.from && filters.to && filters.from > filters.to) {
    throw new HttpError(400, 'The start date must be on or before the end date');
  }
  return filters;
}

function integer(value, fallback, min, max) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new HttpError(400, 'Invalid pagination value');
  }
  return Number(value);
}

async function requestJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'Use Content-Type application/json');
  }
  const chunks = [];
  let bytes = 0;
  // Read and discard a moderately oversized body so the client receives a clean 413.
  // destroyOnReturn: false keeps the socket open for the response if reading stops early.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) break;
    if (bytes <= 128 * 1024) chunks.push(chunk);
  }
  if (bytes > 128 * 1024) throw new HttpError(413, 'Export request is too large');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request must contain valid JSON');
  }
}

function json(response, status, data, headers = {}) {
  // An unread request body would stall a kept-alive connection, so close it instead.
  if (!response.req.complete) headers = { ...headers, Connection: 'close' };
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  response.end(typeof data === 'string' ? data : JSON.stringify(data));
}

// localOnly rejects Host headers other than loopback names, which blocks DNS rebinding
// against a standalone listener that has no authentication in front of it.
export async function makeServer({
  fhir, basePath = '', cacheMs = 5_000, localOnly = false, reportError = console.error,
}) {
  if (basePath && !/^(?:\/[A-Za-z0-9_-]+)+$/.test(basePath)) throw new Error('Invalid APP_BASE_PATH');
  const files = new Map();
  for (const [path, [filename, mime]] of assets) {
    files.set(path, { bytes: await readFile(new URL('../public/' + filename, import.meta.url)), mime });
  }

  const history = new History(fhir);
  let checkedAt = -Infinity;
  let inFlight = null;
  async function current() {
    if (Date.now() - checkedAt < cacheMs) return history;
    inFlight ??= history.sync()
      .then(() => { checkedAt = Date.now(); })
      .catch(error => {
        reportError('FHIR history could not be loaded (%s)', error.message);
        throw new HttpError(502, 'The FHIR history could not be loaded. Check the explorer and FHIR service logs.');
      })
      .finally(() => { inFlight = null; });
    await inFlight;
    return history;
  }

  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      if (localOnly) {
        let hostname = null;
        try { hostname = new URL('http://' + request.headers.host).hostname; } catch {}
        if (!loopbackHosts.includes(hostname)) throw new HttpError(421, 'Use a loopback host name such as localhost');
      }
      const url = new URL(request.url, 'http://query-explorer.invalid');
      const path = url.pathname;
      if (request.method === 'GET' && path === '/healthz') return json(response, 200, { status: 'ok' });
      if (request.method === 'GET' && basePath && path === basePath) {
        response.writeHead(308, { Location: basePath + '/' + url.search });
        return response.end();
      }
      if (!path.startsWith(basePath + '/')) throw new HttpError(404, 'Not found');
      const route = path.slice(basePath.length);

      if (request.method === 'GET' && files.has(route)) {
        const { bytes, mime } = files.get(route);
        response.writeHead(200, { 'Content-Type': mime });
        return response.end(bytes);
      }
      if (request.method === 'GET' && route === '/api/queries') {
        const params = url.searchParams;
        const filters = validateFilters(Object.fromEntries(['q', 'from', 'to']
          .filter(key => params.has(key)).map(key => [key, params.get(key)])));
        const offset = integer(params.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
        const limit = integer(params.get('limit'), 25, 1, 200);
        const matched = (await current()).select(filters);
        return json(response, 200, {
          total: matched.length, offset, limit, items: matched.slice(offset, offset + limit).map(summarize),
        });
      }
      if (request.method === 'GET' && route.startsWith('/api/queries/')) {
        let id;
        try { id = decodeURIComponent(route.slice('/api/queries/'.length)); } catch {}
        if (!idPattern.test(id ?? '')) throw new HttpError(400, 'Invalid query ID');
        const item = (await current()).byId.get(id);
        if (!item) throw new HttpError(404, 'Query not found');
        return json(response, 200, item);
      }
      if (request.method === 'POST' && route === '/api/export') {
        const input = await requestJson(request);
        const { byId } = await current();
        let items;
        if (Array.isArray(input?.ids)) {
          const ids = [...new Set(input.ids)];
          if (!ids.length || ids.length > 500 || ids.some(id => typeof id !== 'string' || !idPattern.test(id))) {
            throw new HttpError(400, 'Supply between 1 and 500 valid query IDs');
          }
          if (ids.some(id => !byId.has(id))) throw new HttpError(404, 'A selected query no longer exists');
          items = ids.map(id => byId.get(id));
        } else {
          const exclude = input?.exclude ?? [];
          if (!Array.isArray(exclude) || exclude.length > 500 || exclude.some(id => typeof id !== 'string')) {
            throw new HttpError(400, 'exclude must list at most 500 query IDs');
          }
          const excluded = new Set(exclude);
          items = history.select(validateFilters(input?.filters)).filter(item => !excluded.has(item.id));
        }
        // Display-only checks belong to the detail view. Never export them as Lens predicates.
        items = items.map(item => ({
          ...item, libraries: item.libraries.map(({ display, ...library }) => library),
        }));
        const exportedAt = new Date();
        const body = JSON.stringify({ version: 2, exportedAt, items });
        if (Buffer.byteLength(body) > exportByteLimit) {
          throw new HttpError(413, 'The export is too large. Narrow the filters or select fewer records.');
        }
        return json(response, 200, body, {
          'Content-Disposition': `attachment; filename="queries-${exportedAt.toISOString().slice(0, 10)}.json"`,
        });
      }
      throw new HttpError(404, 'Not found');
    } catch (error) {
      if (!(error instanceof HttpError)) reportError('Unexpected explorer request failure', error);
      json(response, error.status ?? 500, { error: error.status ? error.message : 'Unexpected explorer error' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const maxBytes = env.FHIR_MAX_BYTES ? Number(env.FHIR_MAX_BYTES) : undefined;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1024)) {
    throw new Error('FHIR_MAX_BYTES must be an integer of at least 1024');
  }
  const host = env.HOST ?? '127.0.0.1';
  const fhir = new FhirClient({ url: env.FHIR_URL ?? 'http://localhost:8080/fhir/', token: env.FHIR_TOKEN, maxBytes });
  const server = await makeServer({
    fhir, basePath: env.APP_BASE_PATH ?? '', localOnly: ['127.0.0.1', 'localhost', '::1'].includes(host),
  });
  server.listen(Number(env.PORT ?? 8098), host, () => {
    console.log('Query Explorer listening on %s port %d', host, server.address().port);
  });
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
