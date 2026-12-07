/**
 * Unified Indexer — Sessions + MD (dimension and generation follow the provider profile)
 *
 * Parallel embedding + batched DB writes to minimize LanceDB fragments.
 *
 * Usage:
 *   npx tsx indexer.ts sessions [--force]
 *   npx tsx indexer.ts org [--force]
 *   npx tsx indexer.ts compact [sessions|org]
 *   npx tsx indexer.ts status
 */

import { decideStoreAccess, writerRefusal, embedSplitFor, maxInputCodepoints, profileOfProvider, readStoreStamp, stampPath } from "./embedding-profile.js";
import { assertLocalReadStamp, LOCAL_QUERY_PROFILE } from "./hosted-query.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import {
  createSessionProviderFromEnv,
  createOpenclawQueryProviderFromEnv,
  createMdProviderFromEnv,
  runWithConcurrency,
  DEFAULT_CONCURRENCY,
  type EmbeddingProvider,
} from "./embedding-provider.js";
import { rateLimitSliceSize, withRateLimitRetry } from "./embed-retry.js";
import { finalizeIndexRun, formatApiSummary } from "./index-finalize.js";
import { VectorStore, getSessionsDbPath, getMdDbPath, getOpenclawDbPath, getDataDir, describeAxisAbsence, ftsReady } from "./store.js";
import { describeFtsHealth, OPENCLAW_FTS_HEALTHY_MARK } from "./openclaw-fts.js";
import { assertOpenclawWriteLock, OpenclawLockRefused } from "./openclaw-lock.js";
import { stagingState } from "./openclaw-importer.js";
import { findSessionFiles, withEmbedSplit } from "./session-indexer.js";
import { findMdFiles, chunkMdFile, mdChunkToStoreRow } from "./md-chunker.js";
import { WriteBuffer } from "./write-buffer.js";
import { durableCorpusRoot } from "./durable-source.js";
import { assertCorpusCustody, CorpusCustodyRefused } from "./corpus-custody.js";
import { forgetDurableFiles, invalidateDurableManifest, renderDurableIndexReport, runDurableIndex } from "./durable-index.js";
import { SessionsLockRefused, withSessionsLock } from "./sessions-lock.js";
import {
  extractForPolicy,
  freshPaidRefusal,
  indexAuthorityRefusal,
  ledgerId,
  loadS0Ledger,
  pinSessionsPolicy,
  readSessionsPolicy,
  replaceLedgerFile,
  saveS0Ledger,
  SessionsPolicyRefused,
  type SessionsPolicy,
} from "./session-policy.js";
import { partitionMessagesForEmbedding } from "./session-selection.js";
import type { DurableExtraction } from "./durable-source.js";
import { countDataFiles, formatOptimizeStats, formatShape, readLogicalShape } from "./table-shape.js";

// --- dictcli stem integration (Layer 3 → Layer 1 bridge) ---

function getDictcliDir(): string {
  return path.join(process.env.HOME ?? "", "repos", "gh", "dictcli");
}

/**
 * Batch stem Korean text via dictcli stem --batch (Kiwi morphological analysis).
 * Input: array of text strings. Output: array of stem arrays.
 * JVM starts once (~2.7s), then processes at ~160 lines/sec.
 * Falls back to empty arrays if dictcli unavailable.
 */
function batchStem(texts: string[]): string[][] {
  if (texts.length === 0) return [];
  const dictcliDir = getDictcliDir();
  const runSh = path.join(dictcliDir, "run.sh");
  if (!fs.existsSync(runSh)) {
    console.log("⚠ dictcli not found — skipping stem enrichment");
    return texts.map(() => []);
  }

  try {
    // Flatten multiline chunks to single lines — batch protocol is line-delimited
    const input = texts.map(t => t.replace(/\n/g, " ")).join("\n");
    const output = execSync(`./run.sh stem --batch`, {
      input,
      cwd: dictcliDir,
      timeout: 900_000, // 15 min for large batches (97K+ chunks @ ~160 lines/sec)
      maxBuffer: 50 * 1024 * 1024, // 50MB
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Parse JSON lines: each line is ["stem1", "stem2", ...]
    const lines = output.trim().split("\n");
    if (lines.length !== texts.length) {
      console.log(`⚠ stem line count mismatch: expected ${texts.length}, got ${lines.length}`);
    }
    return lines.map((line: string) => {
      try {
        const parsed = JSON.parse(line);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    });
  } catch (err) {
    console.log(`⚠ dictcli stem failed: ${err instanceof Error ? err.message.slice(0, 80) : String(err)}`);
    return texts.map(() => []);
  }
}

/**
 * Enrich chunk text with stems for BM25.
 * Appends stems as searchable tokens without altering the original text.
 * Vector embedding uses original text; FTS index gets stems too.
 */
function enrichTextWithStems(text: string, stems: string[]): string {
  if (stems.length === 0) return text;
  // Append stems as a searchable block at the end
  return `${text}\n[stems: ${stems.join(" ")}]`;
}
const CONCURRENCY = parseInt(process.env.INDEX_CONCURRENCY ?? "", 10) || DEFAULT_CONCURRENCY;
const DB_WRITE_BATCH = 2000; // flush to DB every N chunks → fewer fragments
const ORG_EMBED_MAX_CHARS = parseInt(process.env.ANDENKEN_ORG_EMBED_MAX_CHARS ?? "", 10) || 12000; // conservative guard for Korean + long hierarchy under 8K serving limit
const CANDIDATE_MULTIPLIER = 4; // openclaw pattern: fetch 4x candidates for better MMR

// --- Org Manifest (mtime-based stale detection) ---

interface OrgFileManifest {
  // skippedOversize: count of chunks filtered out by ORG_EMBED_MAX_CHARS hard guard during the last index of this file.
  // Omitted when 0. Surfaced by `doctor --org` so the operator can see which files are silently losing content.
  //
  // payloadHash: sha256 of the joined `embeddingInput` across all chunks for
  // this file. Present only for md-track entries (sessions/org do not record
  // it yet). Used by `getMdStaleFiles` to detect that an mtime touch left the
  // chunker payload unchanged — Hugo's publish pipeline rewrites every file
  // on each export, so mtime alone over-counts stale by ~30x on the garden
  // corpus (verified 2026-05-20: 2154 of 2220 mtime-touched files had zero
  // git diff). The field is optional so existing manifests migrate lazily.
  files: Record<string, { mtimeMs: number; size: number; chunks: number; skippedOversize?: number; payloadHash?: string }>;
  lastUpdated: string;
}

// --- Session Manifest (mirrors org pattern; same shape, different path) ---
//
// Why a session manifest?
// pi/Claude session files are append-only — a long-running session keeps
// growing in the same JSONL. Without mtime/size tracking, only-new-file
// indexing misses everything appended since first index. With this manifest
// the next sync-sessions run picks up active conversations.
type SessionFileManifest = OrgFileManifest;

function getSessionManifestPath(): string {
  return path.join(getDataDir(), "session-manifest.json");
}

function loadSessionManifest(): SessionFileManifest {
  const p = getSessionManifestPath();
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8"));
  } catch {
    return { files: {}, lastUpdated: "" };
  }
}

function saveSessionManifest(manifest: SessionFileManifest): void {
  manifest.lastUpdated = new Date().toISOString();
  fs.writeFileSync(getSessionManifestPath(), JSON.stringify(manifest, null, 2));
}

// --- MD Manifest (mirrors session/org pattern; same shape, different path) ---
//
// md tracks the exported public garden (~/repos/gh/notes/content). Files are
// regenerated by the Hugo export pipeline rather than appended in place, so
// mtime-based stale detection is the natural primitive: a re-exported file
// gets a new mtime even when content barely changed, and that's fine — the
// chunker is fast and the embedding cost per file is small.
type MdFileManifest = OrgFileManifest;

function getMdManifestPath(): string {
  return path.join(getDataDir(), "md-manifest.json");
}

function loadMdManifest(): MdFileManifest {
  const p = getMdManifestPath();
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8"));
  } catch {
    return { files: {}, lastUpdated: "" };
  }
}

function saveMdManifest(manifest: MdFileManifest): void {
  manifest.lastUpdated = new Date().toISOString();
  fs.writeFileSync(getMdManifestPath(), JSON.stringify(manifest, null, 2));
}

export function getStaleFiles(
  files: string[],
  indexed: Set<string>,
  manifest: OrgFileManifest,
): { newFiles: string[]; staleFiles: string[]; missingRowFiles: string[] } {
  const newFiles: string[] = [];
  const staleFiles: string[] = [];
  const missingRowFiles: string[] = [];
  const hasManifest = Object.keys(manifest.files).length > 0;

  // `indexed` must come from VectorStore.getIndexedFilesStrict(): "not in the
  // DB" below has to mean no rows, never a failed query.
  for (const f of files) {
    if (!indexed.has(f)) {
      const entry = manifest.files[f];
      if (!entry) {
        newFiles.push(f);
        continue;
      }
      try {
        const stat = fs.statSync(f);
        // Missing rows: the manifest says this file has rows, the DB has none.
        // A run that deleted the file's rows (wb.add / wb.markFile delete before
        // the new rows are flushed) and then stopped — crash, flush failure, or a
        // manifest entry persisted ahead of its rows — leaves exactly this state,
        // and mtime/size cannot reveal it when the file did not change. Covers
        // whole-file absence only; partial rows are not detected. `chunks` is the
        // count the writer sent (S0-held excluded), so 0 means "no rows expected".
        const claimed = entry.chunks;
        if (typeof claimed === "number" && Number.isInteger(claimed) && claimed > 0) {
          staleFiles.push(f);
          missingRowFiles.push(f);
        } else if (stat.mtimeMs > entry.mtimeMs || stat.size !== entry.size) {
          staleFiles.push(f);
        }
      } catch {
        // File may have been deleted
      }
      continue;
    }
    // No manifest yet — skip stale check, just initialize manifest on this run
    if (!hasManifest) continue;

    // Check mtime against manifest
    const entry = manifest.files[f];
    if (!entry) {
      // PR-md1 (gpt-5.5 review #10): ghost-zone protection.
      //
      // File is in the DB (indexed.has(f)) but missing from the manifest.
      // That happens when a previous run crashed between a WriteBuffer flush
      // and the next manifest checkpoint — the chunks landed in LanceDB, but
      // mtime/size were never recorded. The old behaviour (`continue`)
      // silently skipped these files forever; the next mtime check could
      // never trigger because there was no baseline to compare against.
      //
      // Re-index them. wb.add() is idempotent per file (it pre-deletes
      // existing rows), so the worst case is a small cost overrun on the
      // next sync, not duplicate chunks.
      staleFiles.push(f);
      continue;
    }
    try {
      const stat = fs.statSync(f);
      if (stat.mtimeMs > entry.mtimeMs) {
        staleFiles.push(f);
      }
    } catch {
      // File may have been deleted
    }
  }

  return { newFiles, staleFiles, missingRowFiles };
}

// --- MD-specific stale detection ---
//
// `getStaleFiles` (used by sessions/org) treats any mtime newer than the
// manifest entry as stale. That worked when the producer (the user's editor,
// or appending session writers) touched mtime exactly when content changed.
// The md track does not have that property: Hugo's `garden publish` rewrites
// every exported markdown file on each export pass, so 2154 of 2220 garden
// files in the 2026-05-20 measurement had a fresh mtime but zero git diff.
//
// `getMdStaleFiles` splits the mtime-newer set into:
//   - staleByMeta : mtime newer AND size also changed → re-embed is justified
//                   without further checking (size delta is a strong proxy
//                   for body change since Hugo re-encoding is deterministic)
//   - suspectFiles: mtime newer AND size identical → defer to a payload-hash
//                   probe; the caller runs the chunker once and compares the
//                   joined `embeddingInput` sha256 against `payloadHash` in
//                   the manifest entry
//   - ghostZoneFiles: DB-present but no manifest entry; preserved from
//                     `getStaleFiles`'s ghost-zone protection
//   - newFiles    : not in DB
export interface MdStaleClassification {
  newFiles: string[];
  staleByMeta: string[];
  suspectFiles: string[];
  ghostZoneFiles: string[];
}

export function getMdStaleFiles(
  files: string[],
  indexed: Set<string>,
  manifest: OrgFileManifest,
): MdStaleClassification {
  const newFiles: string[] = [];
  const staleByMeta: string[] = [];
  const suspectFiles: string[] = [];
  const ghostZoneFiles: string[] = [];
  const hasManifest = Object.keys(manifest.files).length > 0;

  for (const f of files) {
    if (!indexed.has(f)) {
      const entry = manifest.files[f];
      if (!entry) {
        newFiles.push(f);
        continue;
      }
      try {
        const stat = fs.statSync(f);
        const mtimeNewer = stat.mtimeMs > entry.mtimeMs;
        const sizeDelta = stat.size !== entry.size;
        if (mtimeNewer && sizeDelta) {
          staleByMeta.push(f);
        } else if (mtimeNewer && !sizeDelta) {
          // DB-missing + mtime touched + size same: still need to land in the
          // DB. Treat as suspect so payload-hash decides between embed-now and
          // record-baseline-only.
          suspectFiles.push(f);
        } else if (sizeDelta) {
          staleByMeta.push(f);
        }
      } catch {
        // File may have been deleted
      }
      continue;
    }
    if (!hasManifest) continue;

    const entry = manifest.files[f];
    if (!entry) {
      // Ghost-zone protection — same as getStaleFiles: chunks landed in DB
      // but the manifest never recorded the baseline. Re-index unconditionally.
      ghostZoneFiles.push(f);
      continue;
    }
    try {
      const stat = fs.statSync(f);
      if (stat.mtimeMs <= entry.mtimeMs) continue;
      if (stat.size !== entry.size) {
        staleByMeta.push(f);
      } else {
        suspectFiles.push(f);
      }
    } catch {
      // File may have been deleted
    }
  }

  return { newFiles, staleByMeta, suspectFiles, ghostZoneFiles };
}

/**
 * Stable file-level fingerprint of what the embedding API would receive for
 * this file. Joining with a newline keeps the hash sensitive to chunk
 * boundaries — two files with the same lines but different chunking still
 * fingerprint differently, which is the correct behaviour because the
 * boundaries shape the retrieval vectors.
 */
export function computeMdPayloadHash(chunks: { embeddingInput: string }[]): string {
  const h = createHash("sha256");
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) h.update("\n");
    h.update(chunks[i].embeddingInput);
  }
  return h.digest("hex");
}

