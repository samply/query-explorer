export const idPattern = /^[A-Za-z0-9.-]{1,64}$/;

const elements = {
  Measure: 'id,meta,url,version,name,title,library',
  Library: 'id,meta,url,version,name,title,content',
};

export class FhirClient {
  constructor({ url, token, maxBytes = 32 * 1024 * 1024, timeoutMs = 30_000 }) {
    this.base = new URL(url);
    if (!['http:', 'https:'].includes(this.base.protocol) || this.base.username ||
        this.base.password || this.base.search || this.base.hash) {
      throw new Error('FHIR_URL must be an HTTP(S) base URL without credentials or a query');
    }
    this.base.pathname = this.base.pathname.replace(/\/*$/, '/');
    this.headers = { Accept: 'application/fhir+json' };
    if (token) this.headers.Authorization = `Bearer ${token}`;
    this.maxBytes = maxBytes;
    this.timeoutMs = timeoutMs;
  }

  // Fetches one searchset Bundle. maxBytes and timeoutMs apply to each response.
  async bundle(url) {
    const response = await fetch(url, {
      headers: this.headers, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`FHIR search ${url.pathname} returned HTTP ${response.status}`);
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > this.maxBytes) throw new Error('A FHIR response exceeded FHIR_MAX_BYTES');
      chunks.push(chunk);
    }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new Error('FHIR returned invalid JSON'); }
    if (data?.resourceType !== 'Bundle' || data.type !== 'searchset') {
      throw new Error(`FHIR search ${url.pathname} did not return a searchset Bundle`);
    }
    return data;
  }

  // Blaze builds paging links from its own BASE_URL, which may differ from FHIR_URL.
  // Keep only the path and query, so every request goes to FHIR_URL.
  pageUrl(link, type) {
    const { pathname, search } = new URL(String(link), this.base);
    const base = this.base.pathname;
    if (pathname !== base + type && !pathname.startsWith(base + type + '/__page/') &&
        !pathname.startsWith(base + '__page/')) {
      throw new Error('FHIR returned a paging link outside its search endpoint');
    }
    return new URL(pathname + search, this.base);
  }

  // All resources of a type, or only those updated at or after `since`.
  async search(type, since = null) {
    const params = new URLSearchParams({ _count: '500', _elements: elements[type] });
    if (since) params.set('_lastUpdated', 'ge' + since.toISOString());
    let url = new URL(`${type}?${params}`, this.base);
    const resources = [];
    const visited = new Set();
    while (url) {
      if (visited.has(url.href) || visited.size >= 10_000) {
        throw new Error(`FHIR ${type} search returned a paging loop`);
      }
      visited.add(url.href);
      const data = await this.bundle(url);
      for (const { resource } of data.entry ?? []) {
        if (resource?.resourceType === type && idPattern.test(resource.id ?? '')) resources.push(resource);
      }
      const next = data.link?.find(link => link.relation === 'next')?.url;
      url = next ? this.pageUrl(next, type) : null;
    }
    return resources;
  }

  async count(type) {
    const { total } = await this.bundle(new URL(`${type}?_summary=count`, this.base));
    if (!Number.isSafeInteger(total)) throw new Error(`FHIR ${type} count returned no total`);
    return total;
  }
}
