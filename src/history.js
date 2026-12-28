import { toAst } from './ast.js';
import { parseCriteria } from './criteria.js';

const day = 86_400_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function decodeCql({ contentType, data }) {
  if (contentType?.split(';')[0].trim().toLowerCase() !== 'text/cql' || typeof data !== 'string') return null;
  try { return utf8.decode(Buffer.from(data, 'base64')) || null; }
  catch { return null; }
}

function timestamp(date) {
  const time = typeof date === 'string' && date.length >= 10 ? Date.parse(date) : NaN;
  return Number.isFinite(time) ? time : null;
}

function projectLibrary(library) {
  const cql = (library.content ?? []).map(decodeCql).filter(Boolean);
  const criteria = cql.map(parseCriteria);
  const info = {
    id: library.id, url: library.url ?? null, version: library.version ?? null,
    title: library.title ?? library.name ?? null, cql,
    criteria, ast: criteria.map(toAst),
  };
  return { info, updated: library.meta?.lastUpdated, text: [info.title, info.url, ...cql].join('\n').toLowerCase() };
}

function projectMeasure(measure) {
  return {
    id: measure.id, url: measure.url ?? null, version: measure.version ?? null,
    title: measure.title ?? measure.name ?? null, updated: measure.meta?.lastUpdated,
    library: Array.isArray(measure.library) ? [...new Set(measure.library.filter(ref => typeof ref === 'string'))] : [],
  };
}

// Focus stores each query it evaluates as a new Library (holding the CQL) and a Measure
// that references it. Each Measure whose Libraries contain CQL becomes one history row.
export class History {
  constructor(fhir, { overlapMs = 60_000 } = {}) {
    this.fhir = fhir;
    this.overlapMs = overlapMs;
    this.measures = new Map();
    this.libraries = new Map();
    this.syncedAt = null;
    this.entries = [];
    this.byId = new Map();
  }

  // Loads everything once, then only resources updated since the previous sync (with
  // overlapMs of slack for clock skew and commit lag). An incremental search cannot see
  // deletions, so when FHIR holds fewer resources than the cache, everything is reloaded.
  async sync() {
    const started = Date.now();
    const since = this.syncedAt === null ? null : new Date(this.syncedAt - this.overlapMs);
    const [measures, libraries] = await Promise.all([
      this.fhir.search('Measure', since), this.fhir.search('Library', since),
    ]);
    if (since) {
      const [measureTotal, libraryTotal] = await Promise.all([this.fhir.count('Measure'), this.fhir.count('Library')]);
      const size = (cache, found) => cache.size + found.filter(resource => !cache.has(resource.id)).length;
      if (size(this.measures, measures) > measureTotal || size(this.libraries, libraries) > libraryTotal) {
        this.syncedAt = null;
        return this.sync();
      }
    } else {
      this.measures.clear();
      this.libraries.clear();
    }
    let changed = !since;
    for (const [cache, found, project] of [
      [this.measures, measures, projectMeasure], [this.libraries, libraries, projectLibrary],
    ]) {
      for (const resource of found) {
        if (cache.get(resource.id)?.updated === resource.meta?.lastUpdated && resource.meta?.lastUpdated) continue;
        cache.set(resource.id, project(resource));
        changed = true;
      }
    }
    this.syncedAt = started;
    if (changed) this.rebuild();
  }

  rebuild() {
    const lookup = new Map();
    for (const library of this.libraries.values()) {
      const { id, url, version } = library.info;
      const keys = ['Library/' + id];
      if (url) keys.push(url);
      if (url && version) keys.push(url + '|' + version);
      for (const key of keys) {
        if (lookup.has(key)) lookup.get(key).push(library);
        else lookup.set(key, [library]);
      }
    }
    const entries = [];
    for (const measure of this.measures.values()) {
      const libraries = [];
      const unresolvedLibraries = [];
      for (const ref of measure.library) {
        const matches = lookup.get(ref) ?? [];
        if (matches.length === 1) libraries.push(matches[0]);
        else unresolvedLibraries.push(ref);
      }
      if (!libraries.some(library => library.info.cql.length)) continue;
      const row = {
        id: measure.id,
        title: measure.title ?? libraries.find(library => library.info.title)?.info.title ?? measure.url ?? 'Measure ' + measure.id,
        date: measure.updated ?? null,
        url: measure.url,
        version: measure.version,
        unresolvedLibraries,
        libraries: libraries.map(library => library.info),
      };
      const text = [row.title, row.id, row.url].join('\n').toLowerCase() + '\n' +
        libraries.map(library => library.text).join('\n');
      entries.push({ row, text, time: timestamp(row.date) });
    }
    entries.sort((a, b) => (b.time ?? -Infinity) - (a.time ?? -Infinity) || a.row.id.localeCompare(b.row.id));
    this.entries = entries;
    this.byId = new Map(entries.map(({ row }) => [row.id, row]));
  }

  // Rows matching the filters, newest first. `from` and `to` are inclusive UTC dates.
  select({ q, from, to }) {
    const start = from ? Date.parse(from) : -Infinity;
    const end = to ? Date.parse(to) + day : Infinity;
    const search = q?.toLowerCase();
    return this.entries
      .filter(({ time, text }) => (!from && !to || time !== null && time >= start && time < end) &&
        (!search || text.includes(search)))
      .map(({ row }) => row);
  }
}

export function summarize({ id, title, date, url }) {
  return { id, title, date, url };
}
