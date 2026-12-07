import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertLocalReadStamp, hostedQueryFromEnv, LOCAL_QUERY_PROFILE } from "./hosted-query.ts";
import { decideStoreAccess, getProfile, HOSTED_QUERY_PROFILE_ID, profileFingerprint, writerRefusal, writeAttestation, writeStoreStamp } from "./embedding-profile.ts";
import { VectorStore } from "./store.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "andenken-hosted-query-"));
const query = "public garden fixture";
const digest = createHash("sha256").update(query).digest("hex");
const H = getProfile(HOSTED_QUERY_PROFILE_ID)!;
const env = { PATH: process.env.PATH, HOME: root, ANDENKEN_ENV_MODE: "process-only", ANDENKEN_DB_ONLY: "1", ANDENKEN_DATA: root,
	ANDENKEN_SESSION_QUERY_PROFILE: H.id, ANDENKEN_SESSION_QUERY_PUBLIC_SHA256: digest, ANDENKEN_SESSION_QUERY_API_KEY: "fixture-key",
	ANDENKEN_MD_QUERY_PROFILE: H.id, ANDENKEN_MD_QUERY_PUBLIC_SHA256: digest, ANDENKEN_MD_QUERY_API_KEY: "fixture-key",
};
const v = Array(1024).fill(0); v[0] = 1;
const dbs = ["sessions", "md"].map((axis) => path.join(root, axis + ".lance"));
try {
	assert.notEqual(profileFingerprint(H), profileFingerprint(getProfile("openrouter-bge-m3-1024")!));
	assert.equal(hostedQueryFromEnv("SESSION", {}), null);
	assert.throws(() => hostedQueryFromEnv("SESSION", { ...env, ANDENKEN_DB_ONLY: "0" }), /config-refused/);
	assert.throws(() => hostedQueryFromEnv("SESSION", { ...env, ANDENKEN_SESSION_QUERY_PROFILE: "openrouter-bge-m3-1024" }), /config-refused/);
	assert.equal(writerRefusal({ profile: H }), "query-profile-write-refused");
	assert.throws(() => writeStoreStamp(root, H, 0), /query-profile-write-refused/);
	assert.equal(decideStoreAccess(root, H, 0, 1024, "query").ok, false);
	assert.throws(() => assertLocalReadStamp(root), /local-store-stamp-required/);
	let requests = 0;
	const adapter = hostedQueryFromEnv("SESSION", env, async () => { requests++; return Response.json({ model: "wrong", data: [{ index: 0, embedding: v }] }); })!;
	assert.equal("embedDocumentBatch" in adapter, false);
	await assert.rejects(adapter.embedQuery("private marker"), /not-approved-public-text/);
	assert.equal(requests, 0);
	await assert.rejects(adapter.embedQuery(query), /request-refused/);
	assert.equal(requests, 1);
	const response = (model: unknown, embedding = v) => hostedQueryFromEnv("SESSION", env, async () =>
		Response.json({ model, data: [{ index: 0, embedding }] }))!.embedQuery(query);
	assert.deepEqual(await response("BAAI/bge-m3"), v, "observed OpenRouter model spelling");
	for (const wrong of [undefined, "", "Baai/bge-m3", "BAAI/BGE-M3", "other/bge-m3", "BAAI/bge-m3-v2"]) {
		await assert.rejects(response(wrong), /hosted-query-request-refused/);
	}
	for (const invalid of [[], [1], Array(1024).fill(0)]) {
		await assert.rejects(response("BAAI/bge-m3", invalid), /hosted-query-request-refused/);
	}

	const preload = path.join(root, "network-stub.mjs");
	fs.writeFileSync(preload, `globalThis.fetch = async (url, opts) => {
		process.stderr.write('wire-attempt\\n');
		const b = JSON.parse(opts.body);
		if (url !== ${JSON.stringify(H.endpoint)} || opts.redirect !== 'error' || opts.headers.Authorization !== 'Bearer fixture-key' || JSON.stringify(b) !== ${JSON.stringify(JSON.stringify({ model: H.model, input: query, encoding_format: "float" }))}) throw Error('unexpected request');
		return Response.json({ model: ${JSON.stringify(H.model)}, data: [{index:0, embedding:${JSON.stringify(v)}}] });
	};`);
	const cli = (script: string, ...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "--import", preload, script, ...args], { env, encoding: "utf8" });
	const verify = (axis: string, ...args: string[]) => cli("indexer.ts", "verify", axis, ...args);
	const find = (axis: string, q = query, ...args: string[]) => cli("cli.ts", `search-${axis}`, q, ...args);
	for (const [i, db] of dbs.entries()) {
		const store = new VectorStore(db, 1024, { profile: LOCAL_QUERY_PROFILE });
		await store.init();
		await store.ensureTable();
		await store.addChunksRaw([{ id: "r1", text: query, vector: v, sessionFile: path.join(root, "unreplicated.md"), project: "fixture", lineNumber: 1, timestamp: "2026-12-01T00:00:00Z", role: "user", source: "pi", metadata: {} }]);
		await store.createFtsIndex();
		await store.close();
		const axis = i === 0 ? "sessions" : "md";
		const noAttest = find(axis);
		assert.notEqual(noAttest.status, 0);
		assert.match(noAttest.stderr, /query-generation-not-attested/);
		assert.doesNotMatch(noAttest.stderr, /wire-attempt/);
		const dbCheck = verify(axis, "--db-only");
		assert.equal(dbCheck.status, 0, dbCheck.stderr + dbCheck.stdout);
		assert.match(dbCheck.stdout, /source paths not checked/);
		assert.doesNotMatch(dbCheck.stderr, /wire-attempt/);
		assert.notEqual(verify(axis).status, 0);
		writeAttestation(db, H, ["synthetic-fixture"], "fixture-operator");
		const denied = find(axis, "private marker");
		assert.notEqual(denied.status, 0);
		assert.doesNotMatch(denied.stderr, /wire-attempt|private marker|fixture-key/);
		const allowed = find(axis);
		assert.equal(allowed.status, 0, allowed.stderr);
		assert.equal((allowed.stderr.match(/wire-attempt/g) ?? []).length, 1);
		assert.equal(JSON.parse(allowed.stdout).count, 1);
	}
	const recent = find("sessions", "local-only recent", "--mode", "recent");
	assert.equal(recent.status, 0, recent.stderr);
	assert.equal(JSON.parse(recent.stdout).count, 1);
	assert.doesNotMatch(recent.stderr, /wire-attempt/);
	const excerpt = find("sessions", query, "--with-excerpt");
	assert.notEqual(excerpt.status, 0);
	assert.match(excerpt.stderr, /db-only-excerpt-unavailable/);
	assert.doesNotMatch(excerpt.stderr, /wire-attempt/);
	const piProbe = `
		import assert from 'node:assert/strict';
		import install from './index.ts';
		const tools = new Map();
		install({ on() {}, registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {} });
		await tools.get('session_search').execute('fixture', { query: ${JSON.stringify(query)} });
		await tools.get('knowledge_search').execute('fixture', { query: ${JSON.stringify(query)} });
		await tools.get('session_search').execute('fixture', { query: '', mode: 'recent' });
		await assert.rejects(tools.get('session_search').execute('fixture', { query: 'private marker' }), /not-approved-public-text/);
		await assert.rejects(tools.get('session_search').execute('fixture', { query: '', mode: 'recent', withExcerpt: true }), /db-only-excerpt-unavailable/);
	`;
	const pi = cli("--input-type=module", "-e", piProbe);
	assert.equal(pi.status, 0, pi.stderr + pi.stdout);
	assert.equal((pi.stderr.match(/wire-attempt/g) ?? []).length, 2);
	assert.equal(fs.existsSync(path.join(root, "recalls.jsonl")), false);
	console.log("hosted query-only CLI/Pi, strict/DB-only separation, and API-0 recent: PASS");
} finally { fs.rmSync(root, { recursive: true, force: true }); }
