/**
 * Fixed-window rate limiter — Cloudflare Workers compatible.
 *
 * Two layers: a global limiter in app.ts (DDoS baseline, excludes /health
 * and /assets/*) and a stricter one on auth routes (brute-force protection).
 * Hono middleware MUST call `next()` to continue the chain.
 *
 * Storage: per-isolate in-memory buckets by default. On Workers an isolate
 * is not the whole fleet, so this is a best-effort baseline — for strict
 * global enforcement either bind a KV namespace (`RATE_LIMIT_KV`, sliding
 * counters with TTL) or use Cloudflare's Rate Limiting rules in front of
 * the Worker. When the binding is present the limiter uses it; otherwise
 * it falls back to memory (same semantics, same 429 + retry-after shape).
 *
 * Client key: X-Forwarded-For first entry, else `cf-connecting-ip`
 * (Cloudflare), else "local". Trust X-Forwarded-For only behind a proxy
 * that sets it.
 */
import type { KVNamespace } from "@cloudflare/workers-types";
import type { Context, Next } from "hono";
import type { AppEnv } from "./inertia-middleware";

export interface RateLimitOptions {
	max: number;
	windowSeconds: number;
	/**
	 * When set, only paths in this list are counted/enforced. Required for
	 * limiters mounted on Hono sub-apps: `app.route("/", subApp)` runs the
	 * sub-app's `app.use()` middleware for EVERY path under the mount point,
	 * so without a path filter an "auth" limiter also throttles unrelated
	 * pages (/, /dashboard, …).
	 */
	paths?: string[];
}

interface Bucket {
	count: number;
	resetAt: number;
}

const MAX_BUCKETS = 10_000;

function clientKey(c: Context<AppEnv>): string {
	const forwarded = c.req.header("x-forwarded-for");
	if (forwarded) return forwarded.split(",")[0]!.trim();
	return c.req.header("cf-connecting-ip")?.trim() || "local";
}

const memoryBuckets = new Map<string, Bucket>();

async function memoryCheck(key: string, max: number, windowSeconds: number): Promise<{ limited: boolean; retryAfter: number }> {
	const now = Date.now();
	if (memoryBuckets.size > MAX_BUCKETS) {
		for (const [k, bucket] of memoryBuckets) {
			if (bucket.resetAt <= now) memoryBuckets.delete(k);
		}
	}
	const bucket = memoryBuckets.get(key);
	if (!bucket || bucket.resetAt <= now) {
		memoryBuckets.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
		return { limited: false, retryAfter: 0 };
	}
	bucket.count += 1;
	if (bucket.count > max) {
		return { limited: true, retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
	}
	return { limited: false, retryAfter: 0 };
}

async function kvCheck(kv: KVNamespace, key: string, max: number, windowSeconds: number): Promise<{ limited: boolean; retryAfter: number }> {
	const now = Date.now();
	const kvKey = `rl:${key}`;
	const raw = await kv.get<{ count: number; resetAt: number }>(kvKey, "json");
	if (!raw || raw.resetAt <= now) {
		const resetAt = now + windowSeconds * 1000;
		await kv.put(kvKey, JSON.stringify({ count: 1, resetAt }), { expirationTtl: windowSeconds + 1 });
		return { limited: false, retryAfter: 0 };
	}
	const count = raw.count + 1;
	// Preserve the original window: TTL covers the remainder + 1s slack.
	const ttl = Math.max(1, Math.ceil((raw.resetAt - now) / 1000) + 1);
	await kv.put(kvKey, JSON.stringify({ count, resetAt: raw.resetAt }), { expirationTtl: ttl });
	if (count > max) {
		return { limited: true, retryAfter: Math.max(1, Math.ceil((raw.resetAt - now) / 1000)) };
	}
	return { limited: false, retryAfter: 0 };
}

export function rateLimit(opts: RateLimitOptions) {
	return async (c: Context<AppEnv>, next: Next) => {
		// Path filter — only enforce for the configured paths.
		if (opts.paths) {
			const pathname = c.req.path;
			if (!opts.paths.includes(pathname)) return next();
		}
		const key = `${c.req.path}:${clientKey(c)}`;
		const kv = c.env?.RATE_LIMIT_KV;
		const verdict = kv
			? await kvCheck(kv, key, opts.max, opts.windowSeconds)
			: await memoryCheck(key, opts.max, opts.windowSeconds);
		if (verdict.limited) {
			return new Response("Too many attempts. Please try again later.", {
				status: 429,
				headers: { "retry-after": String(verdict.retryAfter) },
			});
		}
		return next();
	};
}
