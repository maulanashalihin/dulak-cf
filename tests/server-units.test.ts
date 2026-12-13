/**
 * Unit tests for small server modules:
 * url (path-only hardening), compress (Web gzip middleware), rate-limit
 * (path filter + per-IP buckets), tus-protocol (metadata/checksum/id),
 * crypto (random, sha256, base64, PBKDF2), avatar sniffing, and config.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { safeUrl } from "../src/server/url";
import { compress } from "../src/server/compress";
import { rateLimit } from "../src/server/rate-limit";
import {
	generateUploadId,
	parseMetadata,
	verifyChecksum,
} from "../src/server/tus-protocol";
import {
	base64ToBytes,
	base64UrlToBytes,
	bytesToBase64,
	bytesToBase64Url,
	hashPassword,
	isLegacyPasswordHash,
	randomHex,
	sha256Hex,
	verifyPassword,
} from "../src/server/crypto";
import { sniffImageType } from "../src/server/routes/profile.routes";
import { getConfig } from "../src/server/config";

beforeAll(async () => {
	// No app/db import here — leaf modules only. Env is still set first
	// so any transitive config read stays deterministic.
	process.env.APP_URL = "http://localhost:3000";
});

async function gunzipped(res: Response): Promise<string> {
	const stream = new DecompressionStream("gzip");
	const writer = stream.writable.getWriter();
	void writer.write(new Uint8Array(await res.arrayBuffer())).then(() => writer.close());
	const chunks: Uint8Array[] = [];
	for await (const chunk of stream.readable) chunks.push(chunk);
	const total = chunks.reduce((n, c) => n + c.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return new TextDecoder().decode(out);
}

describe("safeUrl", () => {
	it("parses absolute URLs as-is", () => {
		const url = safeUrl("http://localhost:3000/uploads/x?y=1");
		expect(url.pathname).toBe("/uploads/x");
		expect(url.host).toBe("localhost:3000");
	});

	it("preserves the pathname of path-only URLs (missing Host header)", () => {
		const url = safeUrl("/uploads/x");
		expect(url.pathname).toBe("/uploads/x");
	});

	it("falls back to / for unparseable input", () => {
		expect(safeUrl("http://[invalid").pathname).toBe("/");
	});
});

describe("compress", () => {
	const bigHtml = `<html><body>${"x".repeat(3000)}</body></html>`;
	const bigJs = `"use strict";${"y".repeat(3000)}`;
	const bigJson = JSON.stringify({ data: "z".repeat(3000) });

	function buildApp(body: string, contentType: string): Hono {
		const app = new Hono();
		app.use(compress());
		app.get("/page", (c) =>
			c.body(body, 200, { "content-type": contentType }),
		);
		app.get("/assets/app.js", (c) =>
			c.body(body, 200, { "content-type": contentType }),
		);
		return app;
	}

	it("gzips large HTML when the client accepts it", async () => {
		const res = await buildApp(bigHtml, "text/html").request("/page", {
			headers: { "accept-encoding": "gzip" },
		});
		expect(res.headers.get("content-encoding")).toBe("gzip");
		expect(await gunzipped(res)).toBe(bigHtml);
	});

	it("gzips large /assets/* bundles regardless of content type", async () => {
		const res = await buildApp(bigJs, "text/javascript").request(
			"/assets/app.js",
			{ headers: { "accept-encoding": "gzip" } },
		);
		expect(res.headers.get("content-encoding")).toBe("gzip");
		expect(await gunzipped(res)).toBe(bigJs);
	});

	it("leaves small bodies untouched", async () => {
		const res = await buildApp("<p>hi</p>", "text/html").request("/page", {
			headers: { "accept-encoding": "gzip" },
		});
		expect(res.headers.get("content-encoding")).toBeNull();
		expect(await res.text()).toBe("<p>hi</p>");
	});

	it("leaves JSON outside /assets/* untouched", async () => {
		const res = await buildApp(bigJson, "application/json").request(
			"/page",
			{ headers: { "accept-encoding": "gzip" } },
		);
		expect(res.headers.get("content-encoding")).toBeNull();
		expect(await res.text()).toBe(bigJson);
	});

	it("leaves responses untouched without accept-encoding", async () => {
		const res = await buildApp(bigHtml, "text/html").request("/page");
		expect(res.headers.get("content-encoding")).toBeNull();
	});

	it("skips already-encoded responses", async () => {
		const app = new Hono();
		app.use(compress());
		app.get("/page", (c) =>
			c.body(bigHtml, 200, {
				"content-type": "text/html",
				"content-encoding": "br",
			}),
		);
		const res = await app.request("/page", {
			headers: { "accept-encoding": "gzip" },
		});
		expect(res.headers.get("content-encoding")).toBe("br");
	});
});

describe("rateLimit paths filter", () => {
	function buildApp(): Hono {
		const app = new Hono();
		app.use(rateLimit({ max: 2, windowSeconds: 60, paths: ["/login"] }));
		app.get("/login", (c) => c.text("ok"));
		app.get("/other", (c) => c.text("ok"));
		return app;
	}

	it("does not count paths outside the filter", async () => {
		const app = buildApp();
		for (let i = 0; i < 5; i++) {
			expect((await app.request("/other")).status).toBe(200);
		}
	});

	it("returns 429 with retry-after after exceeding max", async () => {
		const app = buildApp();
		const headers = { "x-forwarded-for": "cov-test-429" };
		expect((await app.request("/login", { headers })).status).toBe(200);
		expect((await app.request("/login", { headers })).status).toBe(200);
		const limited = await app.request("/login", { headers });
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).not.toBeNull();
	});

	it("tracks buckets per client IP", async () => {
		const app = buildApp();
		expect(
			(await app.request("/login", { headers: { "x-forwarded-for": "ip-a" } }))
				.status,
		).toBe(200);
		expect(
			(await app.request("/login", { headers: { "x-forwarded-for": "ip-b" } }))
				.status,
		).toBe(200);
	});
});

describe("tus-protocol", () => {
	it("parses Upload-Metadata pairs (base64 values)", () => {
		const raw = `filename ${btoa("hello.txt")},filetype ${btoa("text/plain")},empty`;
		expect(parseMetadata(raw)).toEqual({
			filename: "hello.txt",
			filetype: "text/plain",
			empty: "",
		});
		expect(parseMetadata(null)).toEqual({});
	});

	it("generates unique 22-char url-safe ids", () => {
		const a = generateUploadId();
		const b = generateUploadId();
		expect(a).toHaveLength(22);
		expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(a).not.toBe(b);
	});

	it("verifies sha1/sha256 checksums, rejects bad or md5 ones", async () => {
		const data = new Uint8Array([1, 2, 3, 4, 5]);
		const sha1 = new Uint8Array(await crypto.subtle.digest("SHA-1", data as BufferSource));
		const good = btoa(String.fromCharCode(...sha1));
		expect(await verifyChecksum(`sha1 ${good}`, data)).toBe(true);
		expect(await verifyChecksum("sha1 aGVsbG8=", data)).toBe(false);
		expect(await verifyChecksum("md5 dGVzdA==", data)).toBe(false);
		expect(await verifyChecksum(null, data)).toBe(true);
	});
});

describe("crypto", () => {
	it("randomHex returns lowercase hex of the right length", () => {
		const h = randomHex(16);
		expect(h).toMatch(/^[0-9a-f]{32}$/);
		expect(randomHex(16)).not.toBe(randomHex(16));
	});

	it("sha256Hex matches the known vector", async () => {
		expect(await sha256Hex("abc")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	});

	it("base64 helpers round-trip bytes", () => {
		const bytes = new Uint8Array([0, 1, 2, 250, 255]);
		expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
		const url = bytesToBase64Url(bytes);
		expect(url).not.toContain("+");
		expect(url).not.toContain("/");
		expect(url).not.toContain("=");
		expect(base64UrlToBytes(url)).toEqual(bytes);
	});

	it("hashes and verifies passwords (PBKDF2), rejects wrong ones", async () => {
		const hash = await hashPassword("password123");
		expect(hash.startsWith("pbkdf2-sha256$")).toBe(true);
		expect(await verifyPassword("password123", hash)).toBe(true);
		expect(await verifyPassword("wrong", hash)).toBe(false);
		expect(await verifyPassword("password123", "garbage")).toBe(false);
		expect(isLegacyPasswordHash(hash)).toBe(false);
		expect(isLegacyPasswordHash("$argon2id$v=19$m=19456,t=2,p=1$abc$def")).toBe(true);
	});
});

describe("sniffImageType", () => {
	const png = Uint8Array.from(atob(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	), (ch) => ch.charCodeAt(0));
	it("detects png/jpeg/gif/webp magic, rejects garbage", () => {
		expect(sniffImageType(png)).toBe("image/png");
		expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
		expect(sniffImageType(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe("image/gif");
		expect(
			sniffImageType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
		).toBe("image/webp");
		expect(sniffImageType(new Uint8Array([1, 2, 3]))).toBeNull();
	});
});

describe("getConfig", () => {
	it("resolves defaults and explicit env", () => {
		const cfg = getConfig({ APP_URL: "https://example.com/", SSR: "false" });
		expect(cfg.appUrl).toBe("https://example.com");
		expect(cfg.ssr).toBe(false);
		expect(cfg.mail.driver).toBe("log");
	});

	it("throws on a half-configured Google pair", () => {
		expect(() => getConfig({ GOOGLE_CLIENT_ID: "x" })).toThrow(/GOOGLE_CLIENT_ID/);
	});
});
