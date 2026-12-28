import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { FhirClient } from '../src/fhir.js';
import { makeServer } from '../src/server.js';

const base64 = text => Buffer.from(text).toString('base64');
const cql1 = 'library Retrieve\nusing FHIR version \'4.0.0\'\ncontext Patient\ndefine "Initial Population": true';
const cql2 = 'library Cohort\ncontext Patient\ndefine InInitialPopulation: AgeInYears() > 18';
const meta = lastUpdated => ({ lastUpdated });

function fixture() {
  return {
    Library: [
      { resourceType: 'Library', id: 'l1', url: 'urn:uuid:lib1', meta: meta('2026-02-01T23:30:00Z'),
        content: [{ contentType: 'text/cql', data: base64(cql1) }] },
      { resourceType: 'Library', id: 'l2', url: 'urn:uuid:shared', version: '2', meta: meta('2026-02-25T10:00:00Z'),
        content: [{ contentType: 'application/elm+json', data: 'e30=' }, { contentType: 'text/cql; charset=utf-8', data: base64(cql2) }] },
      { resourceType: 'Library', id: 'l3', url: 'urn:uuid:shared', version: '1', meta: meta('2026-01-01T00:00:00Z'), content: [] },
    ],
    Measure: [
      { resourceType: 'Measure', id: 'm1', url: 'urn:uuid:m1', library: ['urn:uuid:lib1'], meta: meta('2026-02-01T23:30:00Z') },
      { resourceType: 'Measure', id: 'm2', title: 'Cohort eligibility', url: 'urn:uuid:m2', meta: meta('2026-02-25T10:00:00Z'),
        library: ['urn:uuid:shared|2', 'urn:uuid:shared'] },
      // No CQL: Library/l3 is empty, so this is not a query.
      { resourceType: 'Measure', id: 'm3', library: ['Library/l3'], meta: meta('2026-03-01T00:00:00Z') },
    ],
  };
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

// A Blaze stand-in: one resource per page, paging links on a different advertised origin.
function fakeFhir(store, { log = [], nextLink } = {}) {
  return createServer((request, response) => {
    const url = new URL(request.url, 'http://stub');
    log.push(url.pathname + url.search);
    const [, , first, pageType, pageOffset] = url.pathname.split('/');
    const paged = first === '__page';
    const type = paged ? pageType : first;
    const since = url.searchParams.get(paged ? 'since' : '_lastUpdated')?.slice(2);
    const offset = paged ? Number(pageOffset) : 0;
    if (!store[type]) return response.writeHead(404).end();
    const matches = since ? store[type].filter(r => Date.parse(r.meta.lastUpdated) >= Date.parse(since)) : store[type];
    const bundle = { resourceType: 'Bundle', type: 'searchset', total: matches.length };
    if (url.searchParams.get('_summary') !== 'count') {
      bundle.entry = matches.slice(offset, offset + 1).map(resource => ({ resource }));
      if (offset + 1 < matches.length) {
        const link = `http://blaze-advertised:8080/fhir/__page/${type}/${offset + 1}` + (since ? '?since=ge' + since : '');
        bundle.link = [{ relation: 'next', url: nextLink?.(type) ?? link }];
      }
    }
    response.setHeader('Content-Type', 'application/fhir+json');
    response.end(JSON.stringify(bundle));
  });
}

test('browse, filter, inspect and export', async t => {
  const fhirAddress = await listen(t, fakeFhir(fixture()));
  const base = await listen(t, await makeServer({ fhir: new FhirClient({ url: fhirAddress + '/fhir' }), basePath: '/explorer' }));
  const get = (path, options) => fetch(base + '/explorer' + path, options);
  const post = (data, type = 'application/json') => fetch(base + '/explorer/api/export', {
    method: 'POST', headers: { 'Content-Type': type }, body: typeof data === 'string' ? data : JSON.stringify(data),
  });
  const ids = async path => (await (await get(path)).json()).items.map(item => item.id);

  assert.equal((await fetch(base + '/healthz')).status, 200);
  assert.equal((await get('?x=1', { redirect: 'manual' })).headers.get('Location'), '/explorer/?x=1');
  assert.match(await (await get('/')).text(), /Query Explorer/);
  assert.match((await get('/app.js')).headers.get('Content-Type'), /javascript/);

  const list = await (await get('/api/queries')).json();
  assert.equal(list.total, 2);
  assert.deepEqual(list.items[0], { id: 'm2', title: 'Cohort eligibility', date: '2026-02-25T10:00:00Z', url: 'urn:uuid:m2' });
  assert.equal(list.items[1].title, 'urn:uuid:m1');
  assert.deepEqual(await ids('/api/queries?limit=1&offset=1'), ['m1']);
  assert.deepEqual(await ids('/api/queries?from=2026-02-01&to=2026-02-01'), ['m1']);
  assert.deepEqual(await ids('/api/queries?q=initial+population'), ['m1']);
  assert.deepEqual(await ids('/api/queries?q=AGEINYEARS'), ['m2']);
  assert.equal((await get('/api/queries?from=2026-02-30')).status, 400);
  assert.equal((await get('/api/queries?from=2026-02-02&to=2026-02-01')).status, 400);
  assert.equal((await get('/api/queries?limit=200')).status, 200);
  assert.equal((await get('/api/queries?limit=201')).status, 400);

  const detail = await (await get('/api/queries/m2')).json();
  assert.deepEqual(detail.libraries.map(library => [library.id, library.cql]), [['l2', [cql2]]]);
  assert.deepEqual(detail.libraries[0].ast, [{ operand: 'OR', children: [
    { operand: 'AND', children: [{ key: 'donor_age', operand: 'OR', children: [
      { key: 'donor_age', type: 'BETWEEN', value: { min: 19 } },
    ] }] },
  ] }]);
  assert.deepEqual(detail.unresolvedLibraries, ['urn:uuid:shared']);
  assert.equal((await get('/api/queries/missing')).status, 404);
  assert.equal((await get('/api/queries/report%3Ar1')).status, 400);

  const selected = await post({ ids: ['m1', 'm2', 'm1'] });
  assert.match(selected.headers.get('Content-Disposition'), /^attachment; filename="queries-\d{4}-\d{2}-\d{2}\.json"$/);
  const exported = await selected.json();
  assert.equal(exported.version, 2);
  assert.deepEqual(exported.items[0].libraries[0].ast, [null]);
  assert.equal(Object.hasOwn(detail.libraries[0], 'criteria'), false);
  assert.deepEqual(exported.items[1], detail);
  assert.deepEqual(exported.items.map(item => item.id), ['m1', 'm2']);
  assert.deepEqual((await (await post({ filters: { q: 'cohort' } })).json()).items, [detail]);
  const all = await (await post({})).json();
  assert.equal(all.items.length, 2);
  for (const item of all.items) {
    for (const library of item.libraries) assert.equal(Object.hasOwn(library, 'criteria'), false);
  }
  assert.deepEqual(await (await get('/api/queries/m2')).json(), detail);
  assert.equal((await post({ ids: ['missing'] })).status, 404);
  assert.equal((await post({ ids: [] })).status, 400);
  assert.deepEqual((await (await post({ exclude: ['m2', 'gone'] })).json()).items.map(item => item.id), ['m1']);
  assert.deepEqual((await (await post({ filters: { q: 'cohort' }, exclude: ['m2'] })).json()).items, []);
  assert.equal((await post({ exclude: 'm2' })).status, 400);
  assert.equal((await post({ exclude: Array(501).fill('m2') })).status, 400);
  assert.equal((await post({ filters: [] })).status, 400);
  assert.equal((await post('{}', 'text/plain')).status, 415);
  assert.equal((await post('x'.repeat(200 * 1024))).status, 413);
});

test('loads new resources incrementally and reloads everything after deletions', async t => {
  const store = fixture();
  const log = [];
  const fhirAddress = await listen(t, fakeFhir(store, { log }));
  const base = await listen(t, await makeServer({ fhir: new FhirClient({ url: fhirAddress + '/fhir' }), cacheMs: 0 }));
  const list = async () => (await (await fetch(base + '/api/queries')).json()).items.map(item => item.id);
  const searches = () => log.splice(0).filter(path => !path.includes('_summary=count') && !path.includes('__page'));

  assert.deepEqual(await list(), ['m2', 'm1']);
  assert.ok(searches().every(path => !path.includes('_lastUpdated')));

  const now = new Date().toISOString();
  store.Library.push({ resourceType: 'Library', id: 'l4', url: 'urn:uuid:lib4', meta: meta(now),
    content: [{ contentType: 'text/cql', data: base64(cql1) }] });
  store.Measure.push({ resourceType: 'Measure', id: 'm4', url: 'urn:uuid:m4', library: ['urn:uuid:lib4'], meta: meta(now) });
  assert.deepEqual(await list(), ['m4', 'm2', 'm1']);
  const incremental = searches();
  assert.equal(incremental.length, 2);
  assert.ok(incremental.every(path => path.includes('_lastUpdated=ge')));

  store.Measure = store.Measure.filter(measure => measure.id !== 'm1');
  assert.deepEqual(await list(), ['m4', 'm2']);
  assert.ok(searches().some(path => !path.includes('_lastUpdated')));
});

test('a loopback-only listener rejects other host names', async t => {
  const fhirAddress = await listen(t, fakeFhir(fixture()));
  const base = await listen(t, await makeServer({ fhir: new FhirClient({ url: fhirAddress + '/fhir' }), localOnly: true }));
  const status = host => new Promise((resolve, reject) => {
    httpRequest(base + '/healthz', { headers: { host } }, response => { response.resume(); resolve(response.statusCode); })
      .on('error', reject).end();
  });
  assert.equal(await status('attacker.example:8098'), 421);
  assert.equal(await status('localhost:8098'), 200);
  assert.equal(await status('127.0.0.1'), 200);
  assert.equal(await status('[::1]:8098'), 200);
});

test('FHIR client confines paging to its base path and limits response size', async t => {
  const address = await listen(t, fakeFhir(fixture(), { nextLink: () => 'http://blaze:8080/other/Measure' }));
  await assert.rejects(new FhirClient({ url: address + '/fhir' }).search('Measure'), /outside its search endpoint/);
  await assert.rejects(new FhirClient({ url: address + '/fhir', maxBytes: 32 }).search('Measure'), /FHIR_MAX_BYTES/);
});

test('detail-only quality checks stay aligned with CQL and out of downloads', async t => {
  const store = fixture();
  const sources = ['define InInitialPopulation: not exists [Specimen]', cql2];
  store.Library[0].content = sources.map(source => ({ contentType: 'text/cql', data: base64(source) }));
  const address = await listen(t, fakeFhir(store));
  const base = await listen(t, await makeServer({ fhir: new FhirClient({ url: address + '/fhir' }) }));
  const detail = async () => (await (await fetch(base + '/api/queries/m1')).json()).libraries[0];
  const library = await detail();
  assert.equal(library.display[0].check, 'absent');
  assert.equal(library.display[1], null);
  assert.equal(library.ast[0], null);
  assert.ok(library.ast[1]);
  for (const input of [{ ids: ['m1'] }, {}]) {
    const response = await fetch(base + '/api/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    const output = (await response.json()).items.find(item => item.id === 'm1').libraries[0];
    assert.deepEqual(output.cql, sources);
    assert.deepEqual(output.ast, library.ast);
    assert.equal(Object.hasOwn(output, 'display'), false);
  }
  assert.deepEqual(await detail(), library);
});

test('a Library with unusual CQL does not hide the other queries', async t => {
  const store = fixture();
  store.Library[0].content = [{ contentType: 'text/cql',
    data: base64('define InInitialPopulation: exists Patient.extension "a.b*(" where true') }];
  const fhirAddress = await listen(t, fakeFhir(store));
  const base = await listen(t, await makeServer({ fhir: new FhirClient({ url: fhirAddress + '/fhir' }), reportError() {} }));
  const response = await fetch(base + '/api/queries');
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).items.map(item => item.id), ['m2', 'm1']);
  assert.deepEqual((await (await fetch(base + '/api/queries/m1')).json()).libraries[0].ast, [null]);
});

