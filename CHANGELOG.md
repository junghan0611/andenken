# Changelog

andenken CalVer 스냅샷. 형식 `vYYYY.M.D[-suffix]`. 과거에 *닫힌* 작업을
기록한다(미래 방향은 `NEXT.md` / `ROADMAP.md`). 전체 커밋 타임라인은 `git log`.

## Unreleased

## v2026.12.7 — Local session builds and DB-only readers

- Local BGE-M3 session candidates run from explicit invocation without a second prompt. The wrapper takes the sync lock before managed-corpus FD 8 custody and readiness; the builder refuses missing custody. Pinned plans, fresh targets, source validation and local runtime identity still gate the build. This does not enable paid or in-place rebuilds, publication, or cleanup.
- Added a versioned read-only `status:contract --json` for sessions, garden and OpenClaw. It separates store health, query eligibility, configured and observed identity, and coverage. Missing proof is reported as unknown, not inferred from row counts or source timestamps.
- Preserved synthetic selection and chunk tests, a disposable BGE fixture builder, and a frozen fusion comparison. The session ranking experiment was not adopted; its held-out consumer set did not exercise the mechanism.
- Added DB-only sessions and garden verification, provider-free session `recent`, and a separate opt-in OpenRouter BGE-M3 query-only profile for CLI and Pi readers. It requires an exact approved public query and an attestation bound to the local store and hosted query fingerprints. It has no writer, OpenClaw route, or automatic hosted fallback. DB-only checks do not certify original paths, hosted runtime, or search quality. See [the replica contract](probes/hosted-query/README.md).
- This is source publication, not Oracle adoption. Hosted network behavior and semantic compatibility are not certified by local mocked tests; a separately scoped public-query smoke and explicit consumer approval remain necessary.

## v2026.11.26 — BGE-M3 generations and guarded OpenClaw harvest

This source release does not deploy indexes or switch consumers. Isolated acceptance reported 63,092 session rows, 15,289 garden rows and 10,612 OpenClaw rows. Six known-item session/garden CLI probes passed; four early topical session probes missed. OpenClaw harvest and FTS were verified, but cross-generation semantic retrieval was not accepted or attested. Keep the previous code, configuration and stores together for recovery.

### BGE-M3 only; the Qwen / 4096d generation is no longer known to current code (2026-11-26)

