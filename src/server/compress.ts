/**
 * gzip compression middleware — scoped to static assets and SSR HTML only.
 *
 * JSON/API responses are deliberately NOT compressed: they are small in this
 * app (< 1KB Inertia payloads), and transforming parsed-data responses is
 * where body-consumption/encoding bugs bite.
 *
 * Uses the Web `CompressionStream("gzip")` API — native in Cloudflare
 * Workers, Bun, and Node 18+. Replaces the old `node:zlib` implementation,
 * which does not exist on Workers. Callers should still prefer
 * `hono/compress` for generic use; this middleware keeps the app's
 * path-scoping (assets + HTML only) and size threshold.
 *
 * Skips HEAD, bodiless/204/206/304, already-encoded responses, and bodies
 * below the threshold; sets Vary: Accept-Encoding.
 */
import type { Context, Next } from "hono";
import type { AppEnv } from "./inertia-middleware";

const THRESHOLD_BYTES = 1024;
const IS_HTML = /^text\/html/;

/** True when the client's Accept-Encoding includes gzip (or *). */
function acceptsGzip(header: string | undefined): boolean {
	const tokens = (header ?? "")
		.toLowerCase()
		.split(",")
		.map((t) => t.trim());
	const gzip = tokens.find((t) => t.startsWith("gzip"));
	if (gzip) return !gzip.includes("q=0");
	return tokens.some((t) => t === "*" || t.startsWith("*;"));
}

async function gzipBytes(input: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
	const stream = new CompressionStream("gzip");
	const writer = stream.writable.getWriter();
	await writer.write(input);
	await writer.close();
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	for await (const chunk of stream.readable) chunks.push(chunk as Uint8Array<ArrayBuffer>);
	const total = chunks.reduce((n, c) => n + c.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

export const compress = () => async (c: Context<AppEnv>, next: Next) => {
	await next();
	const res = c.res;
	if (res.body === null) return;
	if (res.status === 204 || res.status === 206 || res.status === 304) return;
	if (res.headers.has("content-encoding")) return;
	if (c.req.method === "HEAD") return;
	const type = res.headers.get("content-type") ?? "";
	// Only /assets/* (js/css/map bundles) and SSR HTML are compressed —
	// API/JSON responses pass through untouched.
	if (!c.req.path.startsWith("/assets/") && !IS_HTML.test(type)) return;
	// Uploaded bytes have attacker-declared content-types; never transform.
	if (c.req.path.startsWith("/uploads/")) return;
	if (!acceptsGzip(c.req.header("accept-encoding"))) return;

	const buf = new Uint8Array(await res.arrayBuffer());
	// Reading the body CONSUMES it — every path below must rebuild the
	// response from `buf`, or the client gets a 200 with an empty body.
	if (buf.byteLength < THRESHOLD_BYTES) {
		c.res = new Response(buf, res);
		return;
	}
	const compressed = await gzipBytes(buf);
	if (compressed.byteLength >= buf.byteLength) {
		// not worth it
		c.res = new Response(buf, res);
		return;
	}

	const vary = res.headers.get("vary");
	if (vary && !/\baccept-encoding\b/i.test(vary)) {
		res.headers.set("vary", `${vary}, Accept-Encoding`);
	} else if (!vary) {
		res.headers.set("vary", "Accept-Encoding");
	}
	res.headers.set("content-encoding", "gzip");
	res.headers.delete("content-length");
	c.res = new Response(compressed, res);
};
