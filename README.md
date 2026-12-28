# BBMRI Query Explorer

The Query Explorer is a site-local web app and HTTP API for browsing the CQL queries stored in a FHIR R4 store.

Focus stores every query it sends to Blaze as a Library containing the CQL and a Measure referencing it, before asking Blaze to evaluate it. Query Explorer lists those queries, newest first. You can search the CQL, filter by UTC date, inspect individual queries, and download selected or matching queries as JSON.

## Run locally

Use Node.js 22 or later. Point the explorer at your local FHIR store:

```sh
export FHIR_URL=http://localhost:8080/fhir/
npm start
```

Open `http://127.0.0.1:8098/`. The standalone listener defaults to loopback, accepts requests without credentials, and rejects requests whose `Host` is not `localhost`, `127.0.0.1` or `[::1]`, which prevents DNS rebinding. For remote access, keep the backend private and use an HTTPS reverse proxy that requires authentication.

| Environment variable | Purpose |
| --- | --- |
| `FHIR_URL` | Site FHIR root, defaults to `http://localhost:8080/fhir/`. Paging links Blaze returns are always followed against this URL, even if Blaze advertises a different `BASE_URL`. |
| `FHIR_TOKEN` | Optional upstream bearer token. Use search-only permissions where available. |
| `FHIR_MAX_BYTES` | Maximum size of a single FHIR response, defaults to 32 MiB. |
| `APP_BASE_PATH` | Optional mount path such as `/bbmri-query-explorer`, without a trailing slash. |
| `HOST`, `PORT` | Listener, defaults to `127.0.0.1:8098` locally and `0.0.0.0:8080` in the container. |

## Docker image

GitHub Actions ([`.github/workflows/docker.yml`](.github/workflows/docker.yml)) runs the tests and publishes `samply/query-explorer` to Docker Hub through Samply's shared `docker-ci.yml` workflow. Pushes to `main` and `develop` are tagged with the branch name, and version tags such as `v1.2.3` with the version and `latest`. Pull requests are built but not pushed.

## HTTP API

Paths below are relative to the application mount path.

| Method and path | Result |
| --- | --- |
| `GET /api/queries` | Paginated summaries in `{ total, offset, limit, items }`, newest first. |
| `GET /api/queries/{id}` | One query, identified by its Measure ID, with its Libraries' decoded CQL in `libraries[].cql` and the search criteria derived from it, in the same order, in `libraries[].criteria` and Lens AST form in `libraries[].ast`. |
| `POST /api/export` | JSON download in `{ version: 2, exportedAt, items }`. Send `{"ids":["abc"]}` (up to 500 IDs) or `{"filters":{...}}` with `Content-Type: application/json`. `{}` exports everything. |
| `GET /healthz` | Process liveness. |

Filters are `q`, a case-insensitive substring of the title, Measure ID or URL, Library title or URL, or CQL source, and `from` and `to`, inclusive UTC calendar dates (`YYYY-MM-DD`) compared with the Measure's `meta.lastUpdated`. The list also accepts `offset` (defaults to 0) and `limit` (1–100, defaults to 25). Exports are limited to 32 MiB.

```sh
curl "http://127.0.0.1:8098/api/queries?from=2026-01-01&q=AgeInYears"
curl "http://127.0.0.1:8098/api/queries/abc"
curl --header "Content-Type: application/json" --data '{"filters":{"q":"Specimen"}}' \
  --output queries.json http://127.0.0.1:8098/api/export
```

## How history is reconstructed

- The explorer issues read-only FHIR searches for `Measure` and `Library`. The first request loads everything; later requests, at most every five seconds, fetch only resources updated since the previous load (with a minute of overlap for clock skew). An incremental search cannot see deletions, so when FHIR reports fewer resources than the explorer holds, it reloads everything.
- A Measure links to Libraries by canonical URL, versioned canonical URL, or `Library/{id}`. Ambiguous references are listed as unresolved. Each Measure with at least one linked Library containing `text/cql` is one query.
- The query time shown is when the Measure was stored, which for Focus is immediately before evaluation. Focus answers repeated queries from its result cache without storing them again, so those repeats do not appear. Queries whose evaluation failed do appear. Measures written by other FHIR clients appear too if they reference CQL.
- The search criteria (attributes, values, and how they combine) are derived from the CQL's `InInitialPopulation` definition, because FHIR holds no structured form of them. The translator in `src/criteria.js` covers the BBMRI and MIABIS templates in Focus and simple handwritten checks. Anything else is shown as "Not interpreted" with its source. If Focus changes its templates, extend it there.
- Evaluation results and durations are not stored in FHIR, so they are not available.
- Each exported Library includes parallel `cql` and `ast` arrays. The `criteria` field is only available in the query detail response. For example, `ast[0]` reconstructs the Lens query for `cql[0]`. Extract an individual tree with `jq '.items[0].libraries[0].ast[0]' queries.json`. An unrestricted population produces `{"operand":"OR","children":[]}`. A missing population or an unsupported condition anywhere in the tree produces `null` for that entry. The original CQL is always retained.
- The AST is a reconstruction. CQL can lose catalogue keys, code aliases and the original grouping. `src/ast.js` maps known fields and codes, preserves other code values, and uses inclusive `BETWEEN` bounds. Check the target catalogue before reuse. Nested logic and `NOT` can exceed what the Lens query builder can import.
- Treat CQL and exported files as site-local data, because query authors can embed sensitive values in the source.

## Verify

`npm test` exercises the HTTP API against a paginated FHIR stand-in, including incremental loading, reloading after deletions, filtering, export and the loopback host check.

