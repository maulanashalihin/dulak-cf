/**
 * Upload routes at /uploads — tus protocol endpoints with inline handlers.
 * Implements the `X-HTTP-Method-Override` hook (spec-required) so clients in
 * environments that lack PATCH/DELETE can still drive the protocol.
 *
 * Workers notes:
 *  - Upload bytes live in R2 (`c.env.UPLOADS`) in production, or the
 *    in-memory store (tests, local dev). The DB row's `path` column holds
 *    the storage key — never a filesystem path (Workers have no disk).
 *  - Expiration is enforced lazily: touching an expired upload (HEAD/PATCH/
 *    GET/DELETE) removes it and answers 404. `sweepExpired` is exported for
 *    an optional cron trigger (`wrangler.jsonc` `[triggers]`) or local sweep.
 *
 * Hono notes:
 *  - HEAD requests are auto-converted to GET (body stripped, headers kept)
 *    while `c.req.method` still reports "HEAD", so the dispatch below takes
 *    the HEAD branch correctly for both real HEAD and method-override.
 *  - The handler bodies are framework-agnostic (Request/Response); only the
 *    route definitions bind them to Hono.
 *
 * Auth is enforced inside the handlers (session cookie). The CSRF Origin
 * check in security.ts applies to same-origin Inertia clients (which pass
 * naturally); cross-origin tus clients would need a separate token scheme
 * (out of scope for the MVP).
 */
import { Hono } from "hono";
import { resolveUser } from "../auth";
import { getConfig } from "../config";
import type { Db } from "../db";
import type { AppEnv } from "../inertia-middleware";
import type { ByteStorage } from "../storage";
import {
	H,
	OFFSET_CONTENT_TYPE,
	SUPPORTED_EXTENSIONS,
	SUPPORTED_VERSIONS,
	TUS_VERSION,
	checkVersion,
	generateUploadId,
	parseMetadata,
	verifyChecksum,
} from "../tus-protocol";

const UPLOAD_PREFIX = "/uploads/";

interface Ctx {
	db: Db;
	storage: ByteStorage;
	maxSize: number;
	expirationSeconds: number;
}

/** Resolve the session cookie from a Request and return the user id (or null). */
async function userIdFromRequest(db: Db, req: Request): Promise<number | null> {
	const raw = req.headers.get("cookie") ?? "";
	const match = raw.match(/(?:^|;\s*)session=([^;]+)/);
	if (!match) return null;
	const row = await resolveUser(db, match[1]);
	return row ? row.id : null;
}

/** Build a JSON error response with tus headers. */
function errorResponse(
	status: number,
	message: string,
	extra: Record<string, string> = {},
): Response {
	const headers: Record<string, string> = {
		[H.tusResumable]: TUS_VERSION,
		"content-type": "application/json",
		"cache-control": "no-store",
		...extra,
	};
	return new Response(JSON.stringify({ error: message }), { status, headers });
}

/** Common tus headers for success responses. */
function okResponse(
	status: number,
	body: BodyInit | null,
	extra: Record<string, string | number>,
): Response {
	const headers: Record<string, string> = {
		[H.tusResumable]: TUS_VERSION,
		"cache-control": "no-store",
	};
	for (const [k, v] of Object.entries(extra)) headers[k] = String(v);
	return new Response(body, { status, headers });
}

/** Compute the Expires header (RFC 7231 date) from a TTL in seconds. */
function expiresHeaderFromNow(ttlSeconds: number): string | null {
	if (ttlSeconds <= 0) return null;
	const d = new Date(Date.now() + ttlSeconds * 1000);
	return d.toUTCString();
}

/** Remove the upload when it has expired; returns true when swept. */
async function sweepIfExpired(ctx: Ctx, id: string): Promise<boolean> {
	const row = await ctx.db.findUpload(id);
	if (!row?.expiresAt) return false;
	if (new Date(row.expiresAt).getTime() >= Date.now()) return false;
	await ctx.storage.remove(id);
	await ctx.db.deleteUpload(id);
	return true;
}

// ---------------------------------------------------------------------------
// OPTIONS — server capability advertisement (no auth, no Tus-Resumable).
// ---------------------------------------------------------------------------

function handleOptions(ctx: Ctx): Response {
	const headers: Record<string, string> = {
		[H.tusResumable]: TUS_VERSION,
		[H.tusVersion]: SUPPORTED_VERSIONS.join(","),
		[H.tusExtension]: SUPPORTED_EXTENSIONS.join(","),
		"cache-control": "no-store",
	};
	if (ctx.maxSize > 0) headers[H.tusMaxSize] = String(ctx.maxSize);
	return new Response(null, { status: 204, headers });
}

