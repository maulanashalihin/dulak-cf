/**
 * Structured request logging (JSON lines) + correlation id.
 *
 * Each log line is a JSON object written to stdout — parseable by Loki,
 * ELK, Cloudflare Workers Logs, or any aggregator. Workers isolates have
 * no file descriptors (`node:fs` `writeSync`), no `process.on("exit")`,
 * and must not keep timers alive, so the old batched/buffered design is
 * replaced by a direct `console.log` per request (Workers routes stdout
 * to its observability pipeline; under Bun/Node it is the same stream
 * as before).
 *
 * /health, /metrics, and /assets/* still get the x-request-id header but
 * produce no log line (infrastructure noise, not user traffic).
 */
import type { Context, Next } from "hono";
import type { AppEnv } from "./inertia-middleware";
import { randomHex } from "./crypto";

const SILENT_PATHS = [/^\/health$/, /^\/metrics$/, /^\/assets\//];

export const requestLogger = async (c: Context<AppEnv>, next: Next) => {
	const requestId = randomHex(6);
	const start = performance.now();
	const pathname = c.req.path;
	const method = c.req.method;
	c.set("requestId", requestId);

	const result = await next();

	const durationMs = Number((performance.now() - start).toFixed(1));
	c.res.headers.set("x-request-id", requestId);
	if (!SILENT_PATHS.some((re) => re.test(pathname))) {
		console.log(
			JSON.stringify({
				ts: new Date().toISOString(),
				level: c.res.status >= 500 ? "error" : c.res.status >= 400 ? "warn" : "info",
				requestId,
				method,
				path: pathname,
				status: c.res.status,
				durationMs,
			}),
		);
	}
	return result;
};

export function logError(c: Context<AppEnv>, error: unknown): void {
	const pathname = c.req.path;
	const requestId = c.get("requestId") || "-";
	console.error(
		JSON.stringify({
			ts: new Date().toISOString(),
			level: "error",
			requestId,
			method: c.req.method,
			path: pathname,
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
		}),
	);
}