- Removed every Qwen / 4096d path from active code: the legacy `openrouter-qwen3-8b-4096` profile and its "unstamped store = legacy" rule, model-string / preset / Gemini provider construction (`model-presets.ts`, `GeminiProvider`, `createProvider`, `resolveProviderType`), automatic profile inference and all `|| 4096` / `?? 2560` dimension defaults. Providers are built only from `ANDENKEN_<NS>_PROFILE` (`ollama-bge-m3-1024`); an unstamped store with rows is refused for read and write. The earlier generation (4096d indexes, manifests, backups) is a recovery artefact restored together with its own code and configuration, never read by this code; `data/` is untouched.
- Store stamp v2 records provider, runtime revision (digest) and preprocess (instructions, split policy); harvest stores also record the producer (model / provider / vectorDims) and per-agent index revisions and chunking versions.
- OpenClaw harvest is the `openrouter-bge-m3-1024` store generation: the importer pins the producer literal (`baai/bge-m3` / `openai` / 1024 per `memory_index_meta_v1`), refuses a mixed or unvouched artifact before any row, drops non-finite / zero vectors and stamps the store. OpenRouter is a store identity only: andenken never embeds or queries with it.
- The local `ollama-bge-m3-1024` profile embeds through Ollama's native `/api/embed` with `truncate: false` and `options.num_ctx = 2048` (loopback only; the hosted profile keeps `/v1/embeddings`). A runtime "input exceeds the context length" refusal, at any HTTP status, is the permanent `provider-input-exceeds-context` failure: never retried, counted as permanent by the candidate builder, body text never logged. Request and reply contract read from the installed Ollama 0.32.3 binary; the live status and wording are measured separately. The transport is part of the profile fingerprint (`andenken-embedding-profile-v3`): `/v1`-era stores and candidate plans carry no no-truncation proof and are refused as another generation (a short live parity probe is diagnostic only); native → native resume keeps the same pin. Stamps record `preprocess.truncate: false`.
- `scripts/export-openclaw.sh` stages and reads its watermark in the same absolute data root as the importer, reconcile and harvest lock (`ANDENKEN_DATA`, else the two defaults only when they name the same directory), instead of a repo-relative `data/`. A relative or non-directory `ANDENKEN_DATA`, or disagreeing defaults, refuse with exit 2 before the lock and the staging cleanup. Covered by `openclaw-export-dataroot.test.ts` (decoy repo `data/` byte-identical, authority `cyborg`, stubbed ssh to an unroutable host; red against the previous exporter).
- `ANDENKEN_ENV_MODE=process-only` (opt-in; unset keeps today's behaviour): `run.sh` `load_env` does not source `~/.env.local`, the corpus-root fallbacks in `sync-sessions.sh` / `corpus-manifest.sh` / `replicate-corpus.sh` skip it, the provider env reader never opens it and the pi extension's loader returns first. Any other value refuses (exit 2 / throw) so a typo cannot fall back to the dotenv. HOME, the FD 8 harvest lock and flock are unchanged. `test:env-mode` proves it with a poisoned dotenv (marker if executed, unknown profile if parsed, a FIFO if opened) across sessions, md and OpenClaw entries.
- The OpenClaw import accepts a manifest agent without producer meta only when the export proves it never indexed: state ok, rows 0, revision 0, meta `{}`, max_updated_at null, indexed_mtime `{}`, empty-set digests and no chunk ids (live shape 2026-11-26: `claude`). Such an agent is reported by name, is never a producer, and its revision is never stamped; any other record without meta stays fatal. Every staged row is checked against the vouched agents over the whole artifact before the store is opened, so a row of an unvouched or empty agent refuses with nothing written (the previous importer refused only after earlier 200-row batches had landed).
- Local Ollama queries against another generation (the OpenClaw harvest) require an explicit, human-made query attestation (`./run.sh attest:query`) naming the store and query fingerprints and evidence; it never permits writes. Without it, search refuses.

## v2026.11.15 — Recover missing session rows and recognize summaries

### Session extraction and bounded retries

- Read Pi SDK top-level compaction `summary` consistently in extraction, excerpts and transcript windows, preserving nested compatibility, top-level precedence, existing IDs and splitting. Other compaction fields are not memory text. Classified Claude Code user lines carrying the exact top-level `isCompactSummary === true` flag as compaction after the existing user sanitizer, length and noise gates; text, IDs and source coordinates remain unchanged. Ordinary user/assistant messages and compact-boundary metadata are unaffected. Claude Code window labels retain their existing consumer contract. Unchanged historical files are not automatically re-extracted merely because the parser changed.
- Included the previously published sessions-only 429 slice retry repair (`e5165ec`): bounded shared admission/backoff, Retry-After floors, retained successful slices and failure telemetry. Existing provider transport attempts remain distinct from wrapper submissions and billing. MD received failure-summary finalization, not the sessions retry policy; query, candidate and durable retry contracts were not expanded. The earlier isolated gate passed 34 cases and type fences; its receipts were reused, not rerun for this cut.

### Writer recovery and honest failure reporting

- Rediscovered a discovered file when its manifest claims a positive integer send-chunk count but the DB holds no rows for it, even when its mtime and size did not change. The missing-rows subset is included in stale work and surfaced in status, estimates and indexing logs. Intentional empty/held-only files remain excluded; vanished source files are skipped. This repairs whole-file rediscovery after deletion followed by interrupted/failed insertion, not transaction atomicity or partial-row repair.
- Added strict indexed-file reads for reprocessing decisions: count/query failures, short reads and count changes refuse rather than masquerading as an empty DB. Sessions indexing stops before embedding; delete failures now propagate before replacement rows enter the buffer instead of being silently ignored. The shared delete behaviour also affects legacy CLI/Pi reindex and candidate callers; not every caller received end-to-end testing.
- Preserved sessions status failure diagnostics and explicit index/publication stops. MD replica validation treats global status failure as a warning but always performs mandatory MD verification, whose failure remains fatal. Disabled org indexed-read errors are local unknown/null values, not invented missing-row counts; org embedding remains disabled. Org initialization/count failures outside that narrow catch retain their earlier behaviour.
- Added the API-0 `test:writer` type fence and focused synthetic suites. Final recovery tests passed 43 checks and writer-window tests 11; main/writer type fences and shell syntax checks passed. Earlier focused retry and selection regressions passed 34 and 44 checks respectively. Red-first receipts distinguish real behaviour failures from export/test defects. An independent network-isolated ARM LanceDB 0.40.0 probe passed 14 assertions on three synthetic 4-dimensional rows: empty/no-match deletion and quoted, backslash, spaced, Korean and backtick paths. These are not production DB fault-injection or full-indexer crash-recovery measurements.
- Independent source, coverage and consumer reviews accepted the bounded contract. Remaining limits include partial rows, legacy entries without a positive chunk count, same-count concurrent replacement, LanceDB insert atomicity and manifest-write atomicity. Missing-row detection is not whole-store integrity certification; the MD stale detector is outside this recovery rule.

### Measurement and first-use requirements

- Bounded offline old/new extraction of three fixed replica transcripts observed one Claude Code summary as ten label-only chunks: no text delta, while the current writer would resend all 42 selected chunks / 32790 characters of that file. The two Pi samples had no compaction entries. Parser delta is not DB delta or a representative corpus-cost estimate. Candidate metadata selection exceeded its 20-candidate limit by one; the recap tool internally parsed files despite metadata-only output, and that scope deviation remains recorded.
- A separately authorized synthetic 2000-character provider probe made one HTTP attempt with 395 reported prompt tokens, one 4096-dimensional result and 1968 ms latency, with no retry. At $0.01 per million input tokens the arithmetic amount was $0.00000395, not an invoice measurement or full-run estimate. No real transcript was uploaded. Production indexing, a historical backfill and an operational DB change were not performed for this cut.
- **Before first authority use:** hold the agent-config warm path before pulling this release (GLG chooses how); pull, run API-0 `./run.sh estimate:sessions` with the new source, accept the whole `to_index` scope and cost, then resume warm or the usual maintenance call. A partial missing-row backlog can trigger paid reprocessing even when the fresh-paid empty-index guard does not fire. Full-file send-set re-embedding is the existing design; production vector reuse and metadata-only migration are not implemented. A full historical rebuild is a separate candidate plan/build/measure/adoption decision, not an in-place pinned-force bypass or the only recovery option.
- **Source, disk output and running processes are different states.** A main TypeScript check during preparation omitted `--noEmit` and overwrote ignored Oracle `dist/` with the working G3 generation; the old dist hash was not preserved. Existing processes were not reloaded, but source-run tools and new/reloaded Pi processes can read the changed disk code. Future non-emitting checks must use `--noEmit`. Rebuilding dist from the accepted commit and refreshing any loaded process require a separate authorized plan; this release performs neither build nor restart.
- Also recorded the completed Oracle OpenClaw FTS-ready snapshot adoption after `v2026.11.5`: compatible release source, one 19-second atomic receive with the previous generation and incident evidence preserved, 10518 rows / 4096d and three positive fresh ARM lexical probes. That bounded operational receipt is not semantic/hybrid quality, all-row coverage or already-loaded reader adoption. Originals, snapshots and all failed/successful evidence remain preserved.

## v2026.11.5 — OpenClaw BM25 restored, with safe maintenance and publication

### Restore the search door over already harvested memory

- Added the missing full-text index over our `openclaw.lance` text, complementing its existing vector leg. Upstream OpenClaw SQLite FTS does not travel with the text/vector harvest. The selected direction builds and maintains our index on the laptop authority, then publishes the completed derived store to the Oracle query replica; no vector re-embedding is required.
- Added `fts:openclaw` for explicit existing-store bootstrap, `--check` for read-only health and `--protocol` for capability negotiation without opening the store. Missing axes/tables are not created by reads. A healthy existing index is left untouched; an existing unhealthy index is not silently replaced.
- Writing imports ensure FTS after rows, watermark and receipt have persisted. An ensure failure exits nonzero and preserves those partial effects instead of claiming rollback. Dry runs, missing staged input and unchanged/no-write imports do not migrate or repair FTS; explicit bootstrap is the recovery door.
- Defined readiness as a recognized full-text index plus a successful native FTS query. Index statistics are diagnostic and may be unknown; indexed/unindexed counts are not complete search coverage or recall. Legacy vector-only/degraded verification and publication remain supported unless FTS is explicitly required.
- Added opt-in `verify openclaw --require-fts` and `sync:openclaw:oracle --require-fts`. Required publication checks the replica's exact versioned support acknowledgement before transfer and its exact healthy acknowledgement afterward. Ignored flags, echoed input and generic success are not compatible support; support is distinct from already having an index, allowing first publication.
- Unified harvest/import, prune/restore, OpenClaw compact, bootstrap and publication under the canonical harvest flock. Writer custody is the actual inherited FD 8 on the canonical regular-file device/inode plus its held FLOCK WRITE description, not an environment marker. Authority and direct-writing CLI refusals point to the supported run.sh doors.

### Repair the fixture boundary before trusting its result

- A legacy publication fixture escaped PATH-only ssh/rsync stubs and overwrote the real Oracle derived OpenClaw replica with a one-row synthetic store. A separately approved operation restored the 10518-row / 4096d authority generation and preserved the affected replica and incident evidence. This recovery did not deploy FTS or certify unrelated stores. The failed run and paused checkpoints remain recorded as failures, not retroactive passes.
- Replaced stub-only safety with an external bwrap user/network/PID/IPC/UTS namespace and mount boundary: pinned source-only view, read-only dependencies/tools, hidden host data/credentials, narrow environment/descriptor admission and fail-fast checks before active fixture imports. Unsupported or failed isolation refuses instead of falling back to the host. Durable evidence survives fixture cleanup; publication stubs target `fixture.invalid`.
- Removed the package-manager runtime layer from OpenClaw verify and FTS check/protocol doors, using `node --import tsx` like the writers. Exact arguments still reach the real validator unchanged; other ordinary verify targets retain their existing launcher. The sandbox fixture no longer launches pnpm or relaxes its environment to accommodate installation attempts. Normal `sync:openclaw` reconciliation still uses pnpm and is not certified by these gates.
- Accepted the exact Oracle-prepared three-file repair on laptop x64 with unchanged dependency metadata, stock and dedicated test type fences, one G1 run at 38 pass / 0 fail, and one full run at 156 / 0 across 76 cases: G1 38, G2 runtime 110 and G2 static 8. ARM fixtures passed the same contract cases. Native identity evidence showed one actual 0.40.0 x64 mapping, not the coexisting older native files. No broad suite, installation, paid query or production operation was repeated for this release.

### Complete the laptop production bootstrap; keep serving claims bounded

- After separate source and operational approval, agent-config executed one official `fts:openclaw` bootstrap and FTS-required verification on the laptop authority, API 0 and CPU affinity `0-1`, under real canonical FD 8 custody. The source checkpoint was `4ac84bb`; bootstrap reported created and verification returned the exact healthy marker. The 10518 unique rows / 4096d remained unchanged, with FTS statistics reporting 10518 indexed / zero unindexed and native query ok.
- Before/after complete id/text digests and all 12 physical row/vector payload-file path/size/full-hash records matched. Watermark/import-receipt state was unchanged; other data-file metadata was unchanged, not a whole-content audit of other stores. An independent regular-file pre-operation backup was hash-verified again and remains protected. The coordinator independently read the original outputs and recounted their recorded manifests rather than reopening production.
- Native lexical probes for `openclaw`, `andenken` and `oracle` each returned actual hits intersecting a nonempty expected-ID set. Those are positive lexical controls, not all-hit correctness, semantic recall, hybrid ranking, multilingual coverage or human usefulness scores. Existing embeddings and their model/dimension were not changed.
- The store grew from 19 files / 398142675 apparent bytes to 25 / 407694904 as index/metadata generations were added, without changing physical row/vector payloads. Ten resource samples recorded max owned allocation 408358912 bytes and min free 22540128256, with no observed budget violation and successful observer/cleanup closure. Four stage traces recorded no matching IPv4/IPv6 outbound calls. These are sampled/trace observations, not hard transient caps or an egress barrier. Forced-stop paths received static review, not a production fault-injection claim.
- Oracle compatible-source application and FTS-required publication were delegated to the Oracle coordinators and remain pending in this snapshot. No Oracle FTS serving effect, paid semantic query, loaded-reader/Pi parity or whole-corpus coverage is certified. Release publication is not a restart, package deployment, ordinary memory batch, compaction, pruning or authority transfer.

### Close the preceding operational and stewardship handoff

- Recorded the approved selected-sessions adoption, managed archive admission and normal all-track increment after `v2026.11.3`: the operational receipts reported sessions version 106 / 115920 unique 4096d rows on both hosts, MD 11218 and OpenClaw 10400 at that earlier checkpoint. These dated counts are not the later 10518-row FTS baseline or perpetual freshness claims. No paid full rebuild or comparison-store recreation was added.
- Aligned the maintenance skill's managed-corpus custody/skip/checkpoint instructions and the synthetic real-helper hash pin with the owner helper; disabled automatic maintenance in those synthetic Git fixtures. Runtime implementation and production data were unchanged by that documentation/fixture follow-up.
- Recorded the existing stewardship note refresh and the homepage coordinator's completed bilingual project publication separately from the still-unperformed garden export. Kept storage-amplification investigation distinct from retrieval comparison: the approximately 78% physical reduction cannot be explained by roughly 5.7% fewer rows alone, but exact native-history/layout byte attribution remains unproved. No old store was recreated or deleted by this release lane.

## v2026.11.3 — Selective sessions and guarded source custody

### Selective sessions candidate and explicit resume (#18)

- Added opt-in `control-v1` extraction for strict ACP lifecycle/notice blocks and exact Claude Code doorbell envelopes. Legacy extraction remains unchanged. Substantive remainders of originally eligible messages survive below the old length floor; this does not admit every short turn or authenticate human authorship from role metadata.
- Added API-0 source-pinned planning, canonical/non-symlink source guards, explicit sanitizer-conflict holds and credential-shaped S0 holds before embedding. S0 evaluates the whole logical message, not only individual chunks, so a chunk boundary cannot hide a detected token pattern. It is not a credential-validity check or a complete sensitive-content guarantee.
- Added isolated candidate build/measure commands, authority and paid gates, shared production/candidate writer locks, inherited eight-CPU affinity, capacity checks and source/policy pins. Production DBs and originals are preserved. Explicit `--resume` reconciles source hashes, manifest checkpoints and DB IDs/text hashes before reusing persisted work; unexpected files, duplicates, changed inputs and incompatible dimensions refuse rather than silently replaying everything.
- Candidate-only transient retry/backoff honors Retry-After and bounded jitter/attempt/time limits. Runtime receipts distinguish active work, human/implementation pauses, persisted reuse, call latency and estimated provider usage. Hard source, safety, dimension and capacity failures still stop; stale locks are not automatically reclaimed. The provider's existing timeout stops after response headers, so it is not a strict whole-body deadline.
- Added a deliberate `session-policy.json` pin mirrored in the sessions manifest. Missing one side, unknown values, malformed metadata and symlinks refuse rather than silently reverting a selected store to legacy extraction. Normal pinned indexing and estimates use the shared control/S0 path; unsupported in-place force and legacy CLI/Pi reindex paths refuse. Held-ledger metadata is strictly validated and advances only with a successfully processed file's checkpoint. Sanitizer conflicts explicitly stop that file without discarding its existing rows or checkpoint.
- Closed sessions-writer authority and fresh-paid guard gaps, including unknown devices, empty authority configuration, durable-only indexes and shell pre-destroy checks. OpenClaw prune now reuses that authority judgment before opening data, planning, applying or restoring: an unknown device cannot be authenticated by HOSTNAME or an empty authority, and only the existing exact `ANDENKEN_ALLOW_REPLICA_INDEX=1` override passes. A source rebuild does not update already loaded Pi functions: old `/memory reindex` remains prohibited until explicitly refreshed. No unrelated session was restarted.
- Integrated managed-corpus custody with the agent-config-owned archive helper. Actual inherited file descriptions survive the supported single-Node launch path; lost/wrong/foreign descriptors, symlinked lock paths and invalid Git markers refuse. Local warm/standalone indexing may read safe newer uncommitted originals without archive commits or Git HEAD/embedding-generation equality. Explicit global publication checkpoints before indexing, validates raw-source receipt before index publication and carries canonical Git history plus reverse annex-location log metadata. Managed global/full calls with `SKIP_GATHER=1` explicitly refuse before any paid work instead of bypassing their checkpoint; plain/local/dry-run behavior is unchanged. Root `.git` is excluded without losing nested harness dot directories; unmaterialized source pointers refuse rather than triggering an implicit get.
- Independent frozen-source regression passed 130 policy checks, 14 publication checks, 83 fake-helper custody/glue checks, 189 OpenClaw checks including synthetic prune-authority CLI refusals, six integration cases against the hash-pinned real owner helper on synthetic corpora, and type checking. Real-helper integration caught a generated-ledger timestamp refresh after checkpoint that made every receive fail; managed publication now ships the checkpointed ledger unchanged. These tests do not admit the production corpus, promote the candidate, certify loaded runtimes or manufacture human acceptance.
- The November 2 pinned plan selected 114786 sendable JSONL chunks from 3108 files, plus 103 already admitted closed-durable rows. Control selection removed 6909 of 121739 baseline JSONL chunks (5.675%); S0 held another 44 chunks in five messages. Eight short substantive remainders survived. The completed candidate contains 114889 unique 4096d rows with FTS and matching manifests; a stored-chunk S0 scan found zero pattern hits. This is structural/safety evidence, not human retrieval acceptance.
- The first paid attempt stopped on a provider timeout after persisting 52288 rows. An explicitly approved resume reused them and completed the remaining JSONL plus durable rows without resetting production. Active execution totaled about 75 minutes; wall time about 105 minutes included a roughly 30-minute recovery-development/human pause. Combined provider cost was estimated at $0.3841, not invoiced. Actual resume retries were zero; retry recovery was tested synthetically, not observed against a real 429 incident.
- Independent native metadata projections found the same 3100 files-with-rows in both stores, with neither direction adding or omitting a file. Production 121842 rows versus candidate 114889 differs by exactly the 6909 control-selection and 44 S0 chunks; this is not a claim that every message is retained. The pinned candidate's FTS covers 114889 rows with zero unindexed tail. Three API-0 native FTS keyword smokes passed on both stores; the old store's 15580-row incremental FTS tail is not missing vector embeddings.
- Seven paired CLI recovery probes preserved expected-file ranks for qmd retirement, org/golden, UUIDv7 admission and local/global sync; two scenarios missed in both stores. OpenClaw harvest's expected date-window files fell from production rank 3 to outside candidate top 10, despite retaining the substantive explanation. Notice removal is a possible contributor, not an isolated cause. All 140 top-hit excerpt addresses resolved locally without recall-log growth. Independent stored-text checks confirmed substantive explanations and identical single-chunk IDs/text hashes for three cases. These are bounded CLI/evidence checks, not a blanket quality improvement, native-Pi parity or a human usable verdict.
- Independent final measurement found candidate allocation 2045784064 B (1.905 GiB), versus the preserved production store's 9284018176 B (8.646 GiB): 77.96% smaller. This mixes fresh-store/history effects with selection; the selection-only raw float32 vector difference is about 108 MiB. No second fresh baseline was built, no old DB was deleted and no disk reclamation is claimed. Runtime adoption, current-writer compatibility, Oracle publication and human usefulness require separate gates.

### Scoped #16 recovery — reviewed source, verified maintenance and replica reconciliation

- Isolated the sync writer-race test in a temporary copy of the original script/library tree. The test now proves byte identity, busy exit 75, a temporary-only coalescing flock and unchanged real repo flock metadata; production lock paths were not changed.
- Preserved the full-text search array API while adding a request-local diagnostic observer. Normal zero matches, missing table/index, failed native queries and FTS-not-run are distinct. Fixed-code diagnostics propagate to CLI sessions/MD/OpenClaw JSON and Pi text/details; failures across used sessions and MD fallback legs aggregate without changing cross-axis fallback or ranking semantics. Malformed stored metadata throws a safe typed error rather than masquerading as an empty FTS result. Legacy filter/substring catch behavior was not broadly redesigned.
- Projected FTS `_score` and vector `_distance` explicitly. Added `test:diagnostics` with a type fence and synthetic store/report tests. Separated logical table statistics, manifest-reported bytes, physical data-file counts, disk usage and returned OptimizeStats in maintenance reports; unreadable fields say unknown. Existing optimize options and call count were preserved; no optimize was executed during the source-only verification phase.
- Implementer and agent-config independent source-only gates passed: FTS/consumer diagnostics 41, table-shape 18, durable reader/plan/source/lock/publication 87/34/82/29/7, unit 199, excerpt 76, type and shell checks. A private temporary outDir compiled the new helpers and passed compiled synthetic vector/FTS/reset/report gates; all 66 repo source/build file hashes remained unchanged by that gate and its temp files were removed. That phase touched no production data or deployed dist. `degraded: false` is not whole-search acceptance.
- A separately approved production 8-CPU optimize failed after 4.8 seconds in 0.40's automatic legacy FTS reindex path (`lance-index-13.0.0`, builder.rs:1501:31), rather than timing out. Agent-config's read-only recovery verified 109190 unique 4096d rows, durable 103, unchanged manifests and sampled FTS; logical fragments remained 15 while physical data files rose 25→27 and apparent bytes about 5.03→7.00 billion. Generated 0.15-FTS/tail/delete data reproduced the same panic. Fresh 0.40 FTS and explicit FTS replacement controls passed; the exact native defect and necessary fixture conditions were not isolated.
- One explicitly approved byte-identical sessions copy passed 0.40 FTS replacement (3.4s) and one unchanged optimize (5.5s), API 0 with no vector re-embedding. Distinct IDs/ID-set hash, source counts including durable 103, dimension 4096 and one uncapped 160-match FTS set were preserved; logical fragments fell 15→1 and indexed/unindexed rows became 109190/0. Two capped 1000-result probes changed top-K after BM25 recomputation; no full per-row text/vector byte-equality comparison was made. Physical files fell 27→20 but apparent bytes grew 6996478461→8428718720 despite reported pruning: no space-recovery success was claimed. Original content-tree and both manifest hashes were unchanged, the copy was deleted, and independent metadata review accepted the receipt with no blockers.
- Corrected the maintenance skill's physical-file/fragment confusion and removed the mandatory 20-file compaction trigger. Documented backup/rollback gates, bounded FTS and invariant checks, separate logical/physical reporting and stop-on-failure policy without changing default 4-CPU affinity, explicit CPU override or cleanup options. Source fixes were published as `0791093`; deployed dist and loaded-runtime applicability remain separate from source gates.
- On October 15, GLG separately authorized original sessions repair and normal all-live-track incremental maintenance. One explicit 0.40 FTS replacement (8 CPUs) and one optimize (16 CPUs) passed under the whole-window shared writer lock in 52.426s, with no retry or vector re-embedding. Versions 3832→3833→3835 preserved 109347 unique IDs/ID-set hash, source counts including durable 103, dimension 4096 and both DB manifests; FTS coverage reached 109347/0. Logical fragments fell 15→1 and physical data files 28→20, but apparent bytes grew 7015788960→8442821314: this was not space reclamation. The uncapped 173-match FTS set was preserved; capped top-K changed after BM25 recomputation. No full per-row text/vector byte-equality or human search-usefulness verdict was measured. A private, byte-verified version-3832 backup remains preserved; never restore it automatically over later valid increments. Repair receipt SHA256: `72f7b9fd0f5cb858ae4be204b80cea2457daf37d4c5db8855d2a926e4c65d5bb`.
- Normal sessions incremental maintenance then embedded 1293 chunks from ten files (five new/five stale), using 27 indexing calls plus one dimension preflight. About 401K tokens/$0.004 was an estimate, not a billing receipt; the $0.25 conservative estimate ceiling was the coordinator/reviewer's operational choice, not GLG's numeric budget or a vendor billing cap. Local verification passed at version 3846, 109509 unique 4096d rows, durable 103, no duplicate IDs/orphan sources, logical fragments two and FTS coverage 108216 indexed/1293 normal incremental tail. That tail is not missing vector embeddings. MD required zero embedding calls/transfer and verified 11078 rows on both hosts. OpenClaw completed two normal upstream incrementals, harvest, two confirmed-superseded prunes (8106→8104), logical compaction 7→1 and both-host verification/publication; upstream tokens/cost were unmeasured and are excluded from the sessions estimate. Six configured agents were clean plus one inactive/not-configured Claude entry. The pre-compaction absence of an OpenClaw FTS index remains a separate observation, not whole-hybrid health acceptance or an expansion of #16. Sessions Oracle publication was correctly held for capacity. Night final receipt SHA256: `0e405aa32d21a13ad1fcd810d5c7a3a15736788442635141d4f904916f109d82`.
- On October 16, GLG explicitly approved deleting only the old Oracle sessions replica, accepted low final headroom and retained responsibility for general disk cleanup. Both hosts' sync flocks/shared writer locks and an owned remote lease protected the fixed-version publication. Only the inode-verified old replica was removed; 76 files/8465569638 bytes were copied to hidden staging in 557.6s. A temporary controller's JSON key-order comparison falsely rejected equivalent manifest maps and stopped before promotion; joint static review had missed that defect. Source and staged data were sound. After independent review of order-insensitive comparison and exact original-stage guards, one controlled resume transferred zero data files/payload bytes, re-proved the full content-tree digest before/after the native stage probe, verified both DB manifests before atomic NOREPLACE promotion, and completed final verification. Oracle sessions availability returned at 08:54:09 KST after 27m56s of approved maintenance, about 14 minutes longer because of the comparator stop; resume completed at 08:54:38. No automatic retry, new bulk copy, paid call, compaction or source repair followed. Stopped/successful receipt SHA256: `59add3d93d720a058f9b6649890ebdda0bf148039bef6e83df26f36b1d0c6bf0` / `c4782c6a586acb46f4cbd9c8f835f8b0993d0c064ef80d986f06b33dff40bfa3`.
- Final source/Oracle verification matched version 3846, 109509 distinct IDs (ID-set hash `12d35736308e5e31`), pi 24959/Claude 84447/pi-durable 103, dimension 4096, FTS coverage/logical statistics, both DB manifests and additive corpus publication. Both hosts reported no duplicate IDs/orphans (2878 source files exist). All 76 dataset files matched full content-tree SHA256 `2363541c19788b39423c7b30d14393795962bf7343978c466124417e6cd55153`; this byte proof concerns replication, not unmeasured earlier per-row repair equality. Corpus inventory JSON/checksum list/roster matched at 3519 items (3518 JSONLs plus the already admitted closed SQLite snapshot); remote checksum verification passed. Authority index/DB manifests and corpus content pins were unchanged; only the allowed inventory generation stamp refreshed. The same staging inode became live, staging/aside/failed paths were absent, all children closed and both hosts' locks/lease released cleanly. The existing Opus lane measured execution; coordinator and agent-config independently read/hash-checked named metadata receipts without DB/remote/paid reruns, and final review passed with blockers zero.
- The publication hold is resolved for the selected snapshot, not for every live conversation: ten changed/new live files (about 106MB whole-file size at preflight) were deliberately not gathered/indexed. Oracle final free was 2237882368 bytes (about 2.24GB), above the accepted 1GiB operational runway but still low. Later normal increments require fresh estimates, compatible 0.40 readers and capacity checks; a paid full vector rebuild is unnecessary for this repair and remains separately gated. GLG owns further Oracle space cleanup and backup disposition. Exact native unwrap/retention causes, loaded-Pi behaviour and whole-search usefulness remain unclaimed, not new #16 acceptance conditions. GLG approved this final documentation commit/push; no new build/deployment, harness restart, tag/release, live durable admission or extra indexing was performed for that publication.

## v2026.10.15 — Durable conversations, Node 24 and LanceDB 0.40

### Runtime and storage compatibility

- Updated the development shell to NixOS 26.05 with default `nodejs` and Nix-provided `pnpm`; added `flake.lock`. The pinned Linux shell runs Node 24.21.0.
- Pinned `@lancedb/lancedb` to stable 0.40.0 (not the 0.41 preview), and replaced the schema-sentinel deletion's double-quoted SQL string with a standard single-quoted literal. A synthetic database written by 0.15.0 passed row, vector, legacy FTS and substring reads on an isolated 0.40.0 copy; offline regressions passed. An isolated copy of the production sessions DB also passed 0.40.0 read, synthetic-only write/delete, vector and native FTS checks without changing the original. Rebuilt `dist` and verified its synthetic create/reset paths; redirected the Nix shell banner to stderr to preserve JSON stdout. Old 0.15 scan/vector readers could read 0.40-written copy versions, but their FTS already failed on the pre-upgrade copy. Oracle was fast-forwarded to the same runtime revision, installed with the frozen lockfile and rebuilt; ARM64 native vector/FTS/reset gates, offline tests and JSON output passed. Running harnesses were not reloaded. The subsequent normal maintenance run verified all three production tracks on both hosts; #16 sessions compaction remains unresolved.

### Durable conversations: one source, two independent reading paths (#15)

- Added closed-snapshot census, raw entry windows and API-0 admission planning. Entries retain message boundaries, origin inference and its basis, explicit input/answer references, tool reports, compaction history and truncation markers. Physical conversation windows never silently merge root, fork or child histories.
- Added explicit `corpus:durable-admit` and incremental `index:durable` into the existing sessions store. Admission verifies roster, path, lineage and snapshot continuity; canonical copies join the corpus checksum inventory. A separate durable manifest records B.1 policy and processed-entry checkpoints only after successful writes.
- Preserved short human decisions and intermediate human-run replies. Mixed-origin replies remain named ambiguities; unfinished runs hold the checkpoint. Raw reading remains independent of embedding admission. One approved conversation supplied real-use evidence; this does not claim automatic collection of every durable session.
- Unified CLI and pi excerpt dispatch, with durable entry units, source/session identity, explicit answered-input pointers and absolute raw-reader commands. SQLite is never treated as JSONL.
- Admitted one authorized private snapshot to the canonical corpus and verified all 3,485 recorded corpus files. Its first incremental run added 103 rows: 107,553 → 107,656 sessions rows, 4096d, no duplicate IDs or orphan files. Provider statistics estimated 22,647 tokens / $0.00022647 across two calls, not a final billing receipt. One mixed-origin reply and one unfinished-run reply remained explicitly ambiguous/held; later live turns were not collected.

### Sessions integrity and publishing

- Added one cross-process writer lock for JSONL/durable indexing, admission, cleanup, compaction, rebuild and publication. Wrapper children re-enter only with a live owner's token. Busy/stale locks refuse with exit 75; stale locks are not reclaimed automatically. The existing sync-only flock keeps its distinct coalescing/wait behavior.
- Refused an indexed lineage moving to another winner path, preventing duplicate rows and repeated embedding charges. Embed, flush and manifest-save failures leave a retryable unfinished range without deleting accepted rows or other sources.
- Invalidated durable checkpoints before destructive reset/orphan deletion, including CLI, pi and rebuild paths. Fault-injection tests proved recovery after either side fails.
- Fixed publication reporting success after an earlier rsync failure: shell conditional contexts suppressed `errexit`. Every transfer now explicitly propagates failure. Publishing carries DB, both manifests (including durable-manifest absence) and corpus together; production-function stub tests cover each failed stage without network access.
- Added continuous type fences and offline reader/plan/source/lock/publication gates. Building dist does not refresh functions already loaded by running pi sessions; old `/memory reindex` must not race maintenance.

### Known operational limits

- Before the dependency upgrade, a real source-filtered search recovered the target answer at rank 1 and the human input at rank 4, but the FTS arm emitted a native Arrow/Rust panic which the wrapper caught as an empty arm. After upgrading to 0.40.0, native metadata-only production FTS probes returned 9 / 0 / 20 hits without that panic. This establishes the observed FTS path, not universal retrieval quality, a root cause, or closure of [#16](https://github.com/junghan0611/andenken/issues/16). Raw-reader acceptance, source indexing and whole-search acceptance remain distinct.
- The mandatory sessions compaction attempt was stopped at its configured 600-second limit. The coordinator's subsequent read-only verification still found 107,656 unique rows / 2,844 existing source files / 4096d, without duplicates or orphans; partial output increased fragments/storage to 23 / 4.7G. Compaction and the post-compaction FTS retest were not completed. No deadlock or root cause is inferred, and no retry or full re-embedding was performed.
- Existing running pi sessions retain previously loaded code after a build. Oracle's existing Pi was measured with the old 0.15 native module still mapped; fresh CLI processes use 0.40.0. No running harness was restarted, and active Pi FTS health is not certified. Only one approved durable snapshot was collected; live durable gathering remains explicit and outside ordinary JSONL sync.
- The lock test's sync subprocess touches the real repo's empty `data/.sync-sessions.lock` before it loses the shared writer lock. Oracle verification observed its mtime changing, with DB files and manifests unchanged. A test-only temporary-script-tree isolation fix remains follow-up work; production lock semantics were not changed.

### Completed authority maintenance and Oracle publication

- Agent-config executed the normal incremental workflow once: sessions processed 42 files / 2,567 chunks with no errors, and MD processed 41 files / 166 chunks with no errors. Estimated provider usage was approximately $0.008 and $0.001 respectively, not final billing receipts; upstream OpenClaw indexing cost was not measured. This release lane did not repeat paid work.
- Final authority and fresh Oracle CLI verification found sessions 109,190 rows, MD 11,078 and OpenClaw 8,076, all 4096d. Sessions and MD had no duplicate IDs or orphan source files; OpenClaw IDs were unique. Both hosts verified all 3,513 corpus files with no checksum mismatches, missing or untracked files. DB, both session manifests and corpus were published together.
- Both hosts retained 103 durable rows; the final B.1 dry-run had no pending rows, with one held and one ambiguous entry still explicit. Oracle's narrow approved original-entry window matched the original evidence without printing private text or widening the window.
- OpenClaw live checks passed before backing up and pruning exactly 18 confirmed-superseded rows; 880 archive rows were retained. Local and Oracle verification passed after publication. Compaction changed physical data files 15 → 16 and storage 168 → 304 MB, so it is not reported as a space reduction. Sessions remained at 25 physical data files / about 4.7 GB; the failed sessions compaction was not retried.

### OpenClaw harvest and maintenance since v2026.9.16

- Decoded upstream binary64 embedding blobs without re-embedding. Added a freshness board and same-snapshot reconciliation, refusing unbound generations and isolating failed agent deltas.
- Added backed-up, receipted stage-C pruning for dreaming and confirmed-superseded rows only. Session archives remain preserved; live rechecks protect against changed revisions and still-present dreaming files. Mass-decrease checks measure the actual prune step rather than accumulated archive stock.
- Folded harvest, freshness review, narrow pruning, compaction, verification and private Oracle publication into the normal maintenance skill. Added the explicit approved-durable prelude; ordinary sessions sync does not gather live durable databases or automatically index durable snapshots.

## v2026.9.16 — 네 번째 축이 서고, 읽기가 축을 만들지 않게 되었다

`v2026.9.4-docs.1` 이후 12일. 이 스냅샷의 주인공은 **OpenClaw 회수(tier 4)**다 —
축이 서고, 오라클 사설 복제까지 갔고, 그 과정에서 나온 경계 네 자리가 코드로 잠겼다.
그리고 `sorge#1`이 되돌린 한 자리가 더 크다: **읽기 명령이 축을 만들고 있었다.**

### OpenClaw — 네 번째 축 (`#13`)

- **봇들의 인덱스를 재임베딩 없이 회수한다** (`0fbc92a`). OpenClaw가 이미
  `qwen/qwen3-embedding-8b` 4096d로 구워둔 벡터를 그대로 가져오므로 **임베딩 API 0 calls**.
  첫 회수 4,651 chunks / 80MB. `sync:openclaw`(export+import) · `search:openclaw` ·
  `compact openclaw` · `status`에 축을 추가했다. append-only이며(그쪽 삭제를 따라가지 않는다)
  검색 폴백이 아니다 — INVARIANT §7.3.
- **harvest는 index authority 전용** (`3143d07`). `ANDENKEN_OPENCLAW_HOST` 기본값이
  `oracle`이라 오라클에서 `sync:openclaw`를 치면 **자기 자신에게 ssh해서 성사된다.**
  §7.1보다 나쁜 자리다 — `openclaw.lance`는 publish 단계가 없어 되돌릴 rsync가 없다.
  게이트를 `export-openclaw.sh` 맨 앞에 뒀다(거절이 **연결조차 안 한다**).
  실측: 타 호스트 exit 1 / ssh 0, thinkpad 정상 통과.
- **경계 재반입을 저장 층에서 끊었다** (`ab7d07e`). `>=` 경계는 없앨 수 없다(같은 ms에
  스냅샷 이후 커밋된 행이 있을 수 있다). 질의는 그대로 두고 `partitionByChange`가
  (id, updated_at)로 "이미 같은 걸 들고 있나"를 묻는다. 실측: 가져오는 행 449 → 449 **그대로**,
  **쓰는 행 449 → 0**, 실행당 파편 증가 +3 → **0**.
- **오라클 사설 복제** (`ec4fe9e`, `a080807`). 완성된 authority 스토어를
  `sync:openclaw:oracle`로 publish하고, publish 전에 authority를 verify한다 —
  검증 안 한 인덱스를 `rsync --delete`로 밀면 멀쩡한 레플리카가 나쁜 것으로 바뀐다.
  09-10 실측: 3,872 rows import → 5,935 chunks, local pre-publish + remote post-transfer
  verify, `compact openclaw` 21 → 1 fragments (148M → 102M), API 0.
- 경계 네 자리 수리(09-04): `search-openclaw`의 `minScore`가 **머지 스케일**에서 읽히는
  수인데 md 트랙의 0.05를 베껴 와 1위 말고 전부 잘렸다 → 0.001(실측 1건 → 10건).
  `>=` 경계 비용을 "한 행"이라 적은 주석을 사실로 정정(실측 312행 전부가 워터마크 ms에
  얹혀 있었고 그 위는 0). 워터마크를 **host별로** 만들고 양쪽 끝에서 거절(`_host`,
  옛 파일은 거절이 아니라 승계). 그쪽 sqlite를 read-write로 열던 것을 `sqlite3 -readonly`로
  — `VACUUM INTO`는 기본 read-write라 살아있는 WAL DB를 체크포인트할 권한을 갖는다.
- `verify openclaw` 추가(09-06). 그 과정에서 더 나쁜 자리가 나왔다: **모르는 대상은
  조용히 org로 떨어져** org의 44,916행과 orphan 373건을 openclaw 이름으로 찍고 있었다.
  이제 거절한다(exit 1). 실측: 4,737 unique · 261 source paths · 1 frag/82M · all passed.

### 읽기 경로가 축을 만들지 않는다 (`sorge#1`)

- **보고하는 행위가 대상을 존재하게 했다** (`1e61698`). 빈 `ANDENKEN_DATA` 실측:
  `search-openclaw`도 `search`도 lance를 **만들고** `count:0 exit 0`을 냈다.
  게이트는 md에만 있었고(`cli.ts:447`), pi 확장은 `session_start` hover에서도 만들고 있었다.
  → `VectorStore`에 opt-in `readOnly`: mkdir·connect **앞에서** 거절하고 `AxisAbsentError`.
  `agent-config` wrapper와 같은 JSON·같은 **exit 4**라, wrapper는 빠른 길이지 유일한 문이 아니다.
  INVARIANT §7.4 / §7.5.
- 부수: `status` 워터마크가 **UTC를 라벨 없이** 찍고 있었다(KST와 9시간) → KST 표기.
  `openclaw-importer.ts`는 tsconfig `include`에 없어 **한 번도 타입체크된 적이 없었고**,
  넣자마자 실제 타입 오류가 하나 나왔다. `md-search.ts`도 같이 넣었다.
- 새 테스트 `./run.sh test:absent` (API 0, 25건). 이 고장은 **조용해서** 라이브 런으로는
  구분이 안 된다 — fixture만이 잡는다(INVARIANT §8).

### 인덱싱

- **FTS 인덱스를 증분마다 다시 굽지 않는다** (`b8c2484`). LanceDB `createIndex`의 기본
  `replace: true`는 호출마다 새 on-disk 인덱스 세대를 만든다. 이미 있으면 그냥 둔다 —
  갓 들어온 파편은 여전히 검색되고, `table.optimize()`가 명시적 compaction 때 접는다.

### 문서

- `CLAUDE.md`로 `AGENTS.md`를 Claude Code 세션에 배선했다 (`67188c2`).
- 세 라이브 축(sessions / md / openclaw)의 09-10 최신화 receipt를 `NEXT.md`에 남겼다.

### 리뷰로 닫은 것 — agent-config `v2026.9.16` 세션 warm-on-demand

andenken 코드는 한 줄도 바뀌지 않았다. 담당자 몫은 **검토 세 번**이었다:
설계·비용·지연 판정 → Pi seam이 실제로 존재하는지 → 구현 교차검토.
BLOCKER 2건(CLI `set -e`가 warm 실패를 검색 실패로 승격 / `tool_call` 핸들러의 throw가
`emitToolCall`의 무-try-catch를 타고 `session_search`를 차단)을 짚었고 둘 다 닫혔다.
근거 수치와 Stage 1(tail-delta) 설계·이동 규칙은 `NEXT.md` §세션 tail-delta에 남겼다.


## v2026.9.4-docs.1 — 담당자 문서를 대문에 걸고, 사본 다섯 장을 같은 날 옮긴다

`v2026.9.4`가 README와 AGENTS.md만 옮겼다. 그러고 나서 NEXT에
"`ROADMAP`·`COMPARISON`·`INVARIANT`는 아직 `--push` 시대의 말로 적혀 있다"라고
적어 두었는데, **그게 정확히 09-03에 일곱 번 반복된 결함의 모양이다** — 정본이
움직이고 사본이 뒤에 남는다. 그래서 다음 세션으로 넘기지 않고 같은 날 닫는다.

### 담당자 문서를 대문에 건다

- 리포의 공개 담당자 문서는 이 파일들이 아니라 **Denote 노트
  [`20260319T110800`](https://notes.junghanacs.com/botlog/20260319T110800.html)**
  (§andenken: 존재의 뜻새김, 시맨틱 메모리를 넘어서)다. README 맨 위와
  Further reading에 걸었고, `## Why the name`의 링크도 "Naming document"에서
  **담당자 문서의 ARCHIVE에 네이밍 기록이 있다**로 바로잡았다 — 담당자 문서를
  각주로 걸어 두고 있었던 셈이다.
- AGENTS.md §Who I Am에 **Denote ID·org SSOT 경로·export 경로·공개 URL**을 표로
  박고 역할 분담을 적었다: 이 파일은 리포 안의 상시 기준선, **노트는 담당자가 밖으로
  내는 보고**. 보고를 쓸 때는 `히스토리` 줄(날짜·행위자·무엇이 바뀌었나)을 남기고
  조용히 덮어쓰지 않는다. 같은 축의 이웃 ID(`20260408T120252` 기억 주인 축 ·
  `20260312T174622` agent-config · `20260309T194058` dictcli)도 함께.

### 대문이 하는 일을 보이게

- **`## What It Does`를 다시 썼다.** 담당자 문서의 정의를 그대로 가져왔다 — andenken은
  세션을 살려 두는 하네스도, 개념어를 잘 찾는 검색 벤치마크도 아니다. 시간축은
  뼈대이고 임베딩은 렌즈이며, 두 방향(시간→뜻 / 뜻→시간)으로 돈다. **명시된 날짜는
  구조적으로 먼저 읽고, 임베딩 결과가 시간의 진실이 되는 일은 없다.**
- 북극성을 어휘 프로브 대신 **실제 시간축의 두 날**로 적었다. 2026-02-07(산출물은
  전부 침묵하지만 가족 611.6분·독서 358.6분·수면 484.6분을 산 날 — "빈 날"이라
  답하면 실패)과 2026-07-11(깊이 2·3 산출물 0, 저널엔 `장염 복통`·`인간 환멸` —
  "아무것도 안 했다"가 아니라 기록의 *깊이*를 구분해야 하는 날).
- **`### What andenken does not own` 신설.** 경계는 기능만큼 하중을 받는다. 일곱 줄
  전부 그것을 실제로 소유한 담당자 이름을 댄다(timeline / entwurf·meta-bridge /
  agent-config / dictcli / denotecli / OpenClaw / GLG). overlay·bridge mailbox를
  제3의 세션 소스로 임베딩하지 않는다는 규칙도 여기 — 기능처럼 보이지만 경계다.
- **`### Is it any good?`** — `accept`의 3층(인덱스 건강 API 0 / 회수 거동 /
  **사람의 판정**)을 적었다. 초록색 집계는 사용자 수용이 아니다.
- Multi-Harness에 **공유 코어**를 적었다: `knowledge_search`·`search-md`·`golden`이
  모두 `searchMdCore()`를 부른다. 그리고 표면마다 도달이 다르다는 것 —
  CLI에 있는 축이 pi 도구면에 없을 수 있고, 그걸 문서가 말해야 형제가 없는 것을
  찾아 헤매지 않는다.

### 사본 다섯 장 — decay는 넷, `--push`는 셋에 남아 있었다

정정은 **현재 상태를 주장하는 문장**만 건드렸다. 날짜가 박힌 히스토리 항목은
그때의 사실이므로 그대로 둔다.

- **ROADMAP**: 비교표의 `Temporal decay | enabled | 30d vs 14d` 행, 세션 규모
  (`1,600+ / 28,537` → **1,627 files / 76,044 chunks**), md 규모
  (**2,230 indexed / 10,704 chunks**). 운영 신호 표에서 `시간당`으로 적혀 있던
  `sync-sessions.sh` 한 줄을 `--local` / `--global` / `corpus:gather` /
  `corpus:manifest verify` 네 줄로 갈랐고, "sessions → oracle **자동화 미정**
  (ad-hoc rsync)"을 `--global` publish 계약과 authority 게이트로 교체. 역할 분담의
  OpenClaw 행에 **#13은 회수이지 동기화가 아니다**를 명시. History에 08-10 ·
  09-02 · 09-03 · 09-04 추가.
- **COMPARISON**: `Time signal`, parity 표의 `Temporal decay`, OpenClaw 포팅
  검토표의 "session 14일 / md 0일이라 정합" 판단, Hermes 3자 비교표의
  `hybrid + MMR + decay` — 네 곳. 특히 "값 차이는 코퍼스 성격 차이라 정합"이라는
  옛 판단은 **세션 코퍼스가 몇 년을 거슬러 올라가는 축**이라는 사실 앞에서 뒤집혔다.
- **INVARIANT**: §0의 파이프라인 서술에서 decay 제거. §6.6을 **코퍼스까지 확장** —
  세션 트랙은 인덱스·매니페스트·코퍼스가 함께 publish된다(인덱스만 밀면 소스 없는
  orphan, 09-03 실측 7건). §7.1을 `ANDENKEN_INDEX_AUTHORITY`로 다시 쓰고 **push가
  아니라 색인 진입을 막는다**는 것과 게이트가 Step 0 뒤에 있는 이유를 적었다.
  **§7.2 신설 — 최근성은 정렬이지 곱셈이 아니다.** 새 트랙이 0이 아닌 half-life를
  조용히 되살리지 못하게 하고, `golden-queries.ts`가 인라인 사본으로 옛 상수를
  들고 있었던 사건(`f048a0a`)을 그 자리에 증거로 남긴다.
- **README·AGENTS**: Stack / `retriever.ts` 한 줄 설명에 남아 있던 decay 표기 정정.

### 검증

- `test:unit` 197 passed / 0 failed.
- 잔여 검사: 다섯 문서에서 `--push`는 deprecated alias 표기와 2026-07-14 관측
  기록만, decay는 "꺼져 있다"는 서술과 §7.2 본문만 남는다.


## v2026.9.4 — 기억 갱신이 두 박자로 갈리고, 대문이 그 자리를 따라간다

`v2026.9.3`이 **입력면**(기기 합본 코퍼스)을 바꿨다면, 이번은 **호출면**이다.
증분은 기계에 맡길 수 있게 싸지고, 두 기계가 같은 기억을 갖는 순간은 사람이 쥔다.
그리고 그 결정을 대문과 담당자 문서가 처음으로 같은 말로 적는다.

### 세션 sync — `--local` / `--global`

- **기본값이 `--local`이 됐다.** 이 기기의 라이브 세션만 색인하고 **ssh를 한 번도
  쓰지 않으며 복제본을 건드리지 않는다.** 타이머로 돌릴 만큼 싸고, systemd 유닛은
  이미 리포에 있다(설치는 안 됐다).
- **`--global`은 한 act다** — 전 기기 `gather --strict` → embed → verify →
  인덱스·매니페스트·**코퍼스**를 함께 publish. 셋을 묶은 이유는 실측이다: 09-03에
  양 트랙이 각각 오라클에 **소스 없는 인덱스**를 남겼고, 오라클 orphan 7건이 정확히
  "인덱스는 갔는데 코퍼스가 gather보다 뒤처진" 모양이었다. INVARIANT 6.6이 DB와
  매니페스트를 묶었듯, 이제 코퍼스까지 같이 간다.
- `--push`는 deprecated alias로 남긴다.
- **자동화는 하지 않는다(GLG).** 다만 이건 *거절*이 아니라 **범위 결정**이다 —
  잦은 증분은 기계가, *정합의 순간*은 사람이. GLG가 그날 댄 이유는 정합이 아니라
  =오는 것= 이었고 =당분간= 이 붙어 있었다. 날짜가 박힌 결정이지 영구 원리가 아니다.

### 스킬 문서 — 정본이 움직일 때 사본이 뒤에 남는다

- `andenken-embed` SKILL.md가 **오퍼레이터가 실제로 하는 부탁**으로 시작하도록
  머리를 바꿨다. 라우팅 표가 계약이다(1 노트북 / 2 글로벌 / 3 가든 / 4 OpenClaw).
- `corpus:replicate`를 push 시퀀스 **안에** 넣었다. 밖에 적힌 절차는 안 불린다.
- **리플리카의 orphan은 리플리카 탓이 아니라 소스가 뒤처졌다는 신호**라고 적었다.
  진단을 결과가 아니라 원인 쪽에 두는 문장.
- **문서만 읽은 테스터를 불러 실제로 치게 했더니 구멍 다섯이 나왔다.** 표를 복사해
  실행하니 없는 명령이었고, "네트워크 없음"이 오프라인으로 읽혔다. 자동화가 없는
  설계에서 **요청과 명령 사이에 서 있는 것은 문서 하나뿐**이므로, 문서의 소유는 곧
  검증 의무다.
- 같은 날 결함 둘이 더 나왔고 둘 다 같은 과였다. `--help`의 **고정 줄번호**
  (`sed -n '2,32p'`)는 헤더가 자라자 Usage를 잘라먹었다 — 범위를 줄번호가 아니라
  **코멘트 블록 끝에 앵커**했다. 스킬 아래쪽 네 절은 상단을 고친 뒤에도 계속
  `--push`를 권하고 있었다. **일곱 중 다섯을 남이 잡았다**(형제 둘, 테스터 하나).

### 문서 — 대문과 담당자 문서를 코퍼스 시대로

- **README**: 맨 앞에 `## Who owns the memory`를 세웠다. DB가 주인인 가족
  (beads·Letta·Hermes)의 정반대 꼭짓점이라는 포지션과, 그것이 이 리포에서 눈에
  보이는 형태 셋(자동으로 꿈꾸지 않는다 / 기억이 기계가 아니라 사람을 따라간다 /
  문서의 소유는 검증 의무). 공동 레퍼런스
  [botlog 20260408T120252](https://notes.junghanacs.com/botlog/20260408T120252.html)로
  링크 — andenken·agent-config·dictcli·nixos-config·aionsclubs가 각자 자리에서
  같은 질문에 답한 문서다.
- **README 아키텍처 도해의 사실 오류 수정**: `Temporal Decay`가 여전히 기능처럼
  적혀 있었다. 두 라이브 트랙 모두 `recencyHalfLifeDays: 0`이다
  (`index.ts` · `cli.ts` 세션 분기 · `md-search.ts`). 왜 껐는지(보통 hit 약 49일,
  강한 hit 약 85일에 `minScore` 아래로 사라짐 = 랭킹 신호의 탈을 쓴 하드 삭제)와
  최근성 의도가 `--mode recent`로 갔다는 것을 본문에 적었다.
- **README 세션 소스절을 코퍼스로 다시 썼다** — 라이브 경로 앞에 device 한 마디를
  덧댄 레이아웃이 계약이라는 것, 추가 전용·실복사 두 규칙, 왜 필요했는지의 실측
  (oracle 고유 455건 / 0.69GB, openclaw workspace 64건은 노트북에 한 건도 없음),
  git 대신 체크섬 매니페스트를 고른 이유(806MB 팩 + gitleaks 47분 47초), 그리고
  `MANIFEST.sha256`은 **andenken 없이 검증된다**는 것.
- **README 운영절**에 `sync:sessions --local|--global` · `corpus:gather` ·
  `corpus:manifest verify` · `accept`를 세우고 `ANDENKEN_INDEX_AUTHORITY` 게이트를
  설명했다. 수치를 현재값으로 갱신(sessions 76,044 / 1,627 files,
  md 10,704 / 2,230 files). milestone에 09-03·09-02·08-10을 추가.
- **AGENTS.md**: §Session corpus sources를 코퍼스 계약으로 교체(`MANIFEST.json`
  SSOT · `DEVICES.json` roster 분리 이유 · gather가 실패하면 색인을 거부),
  endpoints 표의 sessions 행, `sync-sessions.sh` 운영절, cadence절을 갱신.
  cadence절은 authority 게이트가 **push가 아니라 색인 진입**을 막는다는 것과
  왜 그래야 하는지(push만 막으면 리플리카가 스스로를 포크한다 — 2026-06-19→07-06,
  27,966 vs 24,882)를 적는다. Pointers에 CHANGELOG와 기억 주인 레퍼런스 추가.

### 이슈

- **#10·#11 닫힘.** #10의 마지막 갭은 처방이 뒤집혔다 — "코퍼스 밖"이 아니라
  **JSONL이 없다**(sqlite 이관). 300KB 플로어는 모순이 아니었고, 가드 창은 이미
  닫혀 있었다.
- **#13 신설 — OpenClaw 기억면 회수.** OpenClaw가 6봇 세션을 이미
  `qwen/qwen3-embedding-8b` 4096d로 임베딩해 뒀다. **같은 모델·같은 차원이라
  재임베딩 없이 import**하면 된다(약 80MB, API 0원). 코드는 아직 한 줄도 없다.

### 실측

- 양쪽 최종 상태: sessions **76,044 chunks / 1,627 files**, md **10,704 / 2,230**,
  코퍼스 2,181 files / 3.0G, 양쪽 verify 통과. 09-03 임베딩 총비용 약 $0.005.
- `test:unit` 197 passed / 0 failed.


## v2026.9.3 — 통합 세션 임베딩: 기기 합본 코퍼스 위에서 굽는다

`v2026.8.10` 이후 **세션 축의 입력 자체가 바뀌었다.** 한 기계의 라이브 저장소가
아니라 양 기계를 합친 코퍼스를 인덱싱한다. 그 위에서 오래된 결함 둘(2K 절단,
14일 decay)이 닫혔고, 교차검수가 다섯 번째까지 잡아냈다.

### 세션 코퍼스 — 새 입력면

- **`~/repos/gh/session` 코퍼스**가 SSOT가 됐다. 레이아웃 `<device>/<하네스 원래
  저장 경로>` — 라이브 경로 앞에 device 한 마디만 덧댄 모양이고 **이게 계약이다**.
  `detectSource`는 `/.claude/`로, `extractProjectName`은 `projects`/`sessions`
  세그먼트로 판정하므로 둘 다 무수정 통과하고 **lance 스키마 변경이 없다.**
  규칙 둘: 추가 전용(`--delete` 없음), 실복사(하드링크 금지 — 공유 inode는 다른
  기계로 옮길 수 없다).
- **왜 필요했나(실측)**: 필터 적용 후 thinkpad 1,137 / oracle 1,008, 겹침 553,
  **oracle 고유 455건(0.69GB)**. 정체는 `entwurf` 194 · `nixos-config` 79 ·
  **openclaw workspace 64(thinkpad에 한 건도 없음)** 등. 오라클 에이전트가 시맨틱
  검색하면 자기가 한 일이 안 나오고 있었다.
- **git이 아니라 체크섬 매니페스트.** 코퍼스를 git으로 한 번 커밋해보고 물러섰다 —
  단일 커밋에 **806MB 팩 + gitleaks 47분 47초**가 들었고 추가 전용 데이터엔 읽을
  diff도 다시 쓸 히스토리도 없다. `MANIFEST.json`(SSOT) + `MANIFEST.sha256`
  (`sha256sum -c` 호환 — **andenken 없이 검증된다**). 전건 해시 3.5초 / 정상 갱신
  0.07초 / 전건 verify 2.2초.
- **`DEVICES.json` roster를 MANIFEST와 분리.** 코퍼스 디렉터리 목록을 roster로
  쓰면 **은퇴한 기계에 평생 접속을 시도한다.** `state: active|retired`,
  `transport: local|ssh|push`. push device는 조용히 건너뛰지 않고
  `delivered by push — not pulled from here`라고 말한다.
- 표면: `corpus:gather` / `corpus:manifest` / `corpus:replicate`. gather는
  `sync:sessions`·`rebuild:sessions`의 Step 0으로 자동 실행되고, **실패 시 인덱싱을
  거부한다**(신선도 불명 코퍼스로 인덱스를 만들지 않는다).

### 오늘 닫힌 품질 결함 둘

- **2K 절단 폐기.** `truncateText(text, 2000)`이 턴의 앞 2,000자만 임베딩하고
  있었다. 실측: user turn의 **30.3%가 2,000자 초과**(최장 79,928자), **전체 user
  문자의 51.1%가 색인 밖**. 프롬프트 원문을 회수하려고 모은 코퍼스를 굽는 시점에
  잘라내고 있었던 셈이다. `splitForEmbedding`이 문단→줄→문장 순으로 넓은 이음매부터
  나눈다. 요약이 아니라 분할이라 **모든 문자가 정확히 한 part에 살아남는 것이
  테스트의 핵심 불변식**이다. compaction summary도 함께 분할.
- **14일 recency decay 제거.** 점수에 `exp(-ln2 × 나이/14)`를 곱한 뒤 `minScore
  0.001`을 적용해, 보통 hit는 **약 49일**·강한 hit도 **약 85일**이면 바닥 아래로
  떨어졌다. 몇 년을 거슬러 올라가라고 만든 기억축에서 계절 하나를 넘기면 지우는
  감쇠는 **랭킹 신호의 탈을 쓴 하드 삭제**였다. 최근성 의도는 `mode=recent`가 담당한다.

### 권위와 안전 — 인덱스를 누가 쓰는가

- **`ANDENKEN_INDEX_AUTHORITY`(기본 `thinkpad`) 게이트.** `INVARIANT.md` §7.1대로
  canonical host만 인덱스를 쓴다. **`--push`만이 아니라 인덱싱 진입 자체를 막는다** —
  push만 막으면 정본은 지켜지지만 리플리카가 스스로를 포크하는 것은 열려 있고,
  그게 §7.1이 실제로 이름 붙인 실패다(2026-06-19→07-06, 27,966 vs 24,882).
  게이트는 Step 0 뒤라 **거절된 호출도 gather는 마친다** — 리플리카 세션은 소스
  파일로 authority에 가서 밀려오는 인덱스에 담겨 돌아온다. 탈출구
  `ANDENKEN_ALLOW_REPLICA_INDEX=1`은 따라잡는 수단이 아니라 포크다.
- **재현가능성 — 서버에서도 굽을 수 있다.** `thinkpad → oracle` ssh만 되고 역방향은
  안 되며, 뚫어도 **노트북이 꺼져 있으면 못 당긴다**. pull 대칭을 포기하고 push
  모델로 갔다. 양 기계에서 같은 명령이 같은 뜻으로 돈다(코드 HEAD·코퍼스 sha256
  전건·견적 $0.2480 vs $0.2481).
- `rebuild-sessions-full.sh`에 **writer lock**(destroy보다 먼저 잡아 경합에서 진
  실행이 무언가를 지우는 데까지 가지 않는다)과 **Step 0 gather** 추가.
- 버그 2건: `gather-corpus.sh`가 다른 env 이름을 읽어 **다른 데를 수집하고 다른
  데를 색인**할 수 있었다. 두 스크립트가 `~/.env.local`을 안 읽어 직접 호출·systemd
  경로에서 **조용히 라이브 저장소로 폴백**했다.
- 오라클 라이브 중복본 **548건 / 0.70GB 삭제**(md5 전건 검증 후) — gather의 오라클
  열거가 1,008 → 460건.

### 첫 통합 재구축 (2026-09-03)

**75,267 chunks / 1,608파일 / 1.7GB / 4096d**, 8,055초, 전량 $0.25. verify는
thinkpad·oracle 양쪽 통과.

- **cutover 무결성**: 인덱스 경로 100% 코퍼스, 옛 라이브 경로 0건.
- **합본 증명**: thinkpad에 한 건도 없던 오라클 openclaw 세션이 최상위 hit.
- **분할 효과**: 7,371턴이 분할, **25,133 chunk(전체의 33%)가 그 덕에 존재**.
- **턴 cap 수치**: parts 분포 2–5 **6,110** / 6–10 **1,035** / 11–40 **222** /
  **41+ 단 4개**(487, 386, 86, 49). cap 40이면 건드리는 턴이 4개다.
- 굽는 중 3파일이 OpenRouter 60초 타임아웃으로 실패했으나 인덱서가 파일 단위 에러를
  모아 끝에 throw하므로 인덱스는 온전했고 증분이 err:0으로 채웠다. **재구축 불필요.**

### 골든

- **`golden-queries.ts`의 세션 분기가 프로덕션이 삭제한 decay를 아직 주입하고
  있었다.** 코드베이스에 남은 유일한 `14`였다. 게이트가 몇 달 된 hit를 `minScore`
  아래로 지운 뒤 그 부재를 근거로 질의를 실패시키고 있었다 — **하네스가 자기 증거를
  지우고 있었다.** md 분기는 `searchMdCore`를 부르는데 세션 분기만 인라인 복제본이라
  프로덕션 변경이 게이트에 안 닿았다. `operational-recovery` 4/5 → 5/5, 전체 30/32.

### 그 밖

- `redact-credentials.py` — 토큰 경계 강제 시 고유 20개, 임베딩 입력과의 교집합
  6 chunks / 4파일 전부 `role=user`. **GLG 판단으로 치환 중단**, 스크립트는 보존.
  주의: **500 vs 20은 다른 정규식이 잰 다른 축이다**(500은 좌측 경계 없는 prefix
  매칭의 오탐 포함).
- md 문서 우선 검색 결과 압축(`088502b`).
- `andenken-embed` 스킬에 코퍼스 축 문서화. 스킬이 아직 "라이브 저장소를
  인덱싱한다"고 말하고 있었다.
- 낡은 테스트 단언 하나 정정: `all chunks ≤ 2000 chars`는 2K 절단 시대의 상한이었다.
  분할은 짧은 꼬리를 마지막 part에 접어 넣으므로 실제 상한은 `target +
  minTailChars + 1 = 2201`이다(실측 최대 2193). 절단이 사라진 뒤에도 절단을 재고 있었다.


## v2026.8.10 — 수용 판정 표면 + 세션 코퍼스 현행 파일명 정렬

`v2026.6.19` 이후 두 갈래가 닫혔다. 하나는 **"사용자에게 무엇이 좋아졌나"를 묻는
수용 판정 표면**이고, 다른 하나는 **세션 코퍼스 admission을 현행 native 파일명으로
되돌린 정정**이다.

### Acceptance / retrieval 품질
- `./run.sh accept` + `acceptance-cases.json` + `andenken-acceptance` 스킬. 세 층
  분리(인덱스·운영 건강 / andenken 검색 행동 / **인간** usable·partial·not-improved
  판정). 기본 API 0, `--retrieval`로만 유료 질의 임베딩. `--compare`는 두 런이 같은
  것을 재지 않았으면 방향 판정을 거부한다. 자동 런은 판정을 세울 수 없다.
- golden에 md 트랙 추가, org 트랙 은퇴, 트랙별 독립 채점. `md-search.ts`
  `searchMdCore()`를 `cli.ts search-md`와 golden이 공유.
- 품질 방향을 canonical 시간축(harness `timeline`)에서 도출하도록 재정렬. 어휘형
  golden은 컴포넌트 테스트로 강등, north-star는 time↔meaning 두 회전.

### Sessions 운영
- `sync-sessions`를 flock 단일 writer로 보호.
- oracle rsync에 `session-manifest.json`을 DB와 **항상 함께** 밀도록 수정
  (INVARIANT 6.6).
- 임베딩 대기가 0일 때도 replica push가 진행되도록 수정.
- 세션 교차폴백을 비활성 `org.lance` 대신 md로 보냄.

### 세션 코퍼스 admission 정정
- admission을 현행 native id suffix **`_<UUIDv7>.jsonl`** 단일 규격으로 정렬.
  하위호환 없음 — garden-id `_YYYYMMDDTHHMMSS-<hex6>`, UUIDv4, `_entwurf-`,
  `_delegate-`는 OR로 되살리지 않는다 (GLG 판정 2026-08-10).
- **종의 역사 정정.** UUIDv7은 새 종이 아니다 — pi는 2026-04-15부터 써왔고,
  garden-id 형식과 2026-06-03~08-06 내내 병존했다. 바뀐 것은 **2026-08-07부터
  UUIDv7 단일**이 되었다는 점이다. garden-id를 계속 요구하던 필터는 그날부터 신규
  pi 세션을 0건 받아들였다 — 에러 없이 코퍼스의 pi 절반이 조용해졌다.
- 파일명은 **코퍼스 소속만** 결정한다. created-at prefix는 일부러 검사하지 않으며,
  `garden id ↔ nativeSessionId ↔ transcriptPath` join은 entwurf meta-record 소유다.
- `session-filename.test.ts` 픽스처(API 0) + 운영 진입점 `./run.sh test:filename`.
  짝인 `agent-config/skills/session-recap`과 같은 규격을 공유하며 함께 움직인다.
- **실측 효과 (2026-08-10T17:39 KST 스냅샷, 300KB 상회·tmp 제외):** pi UUIDv7
  218건이 매니페스트에 없다 — 8/07 이후 gap 21건, 나머지 197건은 `v2026.6.19`가
  "pre-0.9.0 `_<uuid>`"로 은퇴시켰던 세션의 소급 재편입이다. 동시에 이미 인덱싱된
  garden-id 333건이 discovery에서 이탈한다(청크는 잔존). 살아 있는 transcript가
  300KB를 넘을 때마다 gap 수가 움직이므로 **수치의 권위는 문서가 아니라
  `./run.sh estimate:sessions`**다. 재인덱싱은 GLG 게이트 앞에 정지 상태로 남는다.

### 문서 / 조사
- openclaw `v2026.6.33` retrieval 이식 조사 + Hermes memory survey (COMPARISON §11–12).
  이식 대상 없음을 근거와 함께 확정.
- 가든의 controlled English tag vocabulary(~1,243) 기록 — org 태그 수프가 md에
  닿지 않는 이유.
- `andenken-embed` 유지보수 스킬(status → sync → verify → compact → oracle push),
  compact 4코어 pin.
- 은퇴한 Gemini 임베딩 스위트 제거.

## v2026.6.19 — 강화된 규약: 세션 코퍼스 정밀화 + openclaw 6.8 정렬

andenken의 첫 CalVer 스냅샷. 이 태그까지 sessions / md(public garden) / org
세 기억축과 doctor·golden·manifest 운영 인프라가 자리잡았다. 이번 창의 닫힌 작업:

### Sessions
- 세션 임베딩 코퍼스를 "핵심만"으로 정밀화. 가드 3종(`session-indexer.ts`):
  - tmp/probe/release-gate 디렉토리 제외(양 런타임, `isExcludedProjectDir`).
  - 300KB 미만 제외(`MIN_SESSION_SIZE_BYTES` 2048 → 300×1024, `size > MIN`).
  - pi 구형 파일명 제외 — pre-0.9.0 `_<uuid>`/`_entwurf-`/`_delegate-` 폐기,
    garden-native `_YYYYMMDDTHHMMSS-<hex6>` 만 인덱싱(`isGardenNativePiFile`,
    pi-shell-acp SSOT `SESSION_ID_RE`에 anchoring). claude는 UUID라 tmp+size만.
  - 실측 코퍼스: pi 1041→94, claude 786→282. GPT-5.5 분신 공동검토 반영
    (regex anchoring, `> MIN` 정확화, tmp 주석 범위 정정).
  - OpenRouter Qwen3-Embedding-8B 4096d full rebuild로 cutover.
- delegate golden query 제거(구형 `_delegate-` + <300KB라 새 코퍼스에서 탈락).
- pi-shell-acp 0.9.0 garden-native identity 정렬 흡수(entwurf 파일명 종 폐기 →
  헤더 id + session-name 태그로 이동).

### OpenClaw 동기화
- openclaw baseline `v2026.6.1` → `v2026.6.8` 재정비 + 기억축 재검수. memory-host-sdk
  md 청킹/임베딩 로직 무변경(주석 스위프), sqlite-vec robustness 하드닝, active-memory
  검색 API 계약 무변경 확인 → andenken 비이식. COMPARISON.md 재정렬 불요.

### Watching (parked)
- OKF(Open Knowledge Format) 관찰 항목 등록 — 따라가지 않되 export target 후보로
  유연성 확보. durable Denote ID가 OKF 경로기반 ID보다 우위.
- pi-shell-acp 1.0.0 session ontology 2차 정렬 대기.