// suspect resolution outcomes — surfaced by indexMd / estimateMd so the
// status / cost line can explain why N suspects collapsed back to "unchanged"
// vs how many actually need re-embed.
//
// 2026-05-20 review (b37663f follow-up): the previous "baseline_no_prior_hash"
// outcome trusted size-guard alone and silently recorded the new hash without
// embedding. That created a permanent false negative whenever a legacy
// manifest entry (no prior payloadHash) coincided with a body change at the
// same byte size — the change would never reach LanceDB and subsequent syncs
// would see "matching hash, no work". md is a freshness-critical surface, so
// the safer policy is: missing prior hash MUST re-embed. The cost of the
// first cycle is bounded; the cost of a silent miss is not.
export type SuspectOutcome =
  | "unchanged_hash_match"   // prior hash present and equal — skip embed
  | "stale_hash_mismatch"    // prior hash present but differs — re-embed
  | "stale_missing_hash";    // no prior hash — re-embed (conservative; legacy migration)

export function classifySuspect(
  prevHash: string | undefined,
  currentHash: string,
): SuspectOutcome {
  if (!prevHash) return "stale_missing_hash";
  return prevHash === currentHash ? "unchanged_hash_match" : "stale_hash_mismatch";
}

/**
 * Initialize manifest from current files without re-indexing.
 * Records mtime/size for all files so next run can detect changes.
 */
function initManifest(files: string[]): OrgFileManifest {
  const manifest: OrgFileManifest = { files: {}, lastUpdated: "" };
  for (const f of files) {
    try {
      const stat = fs.statSync(f);
      manifest.files[f] = { mtimeMs: stat.mtimeMs, size: stat.size, chunks: 0 };
    } catch { /* skip */ }
  }
  return manifest;
}

/**
 * PR-B: SESSIONS-track provider for the CLI indexer.
 * Reads ANDENKEN_SESSION_* exclusively. PR-A's transitional legacy fallback
 * was removed — operators must set ANDENKEN_SESSION_PROVIDER explicitly.
 */
function getSessionsProvider(): EmbeddingProvider {
  const p = createSessionProviderFromEnv();
  if (!p) {
    throw new Error(
      "No sessions embedding provider available. Set ANDENKEN_SESSION_PROFILE=ollama-bge-m3-1024 " +
      "(placement: ANDENKEN_SESSION_ENDPOINT, a loopback URL). There is no model-string or fallback path.",
    );
  }
  console.log(`📡 Sessions provider: ${p.name} (${p.dimensions}d)`);
  return p;
}

/**
 * MD-track provider for the CLI indexer (Issue #8).
 *
 * Reads ANDENKEN_MD_* exclusively. No legacy fallback — md is a new track
 * and must never pick up another track's env by accident. Generation:
 * ollama-bge-m3-1024 (ANDENKEN_MD_PROFILE), same as sessions.
 */
function getMdProvider(): EmbeddingProvider {
  const p = createMdProviderFromEnv();
  if (!p) {
    throw new Error(
      "No md embedding provider available. Set ANDENKEN_MD_PROFILE=ollama-bge-m3-1024 " +
      "(placement: ANDENKEN_MD_ENDPOINT, a loopback URL). There is no model-string or fallback path.",
    );
  }
  console.log(`📡 MD provider: ${p.name} (${p.dimensions}d)`);
  return p;
}

/**
 * Legacy `getProvider()` removed in PR-B. Each codepath now picks the
 * track-specific provider explicitly. If an old reference shows up at
 * runtime it points at this stub which throws, so we surface the call site
 * rather than silently degrade.
 */
function getProvider(): EmbeddingProvider {
  throw new Error("getProvider() removed in PR-B; use getSessionsProvider() or getMdProvider()");
}

// --- Progress ---

class Progress {
  private completed = 0;
  private errors = 0;
  private chunks = 0;
  private t0 = Date.now();

  constructor(
    private total: number,
    private label: string,
  ) {}

  tick(addedChunks: number) {
    this.completed++;
    this.chunks += addedChunks;
    if (this.completed % 5 === 0 || this.completed === this.total) {
      this.print();
    }
  }

  error() {
    this.completed++;
    this.errors++;
  }

  print() {
    const elapsed = ((Date.now() - this.t0) / 1000).toFixed(1);
    const rate = (this.completed / ((Date.now() - this.t0) / 1000)).toFixed(1);
    const eta = Math.round(
      (this.total - this.completed) / Math.max(0.1, parseFloat(rate)),
    );
    console.log(
      `${this.label}: ${this.completed}/${this.total} [${this.chunks} ch] ${elapsed}s (${rate}/s, ~${eta}s left) err:${this.errors}`,
    );
  }

  summary(ok = true): string {
    const elapsed = ((Date.now() - this.t0) / 1000).toFixed(1);
    return `${ok ? "✅" : "⚠"} ${this.label}: ${this.chunks} chunks | ${this.errors} errors | ${elapsed}s | concurrency=${CONCURRENCY}`;
  }
}

// --- Session Indexing ---