test('malformed export requests are rejected instead of exporting everything', async t => {
  const log = [];
  const fhirAddress = await listen(t, fakeFhir(fixture(), { log }));
  const base = await listen(t, await makeServer({ fhir: new FhirClient({ url: fhirAddress + '/fhir' }) }));
  const post = data => fetch(base + '/api/export', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  for (const body of [null, ['m1'], 'm1', 123, { ids: 'm1' }, { ids: null }, { id: ['m1'] }, { filters: null },
    { filters: { query: 'x' } }, { ids: ['m1'], filters: {} }, { ids: ['m1'], exclude: [] }]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(log, []);
  assert.equal((await post({})).status, 200);
});

test('queries without a stored date are listed but match no date filter', async t => {
  const store = fixture();
  store.Measure[0].meta = {};
  const fhirAddress = await listen(t, fakeFhir(store));
  const base = await listen(t, await makeServer({ fhir: new FhirClient({ url: fhirAddress + '/fhir' }) }));
  const ids = async query => (await (await fetch(base + '/api/queries' + query)).json()).items.map(item => item.id);
  assert.deepEqual(await ids(''), ['m2', 'm1']);
  assert.deepEqual(await ids('?from=2000-01-01'), ['m2']);
  assert.deepEqual(await ids('?to=2100-01-01'), ['m2']);
});
