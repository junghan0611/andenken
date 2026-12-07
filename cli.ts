#!/usr/bin/env npx tsx
/**
 * Semantic Memory CLI
 *
 * Thin CLI wrapper over the existing semantic-memory modules.
 * Designed for Claude Code skill invocation.
 *
 * Usage:
 *   cli.ts search-sessions <query> [--limit N]
 *   cli.ts search-knowledge <query> [--limit N]  # compatibility alias for search-md
 *   cli.ts status
 *   cli.ts reindex [--force]
 */

import { embedSplitFor, profileOfProvider, writerRefusal } from "./embedding-profile.js";
import { withEmbedSplit } from "./session-indexer.js";
import * as path from "node:path";
import * as fs from "node:fs";
import {
  createSessionProviderFromEnv,
  createOpenclawQueryProviderFromEnv,
  createMdProviderFromEnv,
  type EmbeddingProvider,
} from "./embedding-provider.js";
import { VectorStore, getSessionsDbPath, getMdDbPath, getOpenclawDbPath, getDataDir, isAxisAbsentError, EXIT_AXIS_ABSENT, type SearchResult, type SearchFilters } from "./store.js";
import { findSessionFiles, extractSessionChunks, normalizeSourceFilter } from "./session-indexer.js";
import { retrieve, expandQueryForBM25, getShortCJKTokens, sortByTimestampDesc, type MergeStrategy } from "./retriever.js";
import { readHitExcerpt, isHitExcerpt, type HitExcerpt, type HitUnsupported } from "./session-excerpt-dispatch.js";
import { OPENCLAW_UPDATED_AT_MEANING } from "./openclaw-importer.js";
import {
  searchMdCore,
  dictcliExpand,
  groupMdResultsByDocument,
  mdResultToJson,
  MD_DEFAULT_LIMIT,
} from "./md-search.js";
// Recall tracking (memory consolidation stage 2) is shared with index.ts so the
// `ANDENKEN_DISABLE_RECALL_TRACKING` guard cannot drift between the two search
// entry points. See recall-log.ts for why that guard exists.
import { recordRecall } from "./recall-log.js";
import { freshPaidRefusal, indexAuthorityRefusal, readSessionsPolicy, refuseIfPinned, SessionsPolicyRefused } from "./session-policy.js";
import { SessionsLockRefused, withSessionsLock } from "./sessions-lock.js";
import { assertCorpusCustody, CorpusCustodyRefused } from "./corpus-custody.js";
import { invalidateDurableManifest } from "./durable-index.js";
import { FtsDiagnosticsCollector, ftsRequestReport } from "./fts-diagnostics.js";
import { assertLocalReadStamp, dbOnly, hostedQueryFromEnv, LOCAL_QUERY_PROFILE, type QueryEncoder } from "./hosted-query.js";

// --- Config ---

/**
 * Track-aware provider getters.
 *
 * searchSessions and searchMd each pick the provider that matches the corpus
 * they're querying. Sessions and md share a generation today, but they remain
 * separate stores/providers so costs and lifecycle do not bleed across tracks.
 *
 * Sessions and md are namespaced (ANDENKEN_SESSION_* / ANDENKEN_MD_*) with no
 * legacy fallback. Org provider/search remains only for upstream R&D paths.
 */
function getSessionsProvider(): EmbeddingProvider {
  // PR-B: legacy fallback removed. Sessions track requires explicit
  // ANDENKEN_SESSION_PROVIDER namespace. Operators on the old ANDENKEN_VLLM_*
  // slot must migrate (see ROADMAP.md / NEXT.md for cutover guidance).
  const p = createSessionProviderFromEnv();
  if (!p) {
    console.error(
      JSON.stringify({
        error:
          "No sessions embedding provider available. Set ANDENKEN_SESSION_PROFILE=ollama-bge-m3-1024 " +
          "(placement: ANDENKEN_SESSION_ENDPOINT, a loopback URL). There is no model-string or fallback path.",
      }),
    );
    process.exit(1);
  }
  return p;
}

function getMdProvider(): EmbeddingProvider {
  const p = createMdProviderFromEnv();
  if (!p) {
    console.error(
      JSON.stringify({
        error: "No md embedding provider available — set ANDENKEN_MD_PROFILE=ollama-bge-m3-1024 " +
               "(placement: ANDENKEN_MD_ENDPOINT, a loopback URL). There is no model-string or fallback path.",
      }),
    );
    process.exit(1);
  }
  return p;
}