async function indexSessions(force: boolean) {
  // Policy pin first (session-policy.ts): a malformed pin refuses before any
  // provider, store or corpus work; a pinned dir refuses --force, because the
  // only full writer of a control-v1 index is the candidate builder.
  const policy = readSessionsPolicy();
  if (force && policy.pinned) {
    throw new SessionsPolicyRefused(
      "pinned-force-refused",
      "this data dir is pinned to control-v1; a --force rebuild here would write legacy selection. Build a candidate instead",
    );
  }
  const notAuthority = indexAuthorityRefusal("index:sessions");
  if (notAuthority) throw new Error(notAuthority);
  // Pinned: the S0 ledger is read (and validated) before the provider, the store
  // or any extraction — a ledger this writer cannot vouch for refuses the run
  // with zero requests instead of being re-saved later.
  const ledgerAtStart = policy.pinned ? loadS0Ledger() : null;
  const provider = getSessionsProvider();
  // Only a profiled generation writes: refused before the store, the corpus or any request.
  const legacyWriter = writerRefusal(provider);
  if (legacyWriter) throw new Error(`index:sessions refused — ${legacyWriter}`);
  return withEmbedSplit(embedSplitFor(profileOfProvider(provider)), async () => {
  const paid = (provider as { isPaidRemote?: boolean }).isPaidRemote === true;

  // PR-B paidRemote guard. Prevents accidental
  //   pnpm exec tsx indexer.ts sessions --force
  // against a paid endpoint (OpenRouter) without the explicit operator
  // confirmation that scripts/rebuild-sessions-full.sh provides.
  //
  // Runs BEFORE store init / corpus extraction / API call.
  if (force && (provider as { isPaidRemote?: boolean }).isPaidRemote) {
    if (process.env.ANDENKEN_ALLOW_PAID_FULL_REBUILD !== "1") {
      throw new Error(
        "Sessions full rebuild against paid remote endpoint is gated.\n" +
        "  Use scripts/rebuild-sessions-full.sh (which sets " +
        "ANDENKEN_ALLOW_PAID_FULL_REBUILD=1 after estimate + explicit confirmation),\n" +
        "  or set ANDENKEN_ALLOW_PAID_FULL_REBUILD=1 yourself if you have already " +
        "reviewed the cost estimate.",
      );
    }
  }

  // Fresh paid guard, DB-absent half: checked before the store is opened, so a
  // refused run does not leave an empty sessions.lance where a restore goes.
  if (!force && paid && !fs.existsSync(getSessionsDbPath())) {
    const refusal = freshPaidRefusal({ paid, indexedFiles: 0, toIndex: findSessionFiles().length });
    if (refusal) throw new Error(refusal);
  }

  const store = new VectorStore(undefined, provider.dimensions, { profile: profileOfProvider(provider) });
  await store.init();
  if (force) {
    // The reset takes the pi-durable rows too, so their checkpoint goes — FIRST.
    // A failure between the two then leaves rows without a checkpoint (the next
    // index:durable re-processes them), never a checkpoint claiming lost rows.
    invalidateDurableManifest(path.join(getDataDir(), "durable-manifest.json"));
    await store.reset();
  }
  await store.ensureTable();

  // PR-D safety: refuse to write when the existing table dim doesn't match
  // the configured provider dim. An empty/fresh table passes through. This
  // prevents a sessions-track misconfiguration (e.g. wrong endpoint pointing
  // at a 3584d model) from silently corrupting an existing 2560d index.
  await store.assertCompatibleDim();

  const files = findSessionFiles();
  // Strict: a failed indexed-files query stops the run here, before any API
  // call, instead of reading as "no rows" (which getStaleFiles would turn into
  // missing-rows reprocessing of every file the manifest knows).
  let indexed: Set<string>;
  try {
    indexed = force ? new Set<string>() : await store.getIndexedFilesStrict();
  } catch (e) {
    await store.close();
    throw e;
  }
  let manifest: SessionFileManifest = force
    ? { files: {}, lastUpdated: "" }
    : loadSessionManifest();
  const hasManifest = Object.keys(manifest.files).length > 0;

  // Stale detection: new files + mtime/size-changed appended files + files the
  // manifest says have rows that the DB does not hold (missing rows).
  const { newFiles, staleFiles, missingRowFiles } = force
    ? { newFiles: files.filter((f) => !indexed.has(f)), staleFiles: [] as string[], missingRowFiles: [] as string[] }
    : getStaleFiles(files, indexed, manifest);
  const toIndex = [...newFiles, ...staleFiles];

  // Fresh paid guard, existing-table half (empty, or pi-durable rows only):
  // before the baseline write and any API call.
  if (!force && paid) {
    const refusal = freshPaidRefusal({ paid, indexedFiles: files.filter((f) => indexed.has(f)).length, toIndex: toIndex.length });
    if (refusal) {
      await store.close();
      throw new Error(refusal);
    }
  }

  // First run without manifest: record current mtime/size as baseline so future
  // appends are detectable. Only files already in the indexed set are baselined —
  // baselining non-indexed files would let an embed-time failure get silently
  // skipped on the next run (manifest matches, file not in indexed, classified
  // as neither new nor stale). Files that genuinely produce 0 chunks get their
  // manifest entry written from the processing path below.
  if (!hasManifest && !force) {
    let baselined = 0;
    for (const f of files) {
      if (!indexed.has(f)) continue;
      try {
        const stat = fs.statSync(f);
        manifest.files[f] = { mtimeMs: stat.mtimeMs, size: stat.size, chunks: 0 };
        baselined++;
      } catch { /* skip */ }
    }
    console.log(`📌 Initializing session manifest from ${baselined} indexed files (baseline)`);
    saveSessionManifest(manifest);
  }

  console.log(
    `Sessions: ${files.length} | indexed: ${indexed.size} | new: ${newFiles.length} | stale: ${staleFiles.length} | concurrency: ${CONCURRENCY}` +
      (missingRowFiles.length > 0 ? ` | missing rows (in stale): ${missingRowFiles.length}` : "") +
      (policy.pinned ? ` | policy: ${policy.selection} + S0 ${policy.s0}` : ""),
  );
  if (toIndex.length === 0) {
    console.log("✅ All sessions indexed and up-to-date.");
    await store.close();
    return;
  }

  const progress = new Progress(toIndex.length, "Sessions");
  const wb = new WriteBuffer(store, DB_WRITE_BATCH);
  // 429 rescheduling (embed-retry.ts) over slices of the provider's own configured
  // batch size; without one the provider is used as before, never a guessed size.
  const sliceSize = rateLimitSliceSize(provider);
  const embedder = sliceSize !== null ? withRateLimitRetry(provider, sliceSize) : null;
  const CHECKPOINT_INTERVAL = 100;
  let filesProcessed = 0;

  // Checkpoint discipline:
  //
  //   Manifest entry must never be persisted before the corresponding DB rows
  //   are flushed. Otherwise a crash between save and flush leaves the
  //   manifest claiming the file is indexed while the rows still sit in the
  //   WriteBuffer — silent loss because getStaleFiles() then classifies the
  //   file as "indexed elsewhere, mtime matches, skip" on the next run.
  //
  //   Concrete shape: every checkpoint awaits wb.flush() before saveSessionManifest().
  //   wb.flush() is enqueued through WriteBuffer's serial tail, so concurrent
  //   tasks can only re-enter the embedding stage after the flush completes.
  // Pinned only: the S0 ledger. Each processed file replaces its own rows; the
  // ledger is saved right after the flush and BEFORE the manifest, so a crash in
  // between re-processes the file (and replaces its rows again) on the next run.
  // A file's ledger rows are replaced at the same point as its manifest entry —
  // after its rows were handed to the write buffer — never at extraction: a file
  // whose embed fails, or that is still waiting on the provider when another
  // file's checkpoint persists, must not advance the ledger past its DB rows.
  const corpus = durableCorpusRoot();
  let ledger = ledgerAtStart;
  let heldThisRun = 0;
  const persist = () => {
    if (ledger) saveS0Ledger(ledger);
    saveSessionManifest(manifest);
  };
  const checkpointIfNeeded = async () => {
    if (filesProcessed % CHECKPOINT_INTERVAL !== 0) return;
    await wb.flush();
    persist();
    console.log(`  📌 Manifest checkpoint at ${filesProcessed}/${toIndex.length} files`);
  };

  const tasks = toIndex.map((file) => async () => {
    try {
      const { send: chunks, held } = await extractForPolicy(file, policy, corpus);
      const commitLedger = () => {
        if (!ledger) return;
        ledger = replaceLedgerFile(ledger, ledgerId(file, corpus), held);
        heldThisRun += held.length;
      };

      // Capture mtime/size at index time for next staleness check
      let manifestEntry: { mtimeMs: number; size: number; chunks: number } | undefined;
      try {
        const stat = fs.statSync(file);
        manifestEntry = { mtimeMs: stat.mtimeMs, size: stat.size, chunks: chunks.length };
      } catch { /* file may have been deleted between scan and stat */ }

      if (chunks.length === 0) {
        // Stale file with no extractable content: ensure existing rows are removed.
        // markFile only enqueues a delete; it doesn't move buffered rows — checkpoint
        // still flushes any unrelated buffered records before saving the manifest.
        await wb.markFile(file);
        commitLedger();
        if (manifestEntry) manifest.files[file] = manifestEntry;
        filesProcessed++;
        progress.tick(0);
        await checkpointIfNeeded();
        return;
      }

      const vectors = await (embedder ?? provider).embedDocumentBatch(
        chunks.map((c) => c.text),
      );
      // wb.add() auto-deletes existing rows for this file before re-inserting,
      // so stale chunks never linger when an active session is re-indexed.
      await wb.add(chunks.map((c, j) => ({ ...c, vector: vectors[j] })));
      commitLedger();
      if (manifestEntry) manifest.files[file] = manifestEntry;
      filesProcessed++;
      progress.tick(chunks.length);
      await checkpointIfNeeded();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[session-index-error] ${file} :: ${msg}`);
      progress.error();
      throw err;
    }
  });

  // index-finalize.ts: final flush → persist (ledger, then manifest) → summary on
  // every outcome → close; failed files still make the run fail (non-zero exit).
  let total: number | null = null;
  await finalizeIndexRun({
    label: "Session",
    run: () => runWithConcurrency(tasks, CONCURRENCY),
    flush: () => wb.flush(),
    persist: () => {
      persist();
      if (ledger) console.log(`🛡 S0 held this run: ${heldThisRun} chunks (ledger total ${ledger.count}; ids and kinds only)`);
    },
    onSuccess: async () => {
      try {
        await store.createFtsIndex();
      } catch {}
      total = await store.getCount();
    },
    summary: (o) => [
      progress.summary(o.ok),
      ...formatApiSummary(
        provider.getStats(),
        embedder ? { kind: "on", telemetry: embedder.telemetry } : { kind: "off", why: "provider has no configured native batch size" },
      ),
      ...(total !== null ? [`Total in DB: ${total}`] : []),
    ],
    log: (line) => console.log(line),
    close: () => store.close(),
  });
  });
}

// --- pi-durable snapshots (issue #15) ---
//
// Corpus snapshots only (durable-source.ts admits them); rows land in
// sessions.lance under source "pi-durable", tracked by data/durable-manifest.json.
// --dry-run builds no provider and opens no store.
/**
 * index:durable's S0 rule in a pinned data dir: a snapshot whose B.1 rows hold
 * any S0 match stops the run before that snapshot's delete/embed/checkpoint —
 * the same rule the candidate build enforced. Snapshots already checkpointed
 * earlier in the run stay; the refusal names kinds and counts only. --dry-run
 * stops the same way, so it never reports a plan the real run would refuse.
 * Undefined for legacy (no inspection, unchanged behaviour).
 */
export function durableS0Inspector(policy: SessionsPolicy): ((file: string, x: Readonly<DurableExtraction>) => void) | undefined {
  if (!policy.pinned) return undefined;
  return (_file, x) => {
    const held = partitionMessagesForEmbedding(x.groups).held;
    if (held.length > 0) {
      const kinds = [...new Set(held.flatMap((h) => h.kinds))].join(",");
      throw new SessionsPolicyRefused("durable-s0-held", `${held.length} message(s), kinds ${kinds}`);
    }
  };
}

async function indexDurable(dryRun: boolean, json: boolean) {
  const corpus = durableCorpusRoot();
  if (!corpus) throw new Error("index:durable reads corpus snapshots only — set ANDENKEN_SESSION_CORPUS");
  const policy = readSessionsPolicy();
  const deps = {
    corpus,
    manifestPath: path.join(getDataDir(), "durable-manifest.json"),
    dryRun,
    inspectExtraction: durableS0Inspector(policy),
  };
  if (dryRun) {
    const report = await runDurableIndex(deps);
    console.log(json ? JSON.stringify(report, null, 2) : renderDurableIndexReport(report));
    return;
  }
  // Same authority rule as every sessions writer (session-policy.ts indexAuthorityRefusal).
  const notAuthority = indexAuthorityRefusal("index:durable");
  if (notAuthority) throw new Error(notAuthority);
  // getSessionsProvider() announces itself on stdout; --json keeps stdout to the report.
  const provider = json ? createSessionProviderFromEnv() : getSessionsProvider();
  if (!provider) throw new Error("No sessions embedding provider available (ANDENKEN_SESSION_*)");
  const legacyWriter = writerRefusal(provider);
  if (legacyWriter) throw new Error(`index:durable refused — ${legacyWriter}`);
  return withEmbedSplit(embedSplitFor(profileOfProvider(provider)), async () => {
  const store = new VectorStore(undefined, provider.dimensions, { profile: profileOfProvider(provider) });
  await store.init();
  await store.ensureTable();
  await store.assertCompatibleDim();
  try {
    const report = await runDurableIndex({ ...deps, store, provider });
    const stats = provider.getStats();
    const api = { calls: stats.calls, estimatedTokens: stats.estimatedTokens, estimatedCostUSD: stats.estimatedCostUSD };
    // --json: stdout carries one JSON document and nothing else.
    if (json) console.log(JSON.stringify({ ...report, api }, null, 2));
    else {
      console.log(renderDurableIndexReport(report));
      console.log(`💰 API: ${api.calls} calls, ~${(api.estimatedTokens / 1000).toFixed(0)}K tokens, ~$${api.estimatedCostUSD.toFixed(3)}`);
    }
    if (report.files.some((f) => f.status === "failed" || f.status === "refused")) process.exitCode = 1;
  } finally {
    await store.close();
  }
  });
}

// --- MD Indexing (public garden direct embedding) ---
//
// Operates on `~/repos/gh/notes/content` exported Markdown via md-chunker.
// Provider: ANDENKEN_MD_PROFILE (ollama-bge-m3-1024).
// Store: data/md.lance — separate LanceDB from sessions and org.
// Manifest: data/md-manifest.json — mtime/size driven incremental.
//
// Same paid-remote --force gate as sessions: full md rebuilds against a
// paid endpoint require ANDENKEN_ALLOW_PAID_FULL_REBUILD=1.

async function indexMd(force: boolean) {
  const provider = getMdProvider();
  const legacyWriter = writerRefusal(provider);
  if (legacyWriter) throw new Error(`index:md refused — ${legacyWriter}`);

  // PR-md2 (gpt-5.5 review #9): paid-remote gate strengthened.
  //
  // GLG's first-md-index is effectively a full rebuild (empty DB, no
  // manifest, all 2,210 files queued as "new"), so the previous `--force`-
  // only gate let the costly first run through without an explicit
  // confirmation. We now gate ANY paid-remote indexing that would do a
  // full corpus pass — defined as `--force` OR (no DB + no manifest +
  // paid endpoint). Operators clear it the same way: estimate first, then
  // set ANDENKEN_ALLOW_PAID_FULL_REBUILD=1 before re-running.
  const mdDbExists = fs.existsSync(getMdDbPath());
  const manifestExists = fs.existsSync(getMdManifestPath());
  const isFirstFullRun = !mdDbExists && !manifestExists;
  const needsGate =
    (force || isFirstFullRun)
    && (provider as { isPaidRemote?: boolean }).isPaidRemote;
  if (needsGate) {
    if (process.env.ANDENKEN_ALLOW_PAID_FULL_REBUILD !== "1") {
      throw new Error(
        "MD full index against paid remote endpoint is gated.\n" +
          "  Run `./run.sh estimate:md` first to size cost, then set\n" +
          "  ANDENKEN_ALLOW_PAID_FULL_REBUILD=1 to confirm and re-run.\n" +
          `  Trigger: ${force ? "--force" : "first full run (no DB + no manifest)"}.`,
      );
    }
  }

  const profile = profileOfProvider(provider);
  const mdChunkOptions = { maxEmbedCodepoints: profile ? maxInputCodepoints(profile, "document") ?? undefined : undefined };
  const store = new VectorStore(getMdDbPath(), provider.dimensions, { profile });
  await store.init();
  if (force) await store.reset();
  await store.ensureTable();
  await store.assertCompatibleDim();

  const files = findMdFiles();
  const indexed = force ? new Set<string>() : await store.getIndexedFiles();
  let manifest: MdFileManifest = force
    ? { files: {}, lastUpdated: "" }
    : loadMdManifest();
  const hasManifest = Object.keys(manifest.files).length > 0;

  const classification = force
    ? { newFiles: files.filter((f) => !indexed.has(f)), staleByMeta: [] as string[], suspectFiles: [] as string[], ghostZoneFiles: [] as string[] }
    : getMdStaleFiles(files, indexed, manifest);
  const { newFiles, staleByMeta, suspectFiles, ghostZoneFiles } = classification;

  // First run baseline: same trick as indexSessions. Files already in the
  // indexed set get a manifest entry so future mtime changes are detectable.
  if (!hasManifest && !force) {
    let baselined = 0;
    for (const f of files) {
      if (!indexed.has(f)) continue;
      try {
        const stat = fs.statSync(f);
        manifest.files[f] = { mtimeMs: stat.mtimeMs, size: stat.size, chunks: 0 };
        baselined++;
      } catch {
        /* skip */
      }
    }
    console.log(`📌 Initializing md manifest from ${baselined} indexed files (baseline)`);
    saveMdManifest(manifest);
  }

  // Resolve suspects via payload-hash probe BEFORE the embedding pass. This is
  // pure-local — chunkMdFile is cheap (line walk + CJK weighting, no API) and
  // sha256 over the joined embeddingInput is microseconds per file. The goal
  // is to keep mtime-touched-but-payload-identical files out of `toIndex`
  // WITHOUT letting a legacy manifest entry (no prior payloadHash) hide a
  // genuine same-size body change. See `classifySuspect` for the policy.
  let suspectMatch = 0;        // prior hash present and equal — skip embed
  let suspectMismatch = 0;     // prior hash differs — re-embed
  let suspectMissingHash = 0;  // no prior hash — re-embed (records hash on success)
  const suspectStale: string[] = [];

  for (const f of suspectFiles) {
    let chunks;
    try {
      chunks = chunkMdFile(f, mdChunkOptions);
    } catch {
      // chunker failure is rare; fall back to treating as stale so the
      // embedding pass below produces a real error surface.
      suspectStale.push(f);
      continue;
    }
    const currentHash = computeMdPayloadHash(chunks);
    const prevEntry = manifest.files[f];
    const outcome = classifySuspect(prevEntry?.payloadHash, currentHash);

    if (outcome === "stale_hash_mismatch") {
      suspectMismatch++;
      suspectStale.push(f);
      continue;
    }
    if (outcome === "stale_missing_hash") {
      // Legacy manifest entry without payloadHash. We CANNOT trust size-guard
      // alone because a same-size body change would slip through forever. The
      // embedding pass will record the hash on success (see manifestEntry
      // construction below), so subsequent syncs get the cheap match path.
      suspectMissingHash++;
      suspectStale.push(f);
      continue;
    }

    // unchanged_hash_match only — safe to refresh mtime/size in place.
    try {
      const stat = fs.statSync(f);
      manifest.files[f] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        chunks: prevEntry?.chunks ?? chunks.length,
        ...(prevEntry?.skippedOversize ? { skippedOversize: prevEntry.skippedOversize } : {}),
        payloadHash: currentHash,
      };
    } catch { /* file vanished between scan and stat — leave entry as-is */ }
    suspectMatch++;
  }

  const toIndex = [...newFiles, ...staleByMeta, ...ghostZoneFiles, ...suspectStale];

  // Persist match-only manifest refreshes immediately so a crash before the
  // embedding pass still leaves the manifest more accurate than before. (We
  // never pre-update for missing-hash or mismatch — those require a real
  // embedding pass to land the hash.)
  if (suspectMatch > 0) {
    saveMdManifest(manifest);
  }

  console.log(
    `MD: ${files.length} | indexed: ${indexed.size} | new: ${newFiles.length} | stale-by-meta: ${staleByMeta.length} | ghost-zone: ${ghostZoneFiles.length} | suspect: ${suspectFiles.length} (match=${suspectMatch} missing-hash=${suspectMissingHash} mismatch=${suspectMismatch}) | concurrency: ${CONCURRENCY}`,
  );
  if (toIndex.length === 0) {
    console.log("✅ All md files indexed and up-to-date.");
    await store.close();
    return;
  }

  const progress = new Progress(toIndex.length, "MD");
  const wb = new WriteBuffer(store, DB_WRITE_BATCH);
  // PR-md1 (gpt-5.5 review #10 continued): tighter checkpoint cadence.
  //
  // Sessions uses 100 because session files are append-only and the cost
  // of re-indexing a missed file is small. md files are static exports
  // and the cost is per-token paid-remote, so reduce the checkpoint
  // interval. Still cheap — saveMdManifest writes <50KB JSON.
  const CHECKPOINT_INTERVAL = 25;
  let filesProcessed = 0;

  const checkpointIfNeeded = async () => {
    if (filesProcessed % CHECKPOINT_INTERVAL !== 0) return;
    await wb.flush();
    saveMdManifest(manifest);
    console.log(`  📌 Manifest checkpoint at ${filesProcessed}/${toIndex.length} files`);
  };

  const tasks = toIndex.map((file) => async () => {
    try {
      const chunks = chunkMdFile(file, mdChunkOptions);
      const payloadHash = chunks.length > 0 ? computeMdPayloadHash(chunks) : undefined;

      let manifestEntry: { mtimeMs: number; size: number; chunks: number; payloadHash?: string } | undefined;
      let mtimeIso = "";
      try {
        const stat = fs.statSync(file);
        manifestEntry = { mtimeMs: stat.mtimeMs, size: stat.size, chunks: chunks.length, ...(payloadHash ? { payloadHash } : {}) };
        mtimeIso = new Date(stat.mtimeMs).toISOString();
      } catch {
        /* file may have been deleted between scan and stat */
      }

      if (chunks.length === 0) {
        await wb.markFile(file);
        if (manifestEntry) manifest.files[file] = manifestEntry;
        filesProcessed++;
        progress.tick(0);
        await checkpointIfNeeded();
        return;
      }

      // gpt-5.5 review #1 (2026-05-12): vector input is body-only
      // (`embeddingInput`). The FTS-side `text` carries Title/Tags + body
      // and is stored in `mdChunkToStoreRow` so LanceDB BM25 over the
      // `text` column can recover title/tag-keyed queries. Vector vs FTS
      // surfaces now carry deliberately different content.
      const vectors = await provider.embedDocumentBatch(
        chunks.map((c) => c.embeddingInput),
      );
      await wb.add(
        chunks.map((c, j) => mdChunkToStoreRow(c, vectors[j], mtimeIso)),
      );
      if (manifestEntry) manifest.files[file] = manifestEntry;
      filesProcessed++;
      progress.tick(chunks.length);
      await checkpointIfNeeded();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[md-index-error] ${file} :: ${msg}`);
      progress.error();
      throw err;
    }
  });

  // Same finalization seam as sessions (summary on every outcome); md has no
  // 429 rescheduling.
  let total: number | null = null;
  await finalizeIndexRun({
    label: "MD",
    run: () => runWithConcurrency(tasks, CONCURRENCY),
    flush: () => wb.flush(),
    persist: () => saveMdManifest(manifest),
    onSuccess: async () => {
      try {
        await store.createFtsIndex();
      } catch {}
      total = await store.getCount();
    },
    summary: (o) => [
      progress.summary(o.ok),
      ...formatApiSummary(provider.getStats(), { kind: "off", why: "not applied to md" }),
      ...(total !== null ? [`Total in DB: ${total}`] : []),
    ],
    log: (line) => console.log(line),
    close: () => store.close(),
  });
}

// --- Compact ---

async function compact(target: string) {
  const lancedb = await import("@lancedb/lancedb");

  // `all` deliberately does not include openclaw: the harvest runs on explicit
  // call, so its defrag is an explicit call too.
  //
  // Compacting IS ours to do, and the reason is worth stating because the name
  // invites the opposite reading. `openclaw.lance` is OUR LanceDB — our schema,
  // our ids, our FTS index — holding vectors OpenClaw computed. The fragments in
  // it are made by OUR writes (the importer's 200-row batched delete+add):
  // measured 2026-09-04, one 481-row import took it from 1 fragment to 4, while
  // OpenClaw's own databases were only ever read. This file exists on the
  // authority alone and nothing else maintains it. What is NOT ours is upstream:
  // their chunking, their model, their retention, and their sqlite — which the
  // export opens read-only and never compacts.
  const targets =
    target === "all"
      ? ["sessions", "md"]
      : [target];

  for (const t of targets) {
    const dbPath =
      t === "sessions"
        ? getSessionsDbPath()
        : t === "md"
          ? getMdDbPath()
          : getOpenclawDbPath();

    if (!fs.existsSync(dbPath)) {
      console.log(`${t}: not found`);
      continue;
    }

    const db = await lancedb.connect(dbPath);
    const table = await db.openTable("session_chunks");
    const rows = await table.countRows();

    const { execSync } = await import("node:child_process");
    const sizeBefore = execSync(`du -sh ${dbPath}`).toString().split("\t")[0];

    // Logical fragments, physical data files and disk size are reported apart
    // (table-shape.ts); an unreadable measure prints as unknown, never as 0.
    console.log(`${t}: ${rows} rows | ${formatShape(await readLogicalShape(table), countDataFiles(dbPath), sizeBefore)}`);
    console.log(`  compacting...`);

    const started = Date.now();
    let optimizeStats;
    try {
      optimizeStats = await table.optimize({ cleanupOlderThan: new Date() });
    } catch (err) {
      console.log(`  optimize did not complete after ${((Date.now() - started) / 1000).toFixed(1)}s`);
      throw err;
    }
    const elapsedMs = Date.now() - started;

    const sizeAfter = execSync(`du -sh ${dbPath}`).toString().split("\t")[0];
    console.log(`  → ${formatShape(await readLogicalShape(table), countDataFiles(dbPath), sizeAfter)}`);
    console.log(`  ${formatOptimizeStats(optimizeStats, elapsedMs)}`);
  }
}

// --- Status ---
//
// PR-B: emits text by default and a stable JSON shape under `--json` so
// scripts/sync-sessions.sh can read everything (actual_dim, to_index, …) in
// one pass without spawning `tsx -e`. The schema is a documented contract:
//
//   {
//     "sessions": {
//       "count": <chunk count>,            // 0 if no DB
//       "files": <total session files>,
//       "indexed_files": <files reflected in DB>,
//       "manifest_entries": <files in manifest>,
//       "new": <new since manifest>,
//       "stale": <appended/changed since manifest>,
//       "deleted": <in manifest but file missing>,
//       "to_index": <new + stale>,
//       "actual_dim": <stored dim, null if empty/unreadable>,
//       "last_indexed": <ISO string or null>,
//       "exists": <bool — is data/sessions.lance present?>
//     },
//     "org": { ... same shape, "files" counts indexable org files }
//   }
//
// `provider unavailable` (no env) does NOT take down --json. Provider info is
// not part of the schema; DB truth is.

interface StatusTrack {
  count: number;
  files: number;
  indexed_files: number;
  manifest_entries: number;
  new: number;
  stale: number;
  deleted: number;
  to_index: number;
  actual_dim: number | null;
  last_indexed: string | null;
  exists: boolean;
  // md-track only — present when the suspect breakdown was computed (i.e.
  // mtime newer + size identical). status() reports these without running
  // the chunker so the call stays fast; estimate:md resolves them with the
  // payload-hash probe and prints accurate counts.
  md_stale_by_meta?: number;
  md_suspect?: number;
  md_ghost_zone?: number;
  // sessions/org only — files counted in `stale` because the manifest claims
  // rows the DB does not hold (getStaleFiles missing-rows rule).
  missing_rows?: number;
}

interface StatusJson {
  sessions: StatusTrack;
  md: StatusTrack;
}

async function collectSessionStatus(): Promise<StatusTrack> {
  const dbPath = getSessionsDbPath();
  const exists = fs.existsSync(dbPath);
  const store = new VectorStore();
  let count = 0;
  let actualDim: number | null = null;
  let indexedFiles = new Set<string>();
  if (exists) {
    await store.init();
    count = await store.getCount();
    actualDim = await store.getActualVectorDim();
    indexedFiles = await store.getIndexedFilesStrict();
    await store.close();
  }
  const files = findSessionFiles();
  const manifest = loadSessionManifest();
  const manifestEntries = Object.keys(manifest.files).length;
  let newCount = 0;
  let staleCount = 0;
  let missingCount = 0;
  if (manifestEntries > 0) {
    const { newFiles, staleFiles, missingRowFiles } = getStaleFiles(files, indexedFiles, manifest);
    newCount = newFiles.length;
    staleCount = staleFiles.length;
    missingCount = missingRowFiles.length;
  }
  const fileSet = new Set(files);
  const deletedCount = Object.keys(manifest.files).filter((f) => !fileSet.has(f)).length;
  return {
    count,
    files: files.length,
    indexed_files: indexedFiles.size,
    manifest_entries: manifestEntries,
    new: newCount,
    stale: staleCount,
    deleted: deletedCount,
    to_index: newCount + staleCount,
    missing_rows: missingCount,
    actual_dim: actualDim,
    last_indexed: manifest.lastUpdated || null,
    exists,
  };
}

async function collectMdStatus(): Promise<StatusTrack> {
  const dbPath = getMdDbPath();
  const exists = fs.existsSync(dbPath);
  let count = 0;
  let actualDim: number | null = null;
  let indexedFiles = new Set<string>();
  if (exists) {
    const store = new VectorStore(dbPath);
    await store.init();
    count = await store.getCount();
    actualDim = await store.getActualVectorDim();
    indexedFiles = await store.getIndexedFiles();
    await store.close();
  }
  const files = findMdFiles();
  const manifest = loadMdManifest();
  const manifestEntries = Object.keys(manifest.files).length;
  let newCount = 0;
  let staleByMetaCount = 0;
  let suspectCount = 0;
  let ghostZoneCount = 0;
  if (manifestEntries > 0) {
    const { newFiles, staleByMeta, suspectFiles, ghostZoneFiles } =
      getMdStaleFiles(files, indexedFiles, manifest);
    newCount = newFiles.length;
    staleByMetaCount = staleByMeta.length;
    suspectCount = suspectFiles.length;
    ghostZoneCount = ghostZoneFiles.length;
  }
  // status() must stay fast (no chunker, no API), so we report the worst-case
  // stale count: every suspect counts as stale here. estimate:md / sync:md
  // resolve suspects via payload-hash and will print the real cost.
  const stale = staleByMetaCount + suspectCount + ghostZoneCount;
  const fileSet = new Set(files);
  const deletedCount = Object.keys(manifest.files).filter((f) => !fileSet.has(f)).length;
  return {
    count,
    files: files.length,
    indexed_files: indexedFiles.size,
    manifest_entries: manifestEntries,
    new: newCount,
    stale,
    deleted: deletedCount,
    to_index: newCount + stale,
    actual_dim: actualDim,
    last_indexed: manifest.lastUpdated || null,
    exists,
    md_stale_by_meta: staleByMetaCount,
    md_suspect: suspectCount,
    md_ghost_zone: ghostZoneCount,
  };
}

function kstStamp(ms: number): string {
	return new Date(ms).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" }).slice(0, 16);
}

async function status() {
  const json = process.argv.includes("--json");

  // Provider info is INFORMATIONAL ONLY for the text mode dim warning.
  // Failure here NEVER takes down status (PR-A hardening, preserved for both
  // text and json modes).
  let sessionsProviderDim: number | undefined;
  let mdProviderDim: number | undefined;
  try { sessionsProviderDim = createSessionProviderFromEnv()?.dimensions; } catch { /* swallow */ }
  try { mdProviderDim = createMdProviderFromEnv()?.dimensions; } catch { /* swallow */ }

  const sessions = await collectSessionStatus();
  const md = await collectMdStatus();

  if (json) {
    const payload: StatusJson = { sessions, md };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  // --- Text mode (existing layout, kept stable for human eyeballs) ---
  const { execSync } = await import("node:child_process");
  const sDbPath = getSessionsDbPath();
  const sSize = sessions.exists
    ? execSync(`du -sh ${sDbPath}`).toString().split("\t")[0]
    : "N/A";
  const sFragDir = path.join(sDbPath, "session_chunks.lance", "data");
  const sFrags = fs.existsSync(sFragDir) ? fs.readdirSync(sFragDir).length : 0;
  const sDimLabel = sessions.actual_dim
    ? `${sessions.actual_dim}d`
    : sessionsProviderDim
      ? `empty, provider=${sessionsProviderDim}d`
      : "empty";
  console.log(
    `🧠 Sessions (${sDimLabel}): ${sessions.count} chunks | ${sessions.indexed_files}/${sessions.files} files | ${sFrags} data files | ${sSize}`,
  );
  if (sessions.manifest_entries > 0) {
    console.log(
      `   ↳ manifest: ${sessions.manifest_entries} entries | new: ${sessions.new} | stale: ${sessions.stale}${sessions.missing_rows ? ` (missing rows: ${sessions.missing_rows})` : ""} | deleted: ${sessions.deleted} | to-index: ${sessions.to_index}`,
    );
    if (sessions.last_indexed) {
      console.log(`   ↳ last indexed: ${sessions.last_indexed}`);
    }
  } else if (sessions.indexed_files > 0) {
    console.log(
      `   ↳ manifest: empty (will baseline on next index:sessions — appended files won't be re-indexed yet)`,
    );
  }
  if (sessions.actual_dim && sessionsProviderDim && sessions.actual_dim !== sessionsProviderDim) {
    console.log(
      `   ⚠ sessions provider dim=${sessionsProviderDim}d differs from DB dim=${sessions.actual_dim}d — search/index paths will refuse until rebuild or config fix`,
    );
  }

  // MD track — issue #8. Mirrors the sessions block.
  if (md.exists) {
    const mDbPath = getMdDbPath();
    const mSize = execSync(`du -sh ${mDbPath}`).toString().split("\t")[0];
    const mFragDir = path.join(mDbPath, "session_chunks.lance", "data");
    const mFrags = fs.existsSync(mFragDir) ? fs.readdirSync(mFragDir).length : 0;
    const mDimLabel = md.actual_dim
      ? `${md.actual_dim}d`
      : mdProviderDim
        ? `empty, provider=${mdProviderDim}d`
        : "empty";
    console.log(
      `📝 MD (${mDimLabel}): ${md.count} chunks | ${md.indexed_files}/${md.files} files | ${mFrags} data files | ${mSize}`,
    );
    if (md.manifest_entries > 0) {
      console.log(
        `   ↳ manifest: ${md.manifest_entries} entries | new: ${md.new} | stale: ${md.stale} | deleted: ${md.deleted} | to-index: ${md.to_index}`,
      );
      if ((md.md_suspect ?? 0) > 0 || (md.md_stale_by_meta ?? 0) > 0 || (md.md_ghost_zone ?? 0) > 0) {
        console.log(
          `   ↳ stale breakdown: by-meta=${md.md_stale_by_meta ?? 0} | suspect (mtime-only)=${md.md_suspect ?? 0} | ghost-zone=${md.md_ghost_zone ?? 0}`,
        );
        if ((md.md_suspect ?? 0) > 0) {
          console.log(
            `   ↳ suspect = mtime touched but size identical; payload-hash probe in estimate:md / sync:md may collapse most to unchanged`,
          );
        }
      }
      if (md.last_indexed) {
        console.log(`   ↳ last indexed: ${md.last_indexed}`);
      }
    } else if (md.indexed_files > 0) {
      console.log(
        `   ↳ manifest: empty (will baseline on next index:md)`,
      );
    }
    if (md.actual_dim && mdProviderDim && md.actual_dim !== mdProviderDim) {
      console.log(
        `   ⚠ md provider dim=${mdProviderDim}d differs from DB dim=${md.actual_dim}d — search/index paths will refuse until rebuild or config fix`,
      );
    }
  } else {
    console.log("📝 MD: not indexed yet");
  }

  // OpenClaw harvest. Reported here because `status` is the surface an operator
  // calls daily, and an axis missing from it is an axis whose freshness nobody
  // can ask about — a cross-review on 2026-09-03 asked exactly that and came
  // back empty-handed. It has no manifest: this track's cursor is the per-agent
  // watermark, so freshness is stated as "how recent is the newest chunk we
  // hold, per bot" rather than as an indexed/total file ratio.
  if (fs.existsSync(getOpenclawDbPath())) {
    const ocStore = new VectorStore(getOpenclawDbPath(), undefined, { readOnly: true });
    await ocStore.init();
    const ocCount = await ocStore.getCount();
    const ocDim = await ocStore.getActualVectorDim();
    await ocStore.close();

    const ocFragDir = path.join(getOpenclawDbPath(), "session_chunks.lance", "data");
    const ocFrags = fs.existsSync(ocFragDir) ? fs.readdirSync(ocFragDir).length : 0;
    const ocSize = execSync(`du -sh ${getOpenclawDbPath()}`).toString().split("\t")[0];
    console.log(
      `🤖 OpenClaw (${ocDim ?? "?"}d): ${ocCount} chunks | ${ocFrags} data files | ${ocSize} | harvested, not embedded here`,
    );

    const wmPath = path.join(getDataDir(), "openclaw-watermark.json");
    if (fs.existsSync(wmPath)) {
      try {
        const wm: Record<string, unknown> = JSON.parse(fs.readFileSync(wmPath, "utf-8"));
        // `_host` is metadata about the cursor, not a cursor. Printing it as an
        // agent would render an Invalid Date and invent a seventh bot.
        const host = typeof wm._host === "string" ? wm._host : null;
        const parts = Object.entries(wm)
          .filter((e): e is [string, number] => e[0] !== "_host" && typeof e[1] === "number")
          .sort((a, b) => b[1] - a[1])
          // KST, and SAID to be KST. This line used to print `toISOString()` —
          // UTC with no label — on a status page whose every other reading is on
          // GLG's single KST axis. An operator comparing a watermark against an
          // export time was reading a nine-hour lie: glg's 1788478791776 renders
          // "09-03 23:39" in UTC and "09-04 08:39" in KST, and the freshness
          // question sorge#1 §4 asks is exactly that comparison.
          .map(([agent, ms]) => `${agent}=${kstStamp(ms)}`);
        console.log(
          `   ↳ watermark KST (newest chunk held, per agent${host ? `, host ${host}` : ""}): ${parts.join(" · ")}`,
        );
      } catch {
        console.log("   ↳ watermark: unreadable");
      }
    } else {
      console.log("   ↳ watermark: none yet — next sync:openclaw harvests from zero");
    }

    // Staging state, stated rather than inferred. A staged file whose mtime is
    // NEWER than the index proves nothing here: this importer's correct answer
    // to a boundary re-fetch is to write nothing at all, so the index's mtime
    // legitimately stays behind. sorge#1 C-3 read those two timestamps and
    // concluded 449 rows were unfolded; a --dry-run showed all 449 already held.
    const staging = stagingState();
    if (staging.state === "folded" && staging.receipt) {
      const r = staging.receipt;
      console.log(
        `   ↳ staging: folded — ${r.seen} rows exported, ${r.imported} written, ${r.unchanged} already held (imported ${kstStamp(Date.parse(r.at))} KST)`,
      );
    } else if (staging.state === "pending") {
      console.log("   ↳ staging: PENDING — a staged export has not been imported. Run: ./run.sh sync:openclaw");
    } else if (staging.state === "unknown") {
      console.log("   ↳ staging: an export is staged with no import receipt — run ./run.sh sync:openclaw (a re-import of held rows writes nothing)");
    }
  } else {
    console.log("🤖 OpenClaw: not harvested yet — ./run.sh sync:openclaw");
  }
}

// --- Cleanup: dedup + orphan removal + manifest repair ---

async function cleanup(target: string) {
  const { execSync } = await import("node:child_process");
  const dryRun = process.argv.includes("--dry-run");
  const lancedb = await import("@lancedb/lancedb");

  const targets = target === "all" ? ["sessions", "md"] : [target];

  for (const t of targets) {
    const dbPath =
      t === "sessions"
        ? getSessionsDbPath()
        : getMdDbPath();
    if (!fs.existsSync(dbPath)) { console.log(`${t}: not found`); continue; }

    const sizeBefore = execSync(`du -sh ${dbPath}`).toString().split("\t")[0];
    const db = await lancedb.connect(dbPath);
    const table = await db.openTable("session_chunks");
    const totalBefore = await table.countRows();

    console.log(`\n=== ${t} Cleanup ${dryRun ? "(DRY-RUN)" : ""} ===`);
    console.log(`Before: ${totalBefore.toLocaleString()} rows, ${sizeBefore}`);

    // 1. Detect duplicates
    const allRows = await table.query().select(["id", "sessionFile"]).limit(totalBefore + 1000).toArray();
    const idCounts = new Map<string, number>();
    for (const r of allRows) idCounts.set(r.id as string, (idCounts.get(r.id as string) ?? 0) + 1);
    const dupIds = [...idCounts.entries()].filter(([, c]) => c > 1);
    const extraRows = dupIds.reduce((sum, [, c]) => sum + (c - 1), 0);
    console.log(`Duplicate IDs: ${dupIds.length.toLocaleString()} (${extraRows.toLocaleString()} extra rows)`);

    // 2. Detect orphans (file not on disk)
    const orphanFiles = new Set<string>();
    for (const r of allRows) {
      const sf = r.sessionFile as string;
      if (!orphanFiles.has(sf) && !fs.existsSync(sf)) orphanFiles.add(sf);
    }
    const orphanRowCount = allRows.filter(r => orphanFiles.has(r.sessionFile as string)).length;
    console.log(`Orphan files: ${orphanFiles.size} (${orphanRowCount.toLocaleString()} rows)`);

    if (dryRun) {
      console.log(`\n→ Dry-run complete. Use without --dry-run to execute.`);
      continue;
    }

    // 3. Remove orphans
    if (orphanFiles.size > 0) {
      if (t === "sessions") {
        // A pi-durable file whose rows are about to go loses its checkpoint FIRST:
        // a failed delete then leaves rows a rerun removes, never a checkpoint
        // for rows that are gone.
        const dropped = forgetDurableFiles(path.join(getDataDir(), "durable-manifest.json"), orphanFiles);
        if (dropped.length > 0) console.log(`Durable checkpoints dropped: ${dropped.length}`);
      }
      console.log(`Removing ${orphanFiles.size} orphan files from DB...`);
      for (const f of orphanFiles) {
        await table.delete(`\`sessionFile\` = '${f.replace(/'/g, "''")}'`);
      }
    }

    // 4. Dedup: for each file with duplicates, delete all + re-read from allRows keeping first occurrence
    if (dupIds.length > 0) {
      // Group duplicate IDs by file
      const dupFileSet = new Set<string>();
      for (const r of allRows) {
        const id = r.id as string;
        if ((idCounts.get(id) ?? 0) > 1) dupFileSet.add(r.sessionFile as string);
      }
      console.log(`Dedup: re-inserting ${dupFileSet.size} files with duplicates...`);

      for (const file of dupFileSet) {
        if (orphanFiles.has(file)) continue; // already removed
        // Get all rows for this file (with full data)
        const fileRows = await table.query()
          .where(`\`sessionFile\` = '${file.replace(/'/g, "''")}'`)
          .limit(10000)
          .toArray();

        // Keep only unique IDs (first occurrence)
        const seen = new Set<string>();
        const unique = fileRows.filter(r => {
          const id = r.id as string;
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });

        if (unique.length < fileRows.length) {
          await table.delete(`\`sessionFile\` = '${file.replace(/'/g, "''")}'`);
          if (unique.length > 0) {
            await table.add(unique);
          }
        }
      }
    }

    // 5. MD manifest repair
    if (t === "md") {
      const manifest = loadMdManifest();
      const trackedFiles = findMdFiles();
      const fileSet = new Set(trackedFiles);
      let repaired = 0;

      // Remove deleted files from manifest
      for (const f of Object.keys(manifest.files)) {
        if (!fileSet.has(f)) {
          delete manifest.files[f];
          repaired++;
        }
      }

      // Add ghost-zone files (indexed but not in manifest). PR-md1
      // (gpt-5.5 review #10): same ghost-zone protection added to
      // getStaleFiles, but cleanup also walks the corpus so a manual run
      // brings the manifest back into shape even when sync hasn't run yet.
      const probe = new VectorStore(dbPath);
      await probe.init();
      const actualDim = await probe.getActualVectorDim();
      await probe.close();
      const store = new VectorStore(dbPath, actualDim ?? undefined);
      await store.init();
      const indexed = await store.getIndexedFiles();
      for (const f of trackedFiles) {
        if (indexed.has(f) && !manifest.files[f]) {
          try {
            const stat = fs.statSync(f);
            manifest.files[f] = { mtimeMs: stat.mtimeMs, size: stat.size, chunks: 0 };
            repaired++;
          } catch {}
        }
      }
      await store.close();

      if (repaired > 0) {
        saveMdManifest(manifest);
        console.log(`Manifest repaired: ${repaired} entries fixed`);
      }
    }

    // 6. Compact
    console.log(`Compacting...`);
    const started = Date.now();
    let optimizeStats;
    try {
      optimizeStats = await table.optimize({ cleanupOlderThan: new Date() });
    } catch (err) {
      console.log(`optimize did not complete after ${((Date.now() - started) / 1000).toFixed(1)}s`);
      throw err;
    }
    const elapsedMs = Date.now() - started;

    const totalAfter = await table.countRows();
    const sizeAfter = execSync(`du -sh ${dbPath}`).toString().split("\t")[0];
    console.log(`After: ${totalAfter.toLocaleString()} rows | ${formatShape(await readLogicalShape(table), countDataFiles(dbPath), sizeAfter)}`);
    console.log(formatOptimizeStats(optimizeStats, elapsedMs));
    console.log(`Removed: ${(totalBefore - totalAfter).toLocaleString()} rows`);
  }
}

// --- Verify: post-indexing integrity check ---

async function probeRowCount(dbPath: string): Promise<number> {
  const s = new VectorStore(dbPath, undefined, { readOnly: true });
  try {
    await s.init();
    return await s.getCount();
  } finally {
    await s.close();
  }
}

async function verify(target: string, opts: { requireFts?: boolean; dbOnly?: boolean } = {}) {
  const { execFileSync } = await import("node:child_process");
  let allPassed = true;
  // `--require-fts` is the openclaw FTS-required mode (openclaw-fts.ts): the same
  // checks plus a FAIL when the full-text index is not ready. Without it the FTS
  // state of openclaw is reported and never fails — a store served vector-only
  // with `degraded=true` stays a valid store.
  if (opts.requireFts && target !== "openclaw") {
    console.error(`verify: --require-fts applies to openclaw only (got "${target}")`);
    process.exit(2);
  }
  if (opts.dbOnly && !["sessions", "md"].includes(target)) {
    console.error("verify: --db-only requires sessions or md");
    process.exit(2);
  }
  const fail = (msg: string) => { console.log(`  ❌ ${msg}`); allPassed = false; };
  const pass = (msg: string) => { console.log(`  ✅ ${msg}`); };

  // PR-B target-aware dim resolution. Verify is read-only, but passing 2560 to
  // a 4096d sessions DB is misleading and would trip future assertions. Order:
  //   1. actual stored dim (DB truth)        — preferred
  //   2. configured provider dim             — informational, used only when DB is empty
  //   3. 2560                                — last-resort, backward-compat
  // PR-md4 (gpt-5.5 non-blocker #1): verify must pick the *track-matching*
  // provider. Previously md was falling through to createOrgProviderFromEnv
  // which produced false-positive dim mismatch warnings.
  const safeProviderDim = (t: string): number | undefined => {
    try {
      if (t === "sessions") return createSessionProviderFromEnv()?.dimensions;
      if (t === "md") return createMdProviderFromEnv()?.dimensions;
      // The openclaw axis is not embedded here, so "configured" means the
      // provider a QUERY would use — sessions, by design (store.ts).
      if (t === "openclaw") return (createOpenclawQueryProviderFromEnv() ?? createSessionProviderFromEnv())?.dimensions;
      return undefined;
    } catch {
      return undefined;
    }
  };

  // `all` deliberately stays sessions/md: it is what scripts call after an
  // indexing run, and openclaw is never written by one. Ask for it by name.
  const KNOWN_TARGETS = ["sessions", "md", "openclaw"];
  const targets = target === "all" ? ["sessions", "md"] : [target];
  for (const t of targets) {
    if (!KNOWN_TARGETS.includes(t)) {
      // It used to fall through to org. `verify openclaw` printed org's 44,916
      // rows and its 373 orphans under the openclaw name — a read command
      // answering confidently about the wrong axis, which is the same failure
      // shape as sorge#1 C-b. Refuse instead (measured 2026-09-06).
      console.error(`verify: unknown target "${t}" — one of ${KNOWN_TARGETS.join(", ")}, or all`);
      process.exit(1);
    }
  }

  for (const t of targets) {
    const dbPath =
      t === "sessions"
        ? getSessionsDbPath()
        : t === "md"
          ? getMdDbPath()
          : getOpenclawDbPath();
    if (!fs.existsSync(dbPath)) {
      console.log(`${t}: not found`);
      if (opts.requireFts || opts.dbOnly) fail(`required store absent: ${dbPath}`);
      continue;
    }

    console.log(`\n=== ${t} Verification ===`);

    // openclaw is read through read-only stores end to end: a directory that
    // holds no table is reported absent, never handed a fresh empty one. The
    // other tracks keep their existing open (unchanged here).
    const readOnly = t === "openclaw" || opts.dbOnly === true;
    if (readOnly) {
      const absence = describeAxisAbsence(dbPath);
      if (absence) { fail(`${t}: ${absence.reason}`); continue; }
    }

    // First open with a probe store to read the actual stored dim. Constructor
    // dim parameter is only consulted when CREATING a table; for an existing
    // table all read paths (getCount, getIndexedFiles, raw query/select) are
    // dim-agnostic, so this probe is safe.
    const probe = new VectorStore(dbPath, undefined, { readOnly });
    await probe.init();
    const actualDim = await probe.getActualVectorDim();
    await probe.close();

    const configuredDim = opts.dbOnly ? LOCAL_QUERY_PROFILE.dimensions : safeProviderDim(t);
    const dim = actualDim ?? configuredDim ?? 0;
    const dimNote =
      actualDim !== null && actualDim !== undefined
        ? `actual=${actualDim}d`
        : configuredDim
          ? `empty (provider=${configuredDim}d)`
          : `empty (no configured generation)`;
    pass(`Dim: ${dimNote}`);
    if (
      actualDim &&
      configuredDim &&
      actualDim !== configuredDim
    ) {
      if (t === "sessions" || t === "md") {
        // Strict for the live embedding tracks: a configured/stored delta means
        // every search and index path will refuse this store, so "verified" would
        // be a false statement. The remaining checks still run and report.
        fail(`provider dim=${configuredDim}d differs from DB dim=${actualDim}d — the configured generation cannot use this store`);
      } else {
        // openclaw (query side, deferred) and org keep the old warning.
        console.log(
          `  ⚠ provider dim=${configuredDim}d differs from DB dim=${actualDim}d — search/index paths will refuse until rebuild or config fix`,
        );
      }
    }
    if (t === "sessions" || t === "md") {
      // Generation identity (embedding-profile.ts): same dimension is not same
      // model. Report the stamp, and fail when the configured provider's
      // generation is not this store's.
      const stamp = readStoreStamp(dbPath);
      if (stamp.state === "ok") pass(`Generation stamp: ${stamp.stamp.profileId} (${stamp.stamp.fingerprint.slice(0, 12)}…, ${stamp.stamp.dimensions}d)`);
      else if (stamp.state === "absent") fail(`Generation stamp: none — an unstamped store is an unknown generation`);
      else fail(`Generation stamp unreadable: ${stampPath(dbPath)}`);
      if (opts.dbOnly) {
        try { assertLocalReadStamp(dbPath); } catch { fail("DB-only requires a known local generation stamp"); }
      } else {
      let provider: EmbeddingProvider | null = null;
      try {
        provider = t === "sessions" ? createSessionProviderFromEnv() : createMdProviderFromEnv();
      } catch {
        provider = null;
      }
      if (!provider) {
        fail(`no ${t} provider configured — the store's generation cannot be confirmed for use`);
      } else {
        const rowsForGen = await probeRowCount(dbPath);
        const gen = decideStoreAccess(dbPath, profileOfProvider(provider), rowsForGen, actualDim ?? null);
        if (gen.ok) pass(`Configured generation may use this store (${gen.basis})`);
        else fail(`Configured generation refused: ${gen.code}`);
      }
      }
    }

    const store = new VectorStore(dbPath, dim, { readOnly });
    await store.init();
    const table = (store as any).table;
    const count = await store.getCount();
    const indexed = await store.getIndexedFiles();

    // 1. Duplicate check
    const allRows = await table.query().select(["id", "sessionFile"]).limit(count + 1000).toArray();
    const idCounts = new Map<string, number>();
    for (const r of allRows) idCounts.set(r.id as string, (idCounts.get(r.id as string) ?? 0) + 1);
    const dupCount = [...idCounts.values()].filter(c => c > 1).length;
    if (dupCount === 0) pass(`No duplicate IDs (${idCounts.size.toLocaleString()} unique)`);
    else fail(`${dupCount} duplicate IDs found`);

    // 2. Orphan check
    const fileSet = new Set<string>();
    for (const r of allRows) fileSet.add(r.sessionFile as string);
    if (opts.dbOnly) {
      console.log(`  ℹ ${fileSet.size} source paths not checked (DB-only); excerpts unavailable`);
    } else if (t === "openclaw") {
      // `sessionFile` here is an OpenClaw-side path on the harvest host, plus
      // paths whose transcripts OpenClaw has already deleted — this track is
      // append-only precisely so those survive. Testing them against the local
      // filesystem would report the design as damage.
      pass(`${fileSet.size} source paths (not checked: they name the harvest host, not this one)`);
    } else {
      const orphans = [...fileSet].filter(f => !fs.existsSync(f));
      if (orphans.length === 0) pass(`No orphan files (${fileSet.size} files all exist)`);
      else fail(`${orphans.length} orphan files in DB`);
    }

    // 3. Row count sanity
    if (allRows.length === count) pass(`Row count consistent: ${count.toLocaleString()}`);
    else fail(`Row count mismatch: query=${allRows.length} vs count=${count}`);

    // 3b. Vector sample (sessions/md): stored dim, finite, non-zero. A sample,
    // not a census — it catches a generation written by an unvalidated path.
    if (t === "sessions" || t === "md") {
      const SAMPLE = 2000;
      const sample = await table.query().select(["vector"]).limit(SAMPLE).toArray();
      let bad = 0;
      for (const r of sample) {
        // LanceDB hands back an Arrow vector; index access needs a plain array.
        const raw = r.vector as { toArray?: () => ArrayLike<number> } | ArrayLike<number> | null;
        const v: ArrayLike<number> | null =
          raw && typeof (raw as { toArray?: unknown }).toArray === "function"
            ? (raw as { toArray: () => ArrayLike<number> }).toArray()
            : (raw as ArrayLike<number> | null);
        if (!v || v.length !== dim) { bad++; continue; }
        let sq = 0;
        let finite = true;
        for (let i = 0; i < v.length; i++) { const x = v[i]; if (!Number.isFinite(x)) { finite = false; break; } sq += x * x; }
        if (!finite || !(sq > 0)) bad++;
      }
      if (bad === 0) pass(`Vector sample ok (${sample.length} rows: ${dim}d, finite, non-zero)`);
      else fail(`${bad} of ${sample.length} sampled vectors are wrong-dim, non-finite or zero`);
    }

    // 4. Physical size report (data files, not logical fragments; see table-shape.ts)
    const fragDir = path.join(dbPath, "session_chunks.lance", "data");
    const frags = fs.existsSync(fragDir) ? fs.readdirSync(fragDir).length : 0;
    const dbSize = execFileSync("du", ["-sh", "--", dbPath], { encoding: "utf8" }).split("\t")[0];
    pass(`${frags} data files, ${dbSize}`);

    // 4b. openclaw full-text index (openclaw-fts.ts). Reported always; a FAIL only
    // in the FTS-required mode. Health = index present + native query ok; the
    // statistics are a report, and `unindexed` is the tail size, not coverage.
    if (t === "openclaw" || opts.dbOnly) {
      const h = await store.ftsHealth();
      const line = `FTS: ${describeFtsHealth(h)}`;
      if (ftsReady(h)) pass(line);
      else if (opts.requireFts || opts.dbOnly) fail(`${line} — FTS-required`);
      else console.log(`  ⚠ ${line} (not required here; search serves the vector leg with degraded=true)`);
    }

    await store.close();
  }

  console.log(allPassed ? "\n✅ All checks passed" : "\n⚠️  Some checks failed");
  // The one line a publisher reads to know the required mode actually ran here
  // and passed (scripts/sync-openclaw-to-oracle.sh --require-fts).
  if (opts.requireFts && allPassed) console.log(OPENCLAW_FTS_HEALTHY_MARK);
  process.exitCode = allPassed ? 0 : 1;
}

// --- Estimate (PR-B) ---
//
// Dry-run cost estimate. API 0 calls. Reads sessions JSONL files from disk,
// runs the same chunk extractor that indexing uses, sums chars, converts to
// approximate token count (chars / 2.5), multiplies by configured price.
//
// Modes:
//   `estimate sessions`         → INCREMENTAL (default): only stale/new files
//                                 (those that would actually be embedded by
//                                 the next sync-sessions run)
//   `estimate sessions --full`  → FULL REBUILD: every session file
//
// Price resolution (in order):
//   1. ANDENKEN_SESSION_PRICE_PER_M_TOKENS env (sessions-namespaced)
//   2. otherwise 0 — the local generation has no API price
//
// Caveat printed in output: chars/2.5 is an approximation; OpenRouter actual
// usage may differ ±20% depending on tokenizer.

async function estimate(target: string) {
  if (target === "md") {
    await estimateMd();
    return;
  }
  if (target !== "sessions") {
    console.error(`estimate: only "sessions" and "md" targets supported (got "${target}")`);
    process.exit(2);
  }

  const fullMode = process.argv.includes("--full");
  const policy = readSessionsPolicy();
  if (fullMode && policy.pinned) {
    throw new SessionsPolicyRefused("pinned-force-refused", "estimate --full prices a legacy --force rebuild, which a pinned data dir refuses");
  }
  const corpus = durableCorpusRoot();
  const allFiles = findSessionFiles();

  // INCREMENTAL: subtract files already in manifest with current mtime/size.
  // Use the same getStaleFiles logic indexSessions uses, so the estimate
  // reflects exactly what the next sync-sessions run would embed.
  let filesToEstimate: string[];
  let missingRowsToEstimate = 0;
  if (fullMode) {
    filesToEstimate = allFiles;
  } else {
    const manifest = loadSessionManifest();
    if (Object.keys(manifest.files).length === 0) {
      // No manifest yet → be conservative: estimate ALL files (next run baselines)
      filesToEstimate = allFiles;
    } else {
      // Need indexed set to call getStaleFiles. Read it once from the DB if
      // present; otherwise treat as empty (every file becomes "new").
      let indexed = new Set<string>();
      const sDbPath = getSessionsDbPath();
      if (fs.existsSync(sDbPath)) {
        const store = new VectorStore();
        await store.init();
        indexed = await store.getIndexedFilesStrict();
        await store.close();
      }
      const { newFiles, staleFiles, missingRowFiles } = getStaleFiles(allFiles, indexed, manifest);
      filesToEstimate = [...newFiles, ...staleFiles];
      missingRowsToEstimate = missingRowFiles.length;
    }
  }

  // Walk files, extract chunks, sum chars. Same extractor as indexSessions
  // so the chunk count matches what would be embedded.
  let totalChunks = 0;
  let totalChars = 0;
  let heldChunks = 0;
  let heldChars = 0;
  let conflictFiles = 0;
  // A profiled sessions generation splits to fit its window (embedding-profile.ts);
  // estimate under the same split so its chunk count is the one that would be sent.
  let estSplit: ReturnType<typeof embedSplitFor>;
  try {
    const p = createSessionProviderFromEnv();
    estSplit = p ? embedSplitFor(profileOfProvider(p)) : undefined;
  } catch {
    estSplit = undefined;
  }
  for (const f of filesToEstimate) {
    try {
      // Same per-policy extractor indexSessions sends from; legacy is unchanged.
      const { send: chunks, held } = await withEmbedSplit(estSplit, () => extractForPolicy(f, policy, corpus));
      totalChunks += chunks.length;
      for (const c of chunks) totalChars += c.text.length;
      heldChunks += held.length;
      for (const h of held) heldChars += h.chars;
    } catch (e) {
      // A file the real run would refuse is counted, not silently dropped.
      if (e instanceof SessionsPolicyRefused && e.code === "held-sanitize-conflict") conflictFiles++;
      // Otherwise skip unreadable files; mirrors indexer behavior of just counting
      // errors separately. Estimate is approximate by design.
    }
  }

  // chars / 2.5 — same heuristic VLLMProvider uses to populate _tokenEstimate.
  // Keeps the estimate consistent with stats once the actual rebuild runs.
  const tokens = Math.ceil(totalChars / 2.5);

  // The local generation has no API price; an explicit per-M price is still
  // honoured for an operator who wants to cost a different runtime.
  const pricePerM = parseFloat(process.env.ANDENKEN_SESSION_PRICE_PER_M_TOKENS ?? "0");
  const price = Number.isFinite(pricePerM) && pricePerM > 0 ? pricePerM : 0;
  const cost = (tokens / 1_000_000) * price;

  const header = fullMode ? "Sessions estimate (FULL REBUILD)" : "Sessions estimate (INCREMENTAL)";
  console.log(header);
  if (policy.pinned) console.log(`  policy: ${policy.selection} + S0 ${policy.s0} (pinned data dir)`);
  if (fullMode) {
    console.log(`  files: ${allFiles.length}`);
  } else {
    const skipped = allFiles.length - filesToEstimate.length;
    console.log(`  files to index: ${filesToEstimate.length}` + (skipped > 0 ? ` (${skipped} already indexed → skipped)` : ""));
  }
  if (missingRowsToEstimate > 0) console.log(`  missing rows (in files to index): ${missingRowsToEstimate} file(s) the manifest says have rows the DB does not hold`);
  console.log(`  chunks (estimated): ~${totalChunks}`);
  if (policy.pinned) console.log(`  S0-held (never sent, not priced): ${heldChunks} chunks, ${heldChars.toLocaleString()} chars`);
  if (conflictFiles > 0) {
    console.log(`  ⚠ held-sanitize-conflict: ${conflictFiles} file(s) would be refused (not priced; the run fails, their rows and manifest entries stay)`);
  }
  console.log(`  chars: ~${totalChars.toLocaleString()}`);
  console.log(`  estimated tokens: ~${tokens.toLocaleString()} (chars/2.5)`);
  console.log(`  configured price: $${price}/M tokens`);
  console.log(`  estimated cost: $${cost.toFixed(4)}`);
  console.log(`  ↳ caveat: chars/2.5 is rough; OpenRouter actual usage may differ ±20%`);
  console.log(`  ↳ no API call was made for this estimate`);
}

// --- MD Estimate (issue #8 / PR-md3, gpt-5.5 review #5) ---
//
// Runs md-chunker over the garden corpus, sums chars with CJK weighting,
// produces an API-0 cost estimate the operator can review before clearing
// the paid-remote gate. Default mode is INCREMENTAL (files that the next
// `index:md` would actually embed); pass `--full` for the whole corpus.
//
// Token model: chars/4 with CJK weighting via estimateStringChars. This
// matches the budget the chunker actually uses, so the estimate aligns
// with what gets sent to the embedding API.

async function estimateMd() {
  const fullMode = process.argv.includes("--full");
  const allFiles = findMdFiles();

  // Lazy-import md-chunker so we don't pull it into sessions paths.
  const { chunkMdFile, estimateStringChars } = await import("./md-chunker.js");

  let filesToEstimate: string[];
  // Breakdown surfaced under the headline (NEXT 2026-05-20: estimate:md must
  // explain WHY stale, not just how many). Zero for --full.
  const breakdown = {
    newFiles: 0,
    staleByMeta: 0,
    ghostZone: 0,
    suspectTotal: 0,
    suspectMatch: 0,
    suspectMismatch: 0,
    suspectMissingHash: 0,
  };
  if (fullMode) {
    filesToEstimate = allFiles;
  } else {
    const manifest = loadMdManifest();
    if (Object.keys(manifest.files).length === 0) {
      filesToEstimate = allFiles;
      breakdown.newFiles = allFiles.length;
    } else {
      let indexed = new Set<string>();
      const mDbPath = getMdDbPath();
      if (fs.existsSync(mDbPath)) {
        const store = new VectorStore(mDbPath);
        await store.init();
        indexed = await store.getIndexedFiles();
        await store.close();
      }
      const { newFiles, staleByMeta, suspectFiles, ghostZoneFiles } =
        getMdStaleFiles(allFiles, indexed, manifest);
      breakdown.newFiles = newFiles.length;
      breakdown.staleByMeta = staleByMeta.length;
      breakdown.ghostZone = ghostZoneFiles.length;
      breakdown.suspectTotal = suspectFiles.length;

      // Resolve suspects locally (chunker only — no API). estimate:md must
      // not mutate the on-disk manifest, so this is a pure dry-run probe.
      // Missing-hash counts as re-embed cost (matches indexMd policy).
      const suspectStale: string[] = [];
      for (const f of suspectFiles) {
        let chunks;
        try { chunks = chunkMdFile(f); } catch {
          suspectStale.push(f);
          breakdown.suspectMismatch++;
          continue;
        }
        const hash = computeMdPayloadHash(chunks);
        const outcome = classifySuspect(manifest.files[f]?.payloadHash, hash);
        if (outcome === "stale_hash_mismatch") {
          breakdown.suspectMismatch++;
          suspectStale.push(f);
        } else if (outcome === "stale_missing_hash") {
          breakdown.suspectMissingHash++;
          suspectStale.push(f);
        } else {
          breakdown.suspectMatch++;
        }
      }
      filesToEstimate = [...newFiles, ...staleByMeta, ...ghostZoneFiles, ...suspectStale];
    }
  }

  let totalChunks = 0;
  let totalChars = 0;
  let totalWeightedChars = 0;
  const byFolder: Record<string, { files: number; chunks: number; weightedChars: number }> = {};

  for (const f of filesToEstimate) {
    let chunks;
    try {
      chunks = chunkMdFile(f);
    } catch {
      continue;
    }
    if (!chunks.length) continue;
    totalChunks += chunks.length;
    const folder = chunks[0].folder;
    if (!byFolder[folder]) byFolder[folder] = { files: 0, chunks: 0, weightedChars: 0 };
    byFolder[folder].files++;
    byFolder[folder].chunks += chunks.length;
    // Cost is driven by what the embedding API receives, which is the
    // body-only `embeddingInput`. The FTS-side `text` is larger (Title +
    // Tags prefix) but never sent to the API, so it does not enter the
    // token sum here.
    for (const c of chunks) {
      totalChars += c.embeddingInput.length;
      const w = estimateStringChars(c.embeddingInput);
      totalWeightedChars += w;
      byFolder[folder].weightedChars += w;
    }
  }

  // CJK-aware token estimate: weightedChars / 4 ≈ tokens.
  const tokens = Math.ceil(totalWeightedChars / 4);

  const pricePerM = parseFloat(process.env.ANDENKEN_MD_PRICE_PER_M_TOKENS ?? "0");
  const price = Number.isFinite(pricePerM) && pricePerM > 0 ? pricePerM : 0;
  const cost = (tokens / 1_000_000) * price;

  const header = fullMode ? "MD estimate (FULL CORPUS)" : "MD estimate (INCREMENTAL)";
  console.log(header);
  if (fullMode) {
    console.log(`  files: ${allFiles.length}`);
  } else {
    const skipped = allFiles.length - filesToEstimate.length;
    console.log(`  files to index: ${filesToEstimate.length}` + (skipped > 0 ? ` (${skipped} already indexed → skipped)` : ""));
    console.log(
      `  ↳ breakdown: new=${breakdown.newFiles} | stale-by-meta=${breakdown.staleByMeta} | ghost-zone=${breakdown.ghostZone} | suspect=${breakdown.suspectTotal} (match=${breakdown.suspectMatch} missing-hash=${breakdown.suspectMissingHash} mismatch=${breakdown.suspectMismatch})`,
    );
    if (breakdown.suspectMissingHash > 0) {
      console.log(
        `  ↳ ${breakdown.suspectMissingHash} suspect files lack a prior payload-hash and will re-embed (conservative legacy migration). The next sync after this one records the hash and uses the cheap match path.`,
      );
    }
  }
  console.log(`  chunks (chunker output): ~${totalChunks.toLocaleString()}`);
  if (filesToEstimate.length > 0) {
    console.log(`  avg chunks/file: ${(totalChunks / filesToEstimate.length).toFixed(1)}`);
  }
  console.log(`  raw chars: ~${totalChars.toLocaleString()}`);
  console.log(`  CJK-weighted chars: ~${totalWeightedChars.toLocaleString()}`);
  console.log(`  estimated tokens: ~${tokens.toLocaleString()} (weighted-chars/4)`);
  console.log(`  configured price: $${price}/M tokens`);
  console.log(`  estimated cost: $${cost.toFixed(4)}`);
  console.log(`  by folder:`);
  for (const [folder, agg] of Object.entries(byFolder).sort()) {
    const t = Math.ceil(agg.weightedChars / 4);
    const c = (t / 1_000_000) * price;
    console.log(
      `    ${folder.padEnd(8)}: ${String(agg.files).padStart(4)} files | ${String(agg.chunks).padStart(6)} chunks | ~${t.toLocaleString().padStart(8)} tokens | $${c.toFixed(4)}`,
    );
  }
  console.log(`  ↳ token model: chars/4 with CJK weighting (estimateStringChars); OpenRouter actual usage may differ ±10%`);
  console.log(`  ↳ no API call was made for this estimate`);
}

// --- Sessions policy pin (session-policy.ts) ---
//
//   policy                     read-only: print the pin of ANDENKEN_DATA (or data/)
//                              as one JSON line; exit 2 when it is malformed/one-sided.
//   policy --pin --data <abs>  write the control-v1 pin into <abs> (manifest field,
//                              then session-policy.json) under that dir's writer lock.
//                              API 0. Refuses a dir that is already pinned, has no
//                              sessions.lance or no session-manifest.json.
async function sessionsPolicyCommand(argv: string[]) {
  if (argv.length === 0) {
    const dataDir = getDataDir();
    const p = readSessionsPolicy(dataDir);
    console.log(JSON.stringify({ dataDir, ...p }));
    return;
  }
  const i = argv.indexOf("--data");
  const dir = i >= 0 ? argv[i + 1] : undefined;
  if (argv[0] !== "--pin" || argv.length !== 3 || !dir || !path.isAbsolute(dir) || path.resolve(dir) !== dir) {
    throw new SessionsPolicyRefused("usage", "indexer.ts policy | indexer.ts policy --pin --data <absolute normalized dir>");
  }
  await withSessionsLock("policy --pin", async () => {
    pinSessionsPolicy(dir);
  }, { dataDir: dir });
  console.log(JSON.stringify({ dataDir: dir, ...readSessionsPolicy(dir) }));
}

// --- Main ---
//
// Guard against side-effect execution when this module is imported (e.g.
// from test.ts for stale-policy unit tests). Only run when invoked directly
// via `npx tsx indexer.ts <cmd>`.
const isDirectInvocation =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectInvocation) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const force = args.includes("--force");
  const dryRun = args.includes("--dry-run");
  // Every write to sessions.lance (or its manifests) holds the shared writer lock.
  const touchesSessions = (target: string) => target === "sessions" || target === "all";
  // Maintenance writers on sessions.lance read the pin and the authority under
  // the lock, before any mutation: a malformed / one-sided pin refuses (exit 2)
  // instead of being carried into a new table generation. Cleanup deletes
  // "orphan" rows whose source file is not on disk; under a pinned index (whose
  // corpus may live in an archive, not materialized) that is refused outright.
  // A cleanup --dry-run is read-only and does not pass through here.
  const sessionsMaintenanceGate = (op: "compact" | "cleanup") => {
    const policy = readSessionsPolicy();
    const notAuthority = indexAuthorityRefusal(`${op} sessions`);
    if (notAuthority) throw new Error(notAuthority);
    if (op === "cleanup" && policy.pinned) {
      throw new SessionsPolicyRefused(
        "pinned-cleanup-unsupported",
        "cleanup removes rows whose source file is absent; on a pinned index that is not decided here (no archive form / lease). Use cleanup sessions --dry-run to read",
      );
    }
  };

  try {
  switch (cmd) {
    case "sessions":
      // Archive-mode corpus: custody (inherited FD) first, then the writer lock.
      assertCorpusCustody("index:sessions");
      await withSessionsLock("index:sessions", () => indexSessions(force));
      break;
    case "md":
      await indexMd(force);
      break;
    case "durable":
      if (dryRun) await indexDurable(true, args.includes("--json"));
      else {
        assertCorpusCustody("index:durable");
        await withSessionsLock("index:durable", () => indexDurable(false, args.includes("--json")));
      }
      break;
    case "org":
      throw new Error("org indexing is retired");
    case "compact":
      if (args[1] && !["all", "sessions", "md", "openclaw"].includes(args[1])) throw new Error("compact: invalid target");
      if (args[1] === "openclaw") {
        // Our own harvest store: the authority writes it, under the harvest lock
        // that import, prune, FTS bootstrap and publish take (openclaw-lock.ts).
        const notAuthority = indexAuthorityRefusal("compact openclaw");
        if (notAuthority) throw new Error(notAuthority);
        assertOpenclawWriteLock("compact openclaw", "compact openclaw");
        await compact("openclaw");
      }
      else if (touchesSessions(args[1] ?? "all")) {
        await withSessionsLock(`compact ${args[1] ?? "all"}`, () => {
          sessionsMaintenanceGate("compact");
          return compact(args[1] ?? "all");
        });
      }
      else await compact(args[1] ?? "all");
      break;
    case "cleanup":
      if (!args[1] || !["sessions", "md", "all"].includes(args[1])) throw new Error("cleanup: explicit sessions, md or all target required");
      if (touchesSessions(args[1]) && !dryRun) {
        await withSessionsLock(`cleanup ${args[1]}`, () => {
          sessionsMaintenanceGate("cleanup");
          return cleanup(args[1]);
        });
      }
      else await cleanup(args[1]);
      break;
    case "verify": {
      const rest = args.slice(2);
      const unknownFlags = rest.filter((a) => a !== "--require-fts" && a !== "--db-only");
      if (unknownFlags.length > 0) {
        console.error(`verify: unknown argument ${unknownFlags.join(" ")}`);
        process.exit(2);
      }
      await verify(args[1] ?? "all", { requireFts: rest.includes("--require-fts"), dbOnly: rest.includes("--db-only") });
      break;
    }
    case "status":
      await status();
      break;
    case "estimate":
      await estimate(args[1] ?? "sessions");
      break;
    case "policy":
      await sessionsPolicyCommand(args.slice(1));
      break;
    default:
      console.log("Usage: npx tsx indexer.ts <sessions|md|org|compact|cleanup|verify|status|estimate> [...]");
      console.log("  INDEX_CONCURRENCY=2 npx tsx indexer.ts md --force");
      console.log("  npx tsx indexer.ts compact md      # defragment DB");
      console.log("  npx tsx indexer.ts cleanup md      # dedup + orphan + manifest repair + compact");
      console.log("  npx tsx indexer.ts cleanup org --dry-run");
      console.log("  npx tsx indexer.ts verify all      # post-indexing integrity check (sessions + md)");
      console.log("  npx tsx indexer.ts status [--json] # status; --json emits machine-readable schema");
      console.log("  npx tsx indexer.ts estimate md     # API-0 dry-run cost estimate");
  }
  } catch (err) {
    if (err instanceof SessionsLockRefused || err instanceof CorpusCustodyRefused || err instanceof OpenclawLockRefused) {
      console.error(`REFUSED ${err.message}`);
      process.exit(err.exitCode);
    }
    if (err instanceof SessionsPolicyRefused) {
      console.error(`REFUSED ${err.message}`);
      process.exit(2);
    }
    throw err;
  }
}
