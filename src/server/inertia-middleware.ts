/**
 * Inertia middleware: resolves per-request dependencies (Db, storage) plus
 * the session, and exposes the Inertia adapter as a typed context variable
 * (Hono `Variables`).
 *
 * Registered once on the app instance. Hono middleware attached with
 * `app.use()` runs for every request — including unmatched routes — so the
 * not-found/error handlers can rely on `c.var.inertia` being populated.
 *
 * A per-request CSP nonce is generated here and passed to the Inertia
 * adapter so inline scripts/styles can be nonce-tagged, allowing a
 * strict CSP without 'unsafe-inline'.
 *
 * Workers note: `Db`/storage resolve from `c.env` per request (D1/R2 when
 * bound, in-memory otherwise) — nothing is captured at import time, so one
 * module instance serves every isolate correctly.
 */
import type { Next } from "hono";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { FlashData, User } from "../shared/types";
import { readFlash, resolveUser, SESSION_COOKIE } from "./auth";
import { getConfig, type Env } from "./config";
import { bytesToBase64 } from "./crypto";
import { dbFromEnv, toPublicUser, type Db } from "./db";
import { Inertia, type InertiaAssets } from "./inertia";
import { storageFromEnv, type ByteStorage } from "./storage";

/** Context variables shared by every route/middleware. */
export interface AppEnv {
	Bindings: Env;
	Variables: {
		user: User | null;
		flash: FlashData;
		sessionToken: string | null;
		inertia: Inertia;
		requestId: string;
		/** Per-request CSP nonce (base64). */
		cspNonce: string;
		/** Request-scoped database (D1 when bound, memory otherwise). */
		db: Db;
		/** Request-scoped byte storage (R2 when bound, memory otherwise). */
		storage: ByteStorage;
	};
}

export interface DepsOverrides {
	db?: Db;
	storage?: ByteStorage;
}

export const inertiaMiddleware =
	(assets: InertiaAssets, overrides?: DepsOverrides) =>
	async (c: Context<AppEnv>, next: Next) => {
		const db = overrides?.db ?? dbFromEnv(c.env);
		const storage = overrides?.storage ?? storageFromEnv(c.env);
		c.set("db", db);
		c.set("storage", storage);
		const raw = getCookie(c, SESSION_COOKIE);
		const sessionToken = typeof raw === "string" && raw.length > 0 ? raw : null;
		const row = await resolveUser(db, sessionToken);
		const user = row ? toPublicUser(row) : null;
		const flash = await readFlash(db, sessionToken);
		const nonceBytes = new Uint8Array(16);
		crypto.getRandomValues(nonceBytes);
		const cspNonce = bytesToBase64(nonceBytes);
		c.set("user", user);
		c.set("flash", flash);
		c.set("sessionToken", sessionToken);
		c.set("cspNonce", cspNonce);
		c.set(
			"inertia",
			new Inertia(
				{
					request: c.req.raw,
					headers: Object.fromEntries(c.req.raw.headers.entries()),
					user,
					flash,
					sessionToken,
					cspNonce,
					db,
					appUrl: getConfig(c.env).appUrl,
					ssr: getConfig(c.env).ssr,
				},
				assets,
			),
		);
		await next();
	};