/**
 * Sessions-track alias used by the in-CLI `reindex` command, which only
 * touches sessions.lance. Kept as a thin alias so the call site stays terse;
 * the underlying provider is identical to getSessionsProvider().
 */
function getProvider(): EmbeddingProvider {
  return getSessionsProvider();
}

// --- dictcli expand ---
// Implementation moved to md-search.ts so every search surface (sessions /
// knowledge / md) and the golden eval share one expansion behaviour.

// --- Paths ---

const sessionDbPath = getSessionsDbPath();
const mdDbPath = getMdDbPath();

// --- Commands ---

/**
 * Open an axis for reading, or answer that this host does not have it.
 *
 * Every search command goes through here so that "absent" is one sentence in one
 * place: the same JSON the agent-config `semantic-memory` wrapper prints and the
 * same exit 4 (sorge#1 C-a/C-b). Exit 4 and not 0, because an absent axis that
 * exits 0 with `count: 0` is read as "asked and found nothing"; and not 1,
 * because nothing failed — this host was never meant to hold this axis.
 *
 * The store is constructed read-only, so even the connect() cannot create.
 */
async function openAxisForRead(
  dbPath: string,
  dim: number,
  provider?: QueryEncoder,
  offline = false,
): Promise<VectorStore> {
  // With a provider, the store is opened for THAT generation: the stamp (or the
  // legacy-unstamped rule) must agree before any query is embedded — equal
  // dimension alone does not make two models' vectors comparable.
  const store = new VectorStore(dbPath, dim, {
    readOnly: true,
    ...(offline ? { profile: LOCAL_QUERY_PROFILE } : provider ? { profile: profileOfProvider(provider) } : {}),
  });
  try {
    await store.init();
  } catch (err) {
    if (isAxisAbsentError(err)) {
      console.log(JSON.stringify(err.absence));
      process.exit(EXIT_AXIS_ABSENT);
    }
    throw err;
  }
  if (provider || offline) {
    if (offline) assertLocalReadStamp(dbPath);
    const gen = await store.checkProfile();
    if (!gen.ok) {
      console.error(JSON.stringify({ error: `search refused: ${gen.code}`, db: dbPath, code: gen.code }));
      await store.close();
      process.exit(1);
    }
  }
  return store;
}

interface SessionSearchOpts {
  source?: string;
  withExcerpt?: boolean;
  excerptLimit?: number;
  // Phase 1 — stored-signal filters
  dateFrom?: string;
  dateTo?: string;
  project?: string | string[];
  role?: Array<"user" | "assistant" | "compaction">;
  sessionFile?: string;
  sessionFileContains?: string;
  mode?: "semantic" | "hybrid" | "recent";
}