// ---------------------------------------------------------------------------
// POST — Creation (+ Creation-With-Upload if a body is present).
// ---------------------------------------------------------------------------

async function handlePost(
	ctx: Ctx,
	req: Request,
	body: ArrayBuffer | undefined,
): Promise<Response> {
	const versionErr = checkVersion(req.headers);
	if (versionErr)
		return errorResponse(412, versionErr, {
			[H.tusVersion]: SUPPORTED_VERSIONS.join(","),
		});

	const userId = await userIdFromRequest(ctx.db, req);
	if (!userId) return errorResponse(401, "Authentication required");

	const lengthHeader = req.headers.get(H.uploadLength.toLowerCase());
	if (!lengthHeader)
		return errorResponse(400, `Missing ${H.uploadLength} header`);
	const uploadLength = Number(lengthHeader);
	if (!Number.isFinite(uploadLength) || uploadLength < 0) {
		return errorResponse(400, `Invalid ${H.uploadLength}`);
	}
	if (ctx.maxSize > 0 && uploadLength > ctx.maxSize) {
		return errorResponse(413, "Upload exceeds maximum size");
	}

	const id = generateUploadId();
	const metadata = parseMetadata(
		req.headers.get(H.uploadMetadata.toLowerCase()),
	);
	const expiresAt = expiresHeaderFromNow(ctx.expirationSeconds);
	const isoExpires = expiresAt ? new Date(expiresAt).toISOString() : null;

	await ctx.db.insertUpload(
		id,
		uploadLength,
		JSON.stringify(metadata),
		userId,
		id,
		isoExpires,
	);

	// Creation-With-Upload: if the POST carries a body, append it immediately.
	let initialOffset = 0;
	if (body && body.byteLength > 0) {
		const buf = new Uint8Array(body);
		if (buf.byteLength > uploadLength) {
			await ctx.storage.remove(id);
			await ctx.db.deleteUpload(id);
			return errorResponse(413, "Initial chunk exceeds declared upload length");
		}
		const checksumHeader = req.headers.get(H.uploadChecksum.toLowerCase());
		if (checksumHeader && !(await verifyChecksum(checksumHeader, buf))) {
			await ctx.storage.remove(id);
			await ctx.db.deleteUpload(id);
			return errorResponse(460, "Checksum mismatch");
		}
		await ctx.storage.append(id, buf);
		initialOffset = buf.byteLength;
		const n = await ctx.db.advanceOffset(buf.byteLength, id, 0);
		if (n !== 1) {
			// Race: shouldn't happen on a fresh row, but stay safe.
			await ctx.storage.remove(id);
			await ctx.db.deleteUpload(id);
			return errorResponse(409, "Offset conflict on initial append");
		}
	}

	const extra: Record<string, string | number> = {
		[H.location]: `${UPLOAD_PREFIX}${id}`,
		[H.uploadOffset]: initialOffset,
	};
	if (expiresAt) extra[H.uploadExpires] = expiresAt;
	return okResponse(201, null, extra);
}

// ---------------------------------------------------------------------------
// HEAD — return current offset (and length if known).
// ---------------------------------------------------------------------------

async function handleHead(ctx: Ctx, req: Request, id: string): Promise<Response> {
	const versionErr = checkVersion(req.headers);
	if (versionErr)
		return errorResponse(412, versionErr, {
			[H.tusVersion]: SUPPORTED_VERSIONS.join(","),
		});

	if (await sweepIfExpired(ctx, id)) return errorResponse(404, "Upload not found");
	const row = await ctx.db.findUpload(id);
	if (!row || row.userId !== (await userIdFromRequest(ctx.db, req))) {
		return errorResponse(404, "Upload not found");
	}
	// Reconcile offset with the actual stored size (defence in depth).
	const actual = await ctx.storage.size(id);
	const offset = Math.max(row.offset, actual);
	return okResponse(200, null, {
		[H.uploadOffset]: offset,
		[H.uploadLength]: row.uploadLength,
	});
}

// ---------------------------------------------------------------------------
// PATCH — append bytes at the current offset.
// ---------------------------------------------------------------------------

