import { createHash } from "node:crypto";
import {
	getProfile, HOSTED_QUERY_PROFILE_ID, profileFingerprint, readStoreStamp, validateEmbeddingResponse,
	type EmbeddingProfile,
} from "./embedding-profile.js";

export type QueryAxis = "SESSION" | "MD";
export interface QueryEncoder {
	readonly dimensions: number;
	readonly profile?: EmbeddingProfile;
	embedQuery(query: string): Promise<number[]>;
}

export const LOCAL_QUERY_PROFILE = getProfile("ollama-bge-m3-1024")!;
export function assertLocalReadStamp(db: string): void {
	const stamp = readStoreStamp(db);
	if (stamp.state !== "ok" || stamp.stamp.fingerprint !== profileFingerprint(LOCAL_QUERY_PROFILE) || stamp.stamp.dimensions !== LOCAL_QUERY_PROFILE.dimensions) {
		throw new Error("db-only-local-store-stamp-required");
	}
}

export function dbOnly(env = process.env): boolean {
	return env.ANDENKEN_DB_ONLY === "1";
}

/** A closed, per-axis allowlist of exact public queries. No document API or retry. */
export function hostedQueryFromEnv(axis: QueryAxis, env = process.env, fetcher = fetch): QueryEncoder | null {
	const prefix = `ANDENKEN_${axis}_QUERY_`;
	const read = (k: string) => env[prefix + k];
	const selected = read("PROFILE");
	if (selected === undefined) return null;
	if (selected !== HOSTED_QUERY_PROFILE_ID || env.ANDENKEN_ENV_MODE !== "process-only" || !dbOnly(env)) {
		throw new Error("hosted-query-config-refused");
	}
	const profile = getProfile(selected)!;
	const key = read("API_KEY");
	const hashes = read("PUBLIC_SHA256")?.split(",") ?? [];
	if (!key || /[\s\x00-\x1f\x7f]/.test(key) || !hashes.length || hashes.length > 1000 || hashes.some((h) => !/^[0-9a-f]{64}$/.test(h))) {
		throw new Error("hosted-query-config-refused");
	}
	const allowed = new Set(hashes);
	return Object.freeze({
		profile, dimensions: profile.dimensions,
		async embedQuery(query: string): Promise<number[]> {
			if (!query || [...query.normalize("NFKC")].length > 2045 || !allowed.has(createHash("sha256").update(query).digest("hex"))) {
				throw new Error("hosted-query-not-approved-public-text");
			}
			try {
				const reply = await fetcher(profile.endpoint!, {
					method: "POST", redirect: "error", signal: AbortSignal.timeout(profile.timeoutMs),
					headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
					body: JSON.stringify({ model: profile.model, input: query, encoding_format: "float" }),
				});
				if (!reply.ok) throw new Error("http");
				const body = await reply.json();
				// OpenRouter echoed this exact vendor spelling for a request to baai/bge-m3.
				// Do not case-fold arbitrary model IDs or change the request fingerprint.
				const model = body?.model;
				if (model !== profile.model && model !== "BAAI/bge-m3") throw new Error("model");
				return validateEmbeddingResponse(body, 1, profile.dimensions, model)[0];
			} catch {
				throw new Error("hosted-query-request-refused");
			}
		},
	});
}