async function searchSessions(
  query: string,
  limit: number,
  opts: SessionSearchOpts = {},
): Promise<void> {
  const source = normalizeSourceFilter(opts.source);
  const recent = opts.mode === "recent";
  const hosted = recent ? null : hostedQueryFromEnv("SESSION");
  const provider = recent ? undefined : hosted ?? getSessionsProvider();
  const dim = provider?.dimensions ?? LOCAL_QUERY_PROFILE.dimensions;
  if (dbOnly() && opts.withExcerpt) throw new Error("db-only-excerpt-unavailable");

  // Phase 1 — assemble filter object from CLI opts. When every filter is
  // absent and mode is undefined, behavior is identical to pre-Phase-1
  // (only the source filter applies, exactly as before).
  const mode = opts.mode ?? "hybrid";
  const filters: SearchFilters = {};
  if (source) filters.source = source;
  if (opts.dateFrom) filters.dateFrom = opts.dateFrom;
  if (opts.dateTo) filters.dateTo = opts.dateTo;
  if (opts.project !== undefined) filters.project = opts.project;
  if (opts.role && opts.role.length > 0) filters.role = opts.role;
  if (opts.sessionFile) filters.sessionFile = opts.sessionFile;
  if (opts.sessionFileContains) filters.sessionFileContains = opts.sessionFileContains;
  const hasUserFilters =
    !!(opts.dateFrom || opts.dateTo || opts.project || (opts.role && opts.role.length > 0) || opts.sessionFile || opts.sessionFileContains);

  const store = await openAxisForRead(sessionDbPath, dim, provider, recent);

  // PR-D: dim safety MUST run before any embedQuery() call.
  //
  // Scenario this prevents: a provider whose dimension differs from the
  // store's would embed FIRST and then LanceDB would silently fall back to
  // FTS-only (store.ts). Fail-loud is the right answer.
  //
  // Mirrors searchKnowledge / knowledge_search dim guards. Empty/fresh DB
  // passes through (checkCompatibleDim returns ok with actual=null).
  const sessionDimCheck = await store.checkCompatibleDim();
  if (!sessionDimCheck.ok) {
    console.error(
      JSON.stringify({
        error: `session search refused: ${sessionDimCheck.reason ?? "sessions dim incompatible"}. Run scripts/rebuild-sessions-full.sh first or fix ANDENKEN_SESSION_*.`,
        configured: sessionDimCheck.configured,
        actual: sessionDimCheck.actual,
      }),
    );
    await store.close();
    process.exit(1);
  }

  let expanded: string[] = [];
  let enrichedQuery = query;
  let bm25Query = expandQueryForBM25(query);
  let results: SearchResult[];
  // Request-local: mode=recent never runs FTS and reports not-run.
  const ftsDiag = new FtsDiagnosticsCollector();

  if (mode === "recent") {
    // Stored-signal mode: no embedding call, no BM25, no dictcli expansion.
    // The caller has already supplied ISO/project/role/sessionFile filters;
    // timestamp DESC is the primary retrieval axis.
    results = sortByTimestampDesc(await store.filterSearch(filters));
  } else {
    expanded = hosted ? [] : dictcliExpand(query);
    enrichedQuery =
      expanded.length > 0 ? `${query} ${expanded.join(" ")}` : query;

    const candidates = Math.min(limit * 4, 200); // openclaw candidateMultiplier pattern
    const queryVector = await provider!.embedQuery(enrichedQuery);
    bm25Query = expandQueryForBM25(enrichedQuery); // include dictcli expand terms in FTS
    const vectorResults = await store.search(queryVector, candidates, 0.1, filters);
    const ftsResults = await store.fullTextSearch(bm25Query, candidates, filters, ftsDiag.observe);

    // Track 1 — CJK substring fallback (mirrors index.ts session_search path).
    // Short Hangul tokens like "맘", "갑", "쟈" return 0 hits via LanceDB FTS;
    // augment via `contains()` so the hybrid merger can still surface them.
    //
    // Round-robin interleave (FTS, sub, FTS, sub, ...) so substring hits keep
    // a real RRF rank rather than being appended past `candidates`.
    const shortTokens = getShortCJKTokens(query);
    if (shortTokens.length > 0) {
      const ftsIds = new Set(ftsResults.map((r) => r.id));
      const subLists = await Promise.all(
        shortTokens.map((t) => store.substringSearch(t, candidates, filters)),
      );
      const subFlat: typeof ftsResults = [];
      const subSeen = new Set<string>();
      for (const list of subLists) {
        for (const r of list) {
          if (ftsIds.has(r.id) || subSeen.has(r.id)) continue;
          subFlat.push(r);
          subSeen.add(r.id);
        }
      }
      if (subFlat.length > 0) {
        const ftsCopy = ftsResults.slice();
        ftsResults.length = 0;
        let i = 0;
        let j = 0;
        while (i < ftsCopy.length || j < subFlat.length) {
          if (i < ftsCopy.length) ftsResults.push(ftsCopy[i++]);
          if (j < subFlat.length) ftsResults.push(subFlat[j++]);
        }
      }
    }

    results = await retrieve(query, vectorResults, ftsResults, {
      vectorWeight: 0.7,
      bm25Weight: 0.3,
      // Recency decay OFF for the session axis (GLG ruling 2026-09-02).
      //
      // It used to be a 14-day half-life, which multiplies a hit's score by
      // exp(-ln2 * ageDays / 14) before the minScore floor. That is 0.051 at 60
      // days, 0.012 at 90, 0.000135 at 180 — so an ordinary RRF hit fell under
      // the 0.001 floor at roughly 49 days and even a both-arms rank-0 hit at
      // about 85. The corpus is a memory axis meant to reach back years; a decay
      // that erases anything older than a season is a hard delete wearing the
      // costume of a ranking signal, and it silently undid the whole point of
      // indexing every device's history.
      //
      // Recency intent is not lost: it has its own lane in `mode=recent`, which
      // asks for newest-first explicitly. Relevance should answer the question
      // asked, not the question asked lately.
      recencyHalfLifeDays: 0,
      minScore: 0.001,
      mergeStrategy: "rrf" as MergeStrategy,
      mmr: { enabled: false, lambda: 0.7 },
    });
  }

  // Source filter is pushed down to LanceDB before retrieval so the candidate
  // pool is source-specific. Keep this defensive filter for older DB rows.
  if (source) {
    results = results.filter((r) => r.source === source);
  }

  // mode=recent: filterSearch already returned stored-signal rows;
  // keep timestamp DESC as the primary order. Scores are usually 0 in
  // this mode because no embedding/BM25 call is made.
  if (mode === "recent") {
    results = sortByTimestampDesc(results);
  }

  // PR-D cross-track fallback (mirrors index.ts session_search).
  //
  // When sessions results are thin, supplement with hits from the public
  // garden md corpus. Two safety boundaries: re-embed the query through
  // mdProvider (NOT through `provider`, the sessions provider — coupling
  // tracks is wrong even though both share a generation today), and confirm dim
  // compatibility before issuing the search. If either boundary fails,
  // sessions results are still returned with a diagnostic — session search
  // never fails because of md-side issues.
  //
  // The org corpus is production-disabled (dim mismatch) and must NEVER be
  // the fallback target. This path used to reach org.lance and got silently
  // skipped on every query ("org dim incompatible"). Knowledge fallback = md,
  // identical to index.ts session_search.
  //
  // Phase 1: disable cross-track fallback whenever the caller passed any
  // stored-signal filter or chose mode=recent. Falling back to md under
  // those modes would silently break the sessions-only intent.
  let fallback = false;
  let fallbackDiagnostic: string | undefined;
  // The md fallback is another axis; its FTS outcome is reported apart from
  // the sessions leg and only when that search actually ran.
  let fallbackFtsDiag: FtsDiagnosticsCollector | undefined;
  const topScore = results[0]?.score ?? 0;
  const wantsFallback =
    !dbOnly() && !process.env.ANDENKEN_MD_QUERY_PROFILE &&
    !source &&
    !hasUserFilters &&
    mode !== "recent" &&
    fs.existsSync(mdDbPath) &&
    (results.length < 3 || topScore < 0.005);
  if (wantsFallback) {
    let mdProvider: EmbeddingProvider | null = null;
    try {
      mdProvider = getMdProvider();
    } catch (err) {
      fallbackDiagnostic = `knowledge fallback skipped: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`;
    }
    if (!mdProvider) {
      fallbackDiagnostic = fallbackDiagnostic ?? "knowledge fallback skipped: no md provider";
    } else {
      const mdDim = mdProvider.dimensions;
      const mdStore = new VectorStore(mdDbPath, mdDim, { readOnly: true, profile: profileOfProvider(mdProvider) });
      await mdStore.init();
      const dimCheck = await mdStore.checkCompatibleDim();
      const genCheck = dimCheck.ok ? await mdStore.checkProfile() : null;
      if (!dimCheck.ok || (genCheck && !genCheck.ok)) {
        fallbackDiagnostic = `knowledge fallback skipped: ${!dimCheck.ok ? (dimCheck.reason ?? "md dim incompatible") : genCheck && !genCheck.ok ? genCheck.code : ""}`;
        await mdStore.close();
      } else {
        const mdCandidates = Math.min(limit * 4, 200);
        const mdQueryVector = await mdProvider.embedQuery(enrichedQuery);
        const mdVec = await mdStore.search(mdQueryVector, mdCandidates, 0.05);
        fallbackFtsDiag = new FtsDiagnosticsCollector();
        const mdFts = await mdStore.fullTextSearch(bm25Query, mdCandidates, undefined, fallbackFtsDiag.observe);
        const mdResults = await retrieve(query, mdVec, mdFts, {
          vectorWeight: 0.7,
          bm25Weight: 0.3,
          recencyHalfLifeDays: 0,
          minScore: 0.05,
          mmr: { enabled: true, lambda: 0.7 },
          mergeStrategy: "weighted" as MergeStrategy,
        });
        if (mdResults.length > 0) {
          results = [
            ...results.slice(0, limit - 3),
            ...mdResults.slice(0, 3),
          ];
          fallback = true;
        }
        await mdStore.close();
      }
    }
  }

  const finalResults = results.slice(0, limit);
  if (!dbOnly()) recordRecall(query, "search-sessions", finalResults, { limit });

  // C2.1c — opt-in excerpt attachment for top hits.
  let excerpts: Map<string, HitExcerpt | HitUnsupported> | undefined;
  if (opts.withExcerpt) {
    const n = Math.max(0, Math.min(opts.excerptLimit ?? 3, finalResults.length));
    excerpts = new Map();
    for (const r of finalResults.slice(0, n)) {
      // Shared with the pi tool: JSONL lines or pi-durable entries, unit labelled.
      const ex = await readHitExcerpt(r);
      if (ex) excerpts.set(r.id, ex);
    }
  }

  console.log(
    JSON.stringify({
      query,
      expanded: expanded.length > 0 ? expanded : undefined,
      fallback,
      diagnostic: fallbackDiagnostic,
      ...ftsRequestReport(ftsDiag.result(), fallbackFtsDiag?.result()),
      count: finalResults.length,
      results: finalResults.map((r) => formatResult(r, excerpts?.get(r.id))),
    }),
  );

  await store.close();
}