async function handlePatch(
	ctx: Ctx,
	req: Request,
	id: string,
	body: ArrayBuffer | undefined,
): Promise<Response> {
	const versionErr = checkVersion(req.headers);
	if (versionErr)
		return errorResponse(412, versionErr, {
			[H.tusVersion]: SUPPORTED_VERSIONS.join(","),
		});

	if (await sweepIfExpired(ctx, id)) return errorResponse(404, "Upload not found");
	const row = await ctx.db.findUpload(id);
	if (!row || row.userId !== (await userIdFromRequest(ctx.db, req))) {
		return errorResponse(404, "Upload not found");
	}

	const contentType = req.headers.get("content-type") ?? "";
	if (contentType !== OFFSET_CONTENT_TYPE) {
		return errorResponse(415, `Content-Type must be ${OFFSET_CONTENT_TYPE}`);
	}

	const offsetHeader = req.headers.get(H.uploadOffset.toLowerCase());
	if (offsetHeader === null)
		return errorResponse(400, `Missing ${H.uploadOffset}`);
	const clientOffset = Number(offsetHeader);
	if (!Number.isFinite(clientOffset) || clientOffset < 0) {
		return errorResponse(400, `Invalid ${H.uploadOffset}`);
	}
	if (clientOffset !== row.offset) {
		return errorResponse(409, "Upload-Offset does not match current offset");
	}

	const buf = body ? new Uint8Array(body) : new Uint8Array(0);
	if (buf.byteLength === 0) {
		return okResponse(204, null, { [H.uploadOffset]: row.offset });
	}
	if (row.offset + buf.byteLength > row.uploadLength) {
		return errorResponse(413, "Chunk exceeds declared upload length");
	}

	const checksumHeader = req.headers.get(H.uploadChecksum.toLowerCase());
	if (checksumHeader && !(await verifyChecksum(checksumHeader, buf))) {
		return errorResponse(460, "Checksum mismatch");
	}

	await ctx.storage.append(id, buf);
	const n = await ctx.db.advanceOffset(buf.byteLength, id, row.offset);
	if (n !== 1) {
		// Concurrent PATCH raced us — tell the client to re-sync via HEAD.
		return errorResponse(409, "Offset conflict (concurrent write)");
	}

	return okResponse(204, null, {
		[H.uploadOffset]: row.offset + buf.byteLength,
	});
}

// ---------------------------------------------------------------------------
// DELETE — Termination extension.
// ---------------------------------------------------------------------------

async function handleDelete(ctx: Ctx, req: Request, id: string): Promise<Response> {
	const versionErr = checkVersion(req.headers);
	if (versionErr)
		return errorResponse(412, versionErr, {
			[H.tusVersion]: SUPPORTED_VERSIONS.join(","),
		});

	const row = await ctx.db.findUpload(id);
	if (!row || row.userId !== (await userIdFromRequest(ctx.db, req))) {
		return errorResponse(404, "Upload not found");
	}
	await ctx.storage.remove(id);
	await ctx.db.deleteUpload(id);
	return okResponse(204, null, {});
}

// ---------------------------------------------------------------------------
// GET — serve stored upload bytes (protocol extension, not in the tus spec).
// Used by <img> tags for avatars. Ids are 128-bit random, so files are
// effectively unguessable; content-type comes from the Upload-Metadata.
// ---------------------------------------------------------------------------

async function handleGetFile(ctx: Ctx, id: string): Promise<Response> {
	if (await sweepIfExpired(ctx, id)) return errorResponse(404, "Upload not found");
	const row = await ctx.db.findUpload(id);
	if (!row) return errorResponse(404, "Upload not found");
	let filetype = "application/octet-stream";
	try {
		const meta = JSON.parse(row.metadata) as Record<string, string>;
		if (typeof meta.filetype === "string" && meta.filetype)
			filetype = meta.filetype;
	} catch {
		/* metadata may be empty or malformed */
	}
	const bytes = await ctx.storage.read(id);
	if (!bytes) return errorResponse(404, "Upload not found");
	return new Response(bytes as Uint8Array<ArrayBuffer>, {
		status: 200,
		headers: {
			"content-type": filetype,
			"cache-control": "private, max-age=86400",
			"content-length": String(bytes.byteLength),
		},
	});
}

// ---------------------------------------------------------------------------
// Background sweep for the Expiration extension.
// ---------------------------------------------------------------------------

export async function sweepExpired(db: Db, storage: ByteStorage): Promise<number> {
	const expired = await db.listExpired(new Date().toISOString());
	for (const row of expired) {
		await storage.remove(row.id);
		await db.deleteUpload(row.id);
	}
	return expired.length;
}

