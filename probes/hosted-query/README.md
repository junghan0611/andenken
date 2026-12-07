# DB-only readers and hosted public queries

A replica can serve the stored chunks without receiving the original files. Keep
`sessions.lance` with `session-manifest.json` and any `durable-manifest.json`, and
`md.lance` with `md-manifest.json`. Compare their file checksums with the authority's
transfer receipt, together with the pinned generation, before and after reading.
`./run.sh verify sessions --db-only` and `./run.sh verify md --db-only` read the
local 1024d stamp, rows, sampled vectors and native FTS; they do not check source
paths or model connectivity. Default `verify` keeps its source checks. No tool in
this workflow publishes, recopies, or deletes the artifacts.

Use explicit process settings (`ANDENKEN_ENV_MODE=process-only`,
`ANDENKEN_DB_ONLY=1`, `ANDENKEN_DATA=<replica root>`). Session `--mode recent` / Pi
`mode: recent` scans stored signals without a query encoder. It is not lexical or
semantic search. Source excerpts are unavailable in DB-only mode; stored hit text
is still returned. Recall logging and session-to-garden fallback are disabled.

For authorized hosted semantic queries, set the following process variables per
axis (`SESSION` or `MD`):

- `ANDENKEN_<AXIS>_QUERY_PROFILE=openrouter-bge-m3-query-1024`
- `ANDENKEN_<AXIS>_QUERY_API_KEY` from an approved secret source
- `ANDENKEN_<AXIS>_QUERY_PUBLIC_SHA256` as comma-separated lowercase SHA-256
  digests over the exact UTF-8 bytes of approved public queries (no trailing newline).

Only approved public query text is sent to fixed OpenRouter HTTPS embeddings
with `baai/bge-m3`; no transcript, filter, expansion, excerpt, auth secret from
another axis, or replica metadata is part of the embedding body. The hash list
is an operator allowlist, not a content classifier: never add a private query.
Unknown inputs refuse before a request; redirects and retries are disabled. This
profile has no document embedding and existing indexing factories refuse it.
OpenClaw is not part of this contract.

Before enabling hosted search, use independently validated comparison evidence
and the human `./run.sh attest:query --db <sessions|md> --query-profile
openrouter-bge-m3-query-1024 --evidence <ref> --by <operator>` procedure in the
isolated store. It binds the two fingerprints, not a model version the service
has not disclosed. No attestation is needed for provider-free `recent`, and
matching dimension does not establish semantic compatibility. A successful
DB-only verification is not runtime verification or permission for live traffic.

`./run.sh test:hosted-query` uses synthetic stores and an injected fetch stub, not
real hosted traffic.