async function searchMd(query: string, limit: number, full: boolean = false): Promise<void> {
  // The md-specific "not indexed" exit 1 that used to sit here is gone: absence
  // is one contract for every axis now (openAxisForRead → state:"absent", exit 4),
  // and md was the only axis that had ever been given a gate at all.
  const hosted = hostedQueryFromEnv("MD");
  const provider = hosted ?? getMdProvider();
  const dim = provider.dimensions;

  const store = await openAxisForRead(mdDbPath, dim, provider);

  const dimCheck = await store.checkCompatibleDim();
  if (!dimCheck.ok) {
    console.error(
      JSON.stringify({
        error: `md search refused: ${dimCheck.reason ?? "md dim incompatible"}`,
        configured: dimCheck.configured,
        actual: dimCheck.actual,
      }),
    );
    process.exit(1);
  }

  // Pipeline lives in md-search.ts so golden-queries.ts evaluates the exact
  // path this command runs. See that module's header for why.
  const { results: finalResults, expanded, fts } = await searchMdCore(
    store,
    provider,
    query,
    limit,
    { expand: !hosted },
  );

  if (!dbOnly()) recordRecall(query, "search-md", finalResults, { limit });
  const groups = groupMdResultsByDocument(finalResults);
  console.log(
    JSON.stringify({
      query,
      expanded: expanded.length > 0 ? expanded : undefined,
      ...ftsRequestReport(fts),
      count: finalResults.length,
      documents: groups.length,
      results: finalResults.map((r) => mdResultToJson(r, { full })),
    }),
  );

  await store.close();
}