// ---------------------------------------------------------------------------
// Route binding. `actualMethod` is `c.req.method`: Hono routes HEAD requests
// to the GET handler but still reports "HEAD", so dispatch takes the HEAD
// branch. X-HTTP-Method-Override is applied on top.
//
// Note: Hono's tail wildcard (`/*`) produces no named param, so the upload
// id is derived from `c.req.path` instead of `c.req.param('*')`.
// ---------------------------------------------------------------------------

function routeId(c: { req: { path: string } }): string | null {
	const path = c.req.path;
	return path.length > UPLOAD_PREFIX.length
		? path.slice(UPLOAD_PREFIX.length)
		: null;
}

function requestCtx(c: {
	var: { db: Db; storage: ByteStorage };
	env: Parameters<typeof getConfig>[0];
}): Ctx {
	const cfg = getConfig(c.env);
	return {
		db: c.var.db,
		storage: c.var.storage,
		maxSize: cfg.upload.maxSize,
		expirationSeconds: cfg.upload.expirationSeconds,
	};
}

async function dispatch(
	ctx: Ctx,
	req: Request,
	actualMethod: string,
	id: string | null,
	body: ArrayBuffer | undefined,
): Promise<Response> {
	const override = req.headers.get(H.xHttpMethodOverride.toLowerCase());
	const method = (override ?? actualMethod).toUpperCase();
	if (method === "OPTIONS") return handleOptions(ctx);
	if (method === "POST" && !id) return handlePost(ctx, req, body);
	if (method === "HEAD" && id) return handleHead(ctx, req, id);
	if (method === "GET" && id) return handleGetFile(ctx, id);
	if (method === "PATCH" && id) return handlePatch(ctx, req, id, body);
	if (method === "DELETE" && id) return handleDelete(ctx, req, id);
	return new Response(JSON.stringify({ error: "Method not allowed" }), {
		status: 405,
		headers: { "content-type": "application/json" },
	});
}

export const uploadsRoutes = () => {
	const app = new Hono<AppEnv>();

	// Kill-switch (default off — boilerplate ships without R2). Every
	// /uploads* endpoint answers 503 until `UPLOADS_ENABLED=true` is set
	// with persistent storage bound (see `.agents/skills/r2-uploads`).
	app.use(async (c, next) => {
		if (!getConfig(c.env).upload.enabled) {
			return new Response(
				JSON.stringify({ error: "File uploads are disabled on this instance." }),
				{
					status: 503,
					headers: {
						[H.tusResumable]: TUS_VERSION,
						"content-type": "application/json",
						"cache-control": "no-store",
					},
				},
			);
		}
		await next();
	});

	// OPTIONS /uploads — server capabilities (no auth, no Tus-Resumable).
	app.options("/", (c) => handleOptions(requestCtx(c)));
	app.options("/*", (c) => handleOptions(requestCtx(c)));
	// POST /uploads — create a new upload resource (Creation extension).
	app.post("/", async (c) =>
		dispatch(requestCtx(c), c.req.raw, c.req.method, null, await c.req.arrayBuffer()),
	);
	// POST /uploads/:id — supports X-HTTP-Method-Override: PATCH/DELETE.
	app.post("/*", async (c) =>
		dispatch(requestCtx(c), c.req.raw, c.req.method, routeId(c), await c.req.arrayBuffer()),
	);
	// /uploads/:id — HEAD / GET / PATCH / DELETE (HEAD arrives here via the
	// automatic HEAD→GET conversion, with c.req.method still "HEAD").
	app.get("/", (c) => dispatch(requestCtx(c), c.req.raw, c.req.method, null, undefined));
	app.get("/*", (c) =>
		dispatch(requestCtx(c), c.req.raw, c.req.method, routeId(c), undefined),
	);
	app.patch("/", async (c) =>
		dispatch(requestCtx(c), c.req.raw, c.req.method, null, await c.req.arrayBuffer()),
	);
	app.patch("/*", async (c) =>
		dispatch(requestCtx(c), c.req.raw, c.req.method, routeId(c), await c.req.arrayBuffer()),
	);
	app.delete("/", (c) => dispatch(requestCtx(c), c.req.raw, c.req.method, null, undefined));
	app.delete("/*", (c) =>
		dispatch(requestCtx(c), c.req.raw, c.req.method, routeId(c), undefined),
	);

	return app;
};