async function status(): Promise<void> {
  // status READS. Before the read-only flag it created sessions.lance on any
  // host that ran it — the report brought the thing it reported into being.
  const sessionStore = new VectorStore(sessionDbPath, undefined, { readOnly: true });
  let sessionCount = 0;
  let sessionFiles = 0;
  try {
    await sessionStore.init();
    sessionCount = await sessionStore.getCount();
    sessionFiles = (await sessionStore.getIndexedFiles()).size;
    await sessionStore.close();
  } catch {
    // not initialized
  }

  // gpt-5.5 review (non-blocker #2): md was missing from the CLI JSON
  // surface. The text-mode `./run.sh status` covers it via indexer.ts, but
  // tools that read the JSON (skills, MCP wrappers) need it here too.
  let mdCount = 0;
  let mdFiles = 0;
  const mdExists = fs.existsSync(mdDbPath);
  if (mdExists) {
    const mdStore = new VectorStore(mdDbPath, undefined, { readOnly: true });
    try {
      await mdStore.init();
      mdCount = await mdStore.getCount();
      mdFiles = (await mdStore.getIndexedFiles()).size;
      await mdStore.close();
    } catch {
      // not initialized
    }
  }

  const totalSessionFiles = findSessionFiles().length;

  console.log(
    JSON.stringify({
      sessions: {
        chunks: sessionCount,
        indexed_files: sessionFiles,
        total_files: totalSessionFiles,
      },
      md: {
        chunks: mdCount,
        indexed_files: mdFiles,
        indexed: mdExists,
      },
      knowledge: {
        chunks: mdCount,
        indexed_files: mdFiles,
        indexed: mdExists,
        source: "md",
      },
    }),
  );
}

async function reindex(force: boolean): Promise<void> {
  if (dbOnly()) throw new Error("db-only-write-refused");
  // Legacy-only writer: a pinned (control-v1) data dir is refused before any
  // provider, lock or store work — the manifest-driven `./run.sh sync:sessions`
  // is its writer. A malformed pin refuses here too.
  refuseIfPinned(readSessionsPolicy(), "cli.ts reindex");
  const notAuthority = indexAuthorityRefusal("cli.ts reindex");
  if (notAuthority) throw new Error(notAuthority);
  const provider = getProvider();
  const legacyWriter = writerRefusal(provider);
  if (legacyWriter) throw new Error(`cli.ts reindex refused — ${legacyWriter}`);
  const paid = (provider as { isPaidRemote?: boolean }).isPaidRemote === true;
  if (force && paid && process.env.ANDENKEN_ALLOW_PAID_FULL_REBUILD !== "1") {
    throw new Error(
      "cli.ts reindex --force against a paid endpoint is gated: use scripts/rebuild-sessions-full.sh, " +
        "or set ANDENKEN_ALLOW_PAID_FULL_REBUILD=1 after reviewing ./run.sh estimate:sessions (no API call was made)",
    );
  }
  if (!force && paid && !fs.existsSync(sessionDbPath)) {
    const refusal = freshPaidRefusal({ paid, indexedFiles: 0, toIndex: findSessionFiles().length });
    if (refusal) throw new Error(refusal);
  }
  // The same single-writer lock every other sessions.lance writer takes (exit 75).
  assertCorpusCustody("cli.ts reindex");
  await withSessionsLock("cli.ts reindex", () => reindexLocked(provider, paid, force));
}

async function reindexLocked(provider: EmbeddingProvider, paid: boolean, force: boolean): Promise<void> {
  const dim = provider.dimensions;

  const store = new VectorStore(sessionDbPath, dim, { profile: profileOfProvider(provider) });
  await store.init();

  if (force) {
    // The reset takes the pi-durable rows too, so their checkpoint goes first
    // (same order as indexer.ts sessions --force).
    invalidateDurableManifest(path.join(getDataDir(), "durable-manifest.json"));
    await store.reset();
  }
  await store.ensureTable();
  // Same write guard as indexer.ts: dimension, then generation stamp.
  await store.assertCompatibleDim();

  const files = findSessionFiles();
  const indexed = force ? new Set<string>() : await store.getIndexedFiles();
  const toIndex = files.filter((f) => !indexed.has(f));
  if (!force) {
    const refusal = freshPaidRefusal({ paid, indexedFiles: files.filter((f) => indexed.has(f)).length, toIndex: toIndex.length });
    if (refusal) {
      await store.close();
      throw new Error(refusal);
    }
  }

  if (toIndex.length === 0) {
    console.log(JSON.stringify({ message: "All sessions already indexed", total: await store.getCount() }));
    await store.close();
    return;
  }

  process.stderr.write(`Indexing ${toIndex.length} sessions...\n`);
  let totalChunks = 0;

  for (let i = 0; i < toIndex.length; i++) {
    const chunks = await withEmbedSplit(embedSplitFor(profileOfProvider(provider)), () => extractSessionChunks(toIndex[i]));
    if (chunks.length === 0) continue;

    const vectors = await provider.embedDocumentBatch(
      chunks.map((c) => c.text),
    );
    await store.addChunks(
      chunks.map((c, j) => ({ ...c, vector: vectors[j] })),
    );
    totalChunks += chunks.length;

    if ((i + 1) % 10 === 0) {
      process.stderr.write(`${i + 1}/${toIndex.length} sessions, ${totalChunks} chunks...\n`);
    }
  }

  try {
    await store.createFtsIndex();
  } catch {
    // index might exist
  }

  const total = await store.getCount();
  console.log(
    JSON.stringify({
      indexed_sessions: toIndex.length,
      new_chunks: totalChunks,
      total_chunks: total,
    }),
  );

  await store.close();
}

// --- Helpers ---

function formatResult(r: SearchResult, excerpt?: HitExcerpt | HitUnsupported) {
  const base: Record<string, unknown> = {
    project: r.project,
    role: r.role,
    source: r.source || undefined,
    score: Number(r.score.toFixed(4)),
    file: r.sessionFile,
    line: r.lineNumber,
    timestamp: r.timestamp,
    text: r.text.slice(0, 800) + (r.text.length > 800 ? "..." : ""),
  };
  if (isHitExcerpt(excerpt)) {
    base.excerpt = {
      unit: excerpt.unit,
      startLine: excerpt.startLine,
      endLine: excerpt.endLine,
      truncated: excerpt.truncated,
      text: excerpt.text,
      ...(excerpt.unit === "durable-entry"
        ? { session: excerpt.session, lineage: excerpt.lineage, entry: excerpt.entry, answeredInputs: excerpt.answeredInputs, read: excerpt.read }
        : {}),
    };
  } else if (excerpt) {
    base.excerpt = excerpt;
  }
  return base;
}

// --- Arg parsing ---

function parseArgs() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const positional: string[] = [];
  const flags: Record<string, string> = {};

  for (let i = 1; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const key = args[i].slice(2);
      flags[key] = args[i + 1] ?? "true";
      if (args[i + 1] && !args[i + 1].startsWith("--")) i++;
    } else {
      positional.push(args[i]);
    }
  }

  return { cmd, positional, flags };
}

// --- Main ---

/**
 * search-openclaw — the harvest axis.
 *
 * Its own call, never a fallback. GLG's ruling on 2026-09-03 was to keep the
 * three axes apart so an answer can say which one it came from — a provenance
 * rule, not a partition of subject matter. Family, health and engineering sit in
 * the same chunks here and that is deliberate ("가족은 하나야. 그러려고 합친 거야"),
 * so nothing in this path filters by topic. What every hit does state is its agent
 * and whether it came from what the bot SAID (`sessions`) or KEPT (`memory`):
 * those are different kinds of evidence and must not be quoted as if they were.
 *
 * The harvest's vectors are OpenRouter `baai/bge-m3` (store generation
 * `openrouter-bge-m3-1024`). Andenken never embeds with OpenRouter, so a local
 * Ollama query vector may search it ONLY when the store carries a human query
 * attestation for that pair (`./run.sh attest:query`); otherwise this refuses.
 */
async function searchOpenclaw(query: string, limit: number, full: boolean): Promise<void> {
  // The OpenClaw query provider is its own namespace (ANDENKEN_OPENCLAW_QUERY_*).
  // Only when that is unset does it fall back to the sessions provider — and the
  // generation check in openAxisForRead then refuses unless the store is that
  // provider's own generation or carries a query attestation for it. Nothing
  // can silently re-point OpenClaw queries.
  const provider = createOpenclawQueryProviderFromEnv() ?? getSessionsProvider();
  const store = await openAxisForRead(getOpenclawDbPath(), provider.dimensions, provider);

  const dimCheck = await store.checkCompatibleDim();
  if (!dimCheck.ok) {
    console.error(
      JSON.stringify({
        error: `openclaw search refused: ${dimCheck.reason ?? "dim incompatible"}`,
        configured: dimCheck.configured,
        actual: dimCheck.actual,
      }),
    );
    process.exit(1);
  }

  // No dictcli expansion here. The axis is the bots' own words, and the
  // expansion contract is under review (#12); harvesting should not inherit an
  // open question from another lane.
  const candidates = Math.min(limit * 4, 200);
  const queryVector = await provider.embedQuery(query);
  const vectorResults = await store.search(queryVector, candidates, 0.05);
  const ftsDiag = new FtsDiagnosticsCollector();
  const ftsResults = await store.fullTextSearch(expandQueryForBM25(query), candidates, undefined, ftsDiag.observe);

  // `minScore` is read on the SCALE OF THE MERGE, and rrf and weighted do not
  // share one. An rrf score is `weight/(60+rank+1)` plus a top-rank bonus, so its
  // ceiling is about 0.066 and a hit ranked #2 scores ~0.031. The md track's
  // 0.05 floor is a WEIGHTED-scale number (`md-search.ts`), and pairing it with
  // rrf here silently cut the axis down to whatever ranked #1: measured
  // 2026-09-04, `search-openclaw "가족 건강" --limit 10` returned exactly 1 row.
  // The session axis is the one this merge was copied from, and it pairs rrf
  // with 0.001 (`cli.ts` session path, `index.ts`) — match it.
  const results = await retrieve(query, vectorResults, ftsResults, {
    vectorWeight: 0.7,
    bm25Weight: 0.3,
    recencyHalfLifeDays: 0,
    minScore: 0.001,
    mmr: { enabled: true, lambda: 0.7 },
    mergeStrategy: "rrf" as MergeStrategy,
  });

  const out = results.slice(0, limit).map((r) => ({
    agent: r.project,
    source: r.source,
    path: r.sessionFile,
    updated_at: r.timestamp,
    score: Number(r.score.toFixed(4)),
    text: full ? r.text : r.text.slice(0, 400),
  }));

  // `updated_at` is the OpenClaw index-row time, not the note/event date; the
  // additive `updated_at_meaning` says so without renaming the per-hit key.
  console.log(JSON.stringify({ axis: "openclaw", query, ...ftsRequestReport(ftsDiag.result()), count: out.length, updated_at_meaning: OPENCLAW_UPDATED_AT_MEANING, results: out }, null, 2));
  await store.close();
}


async function main() {
  const { cmd, positional, flags } = parseArgs();
  const limit = parseInt(flags.limit ?? "10", 10);
  // Conceptual md discovery is judged on the top few documents, so its default
  // is deliberately lower than the sessions default. An explicit --limit always
  // wins; the candidate pool has a floor, so this changes reading cost only.
  const mdLimit = flags.limit ? limit : MD_DEFAULT_LIMIT;
  const mdFull = "full" in flags && flags.full !== "false";

  switch (cmd) {
    case "search-sessions":
    case "search": {
      const query = positional.join(" ");
      if (!query) {
        console.error(
          JSON.stringify({
            error:
              "Usage: search-sessions <query> [--limit N] [--source pi|claude|pi-durable|all] [--with-excerpt] [--excerpt-limit N] " +
              "[--date-from ISO] [--date-to ISO] [--project name[,name]] [--role user|assistant|compaction[,...]] " +
              "[--session-file path] [--session-file-contains substr] [--mode semantic|hybrid|recent]",
          }),
        );
        process.exit(1);
      }
      // parseArgs is presence-based for boolean flags: any of `--with-excerpt`,
      // `--with-excerpt true`, or `--with-excerpt --next-flag` should enable it.
      const withExcerpt = "with-excerpt" in flags && flags["with-excerpt"] !== "false";
      const excerptLimit =
        "excerpt-limit" in flags && flags["excerpt-limit"] && !flags["excerpt-limit"].startsWith("--")
          ? parseInt(flags["excerpt-limit"], 10)
          : undefined;

      // Phase 1 stored-signal filters. ISO strings only — andenken does
      // not parse "어제/지난주" itself. Comma-separated lists for project
      // and role; everything else exact.
      const splitCsv = (s: string | undefined): string[] | undefined =>
        s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined;
      const projectList = splitCsv(flags.project);
      const roleListRaw = splitCsv(flags.role);
      const invalidRoles = roleListRaw?.filter(
        (r) => r !== "user" && r !== "assistant" && r !== "compaction",
      ) ?? [];
      if (invalidRoles.length > 0) {
        console.error(
          JSON.stringify({
            error: `invalid --role value(s): ${invalidRoles.join(",")}. Valid: user | assistant | compaction`,
          }),
        );
        process.exit(1);
      }
      const roleList: Array<"user" | "assistant" | "compaction"> | undefined =
        roleListRaw as Array<"user" | "assistant" | "compaction"> | undefined;
      const modeArg = flags.mode;
      const mode: "semantic" | "hybrid" | "recent" | undefined =
        modeArg === "semantic" || modeArg === "hybrid" || modeArg === "recent"
          ? modeArg
          : undefined;
      if (modeArg && !mode) {
        console.error(
          JSON.stringify({
            error: `invalid --mode: ${modeArg}. Valid: semantic | hybrid | recent`,
          }),
        );
        process.exit(1);
      }

      await searchSessions(query, limit, {
        source: flags.source,
        withExcerpt,
        excerptLimit,
        dateFrom: flags["date-from"],
        dateTo: flags["date-to"],
        project: projectList && projectList.length === 1 ? projectList[0] : projectList,
        role: roleList,
        sessionFile: flags["session-file"],
        sessionFileContains: flags["session-file-contains"],
        mode,
      });
      break;
    }
    case "search-md":
    case "md": {
      const query = positional.join(" ");
      if (!query) {
        console.error(JSON.stringify({ error: "Usage: search-md <query> [--limit N] [--full]" }));
        process.exit(1);
      }
      await searchMd(query, mdLimit, mdFull);
      break;
    }

    case "search-knowledge":
    case "knowledge": {
      const query = positional.join(" ");
      if (!query) {
        console.error(JSON.stringify({ error: "Usage: search-knowledge <query> [--limit N] [--full]" }));
        process.exit(1);
      }
      // Compatibility alias: production knowledge axis is md.lance. The old
      // org-backed searchKnowledge() remains in this file for R&D/manual use
      // only; agent-facing `knowledge` now follows search-md.
      await searchMd(query, mdLimit, mdFull);
      break;
    }
    case "search-openclaw":
    case "openclaw": {
      const query = positional.join(" ");
      if (!query) {
        console.error(JSON.stringify({ error: "Usage: search-openclaw <query> [--limit N] [--full]" }));
        process.exit(1);
      }
      await searchOpenclaw(query, mdLimit, mdFull);
      break;
    }
    case "status":
      await status();
      break;
    case "reindex":
      await reindex(flags.force === "true" || flags.force === undefined && "force" in flags);
      break;
    default:
      console.error(
        JSON.stringify({
          error: "Unknown command",
          usage: "cli.ts <search-sessions|search-md|search-knowledge|search-openclaw|status|reindex> [args]",
        }),
      );
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ error: String(err) }));
  // A writer refusal keeps its own exit code (75 = sessions writer busy/stale).
  process.exit(err instanceof SessionsLockRefused || err instanceof CorpusCustodyRefused ? err.exitCode : err instanceof SessionsPolicyRefused ? 2 : 1);
});
