/**
 * Auth: PBKDF2 password hashing (WebCrypto), DB-backed sessions, httpOnly
 * cookie helpers, flash messages, password-reset tokens, Google OAuth
 * state, and route guards (requireAuth / guestOnly / requireRole).
 *
 * Workers notes:
 *  - Every DB touch takes the request-scoped `Db` (`c.var.db`) and is
 *    awaited — there is no synchronous `bun:sqlite` anymore.
 *  - Passwords use PBKDF2-SHA256 (`./crypto`); legacy `$argon2…` hashes
 *    still verify and should be re-hashed on login (see `maybeRehash`).
 *  - Guards are Hono middleware: they return a Response to short-circuit
 *    the chain, or `next()` to continue.
 */
import type { Context, Next } from "hono";
import { generateCookie } from "hono/cookie";
import type { FlashData, Role } from "../shared/types";
import type { Db, UserRow } from "./db";
import { toPublicUser } from "./db";
import { getConfig } from "./config";
import type { AppEnv } from "./inertia-middleware";
import { randomHex, sha256Hex } from "./crypto";

export { hashPassword, verifyPassword, isLegacyPasswordHash } from "./crypto";

export const SESSION_COOKIE = "session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface SessionInfo {
	token: string;
	expiresAt: Date;
}

/** 256-bit random token; only its SHA-256 lives in the DB. */
export async function createSession(db: Db, userId: number): Promise<SessionInfo> {
	const token = randomHex(32);
	const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
	await db.insertSession(await sha256Hex(token), userId, expiresAt.toISOString());
	return { token, expiresAt };
}

export async function resolveUser(db: Db, token: string | null | undefined): Promise<UserRow | null> {
	if (!token) return null;
	const session = await db.findSession(await sha256Hex(token));
	if (!session) return null;
	if (Date.now() > new Date(session.expiresAt).getTime()) {
		await deleteSessionByToken(db, token); // lazy cleanup of expired sessions
		return null;
	}
	return (await db.findUserById(session.userId)) ?? null;
}

/** Delete a session by its raw (cookie) token — hashes before hitting the DB. */
export async function deleteSessionByToken(db: Db, token: string): Promise<void> {
	await db.deleteSession(await sha256Hex(token));
}

/** Delete every session for `userId` except the one owning `token`. */
export async function deleteOtherSessionsByToken(db: Db, token: string, userId: number): Promise<void> {
	await db.deleteOtherSessions(userId, await sha256Hex(token));
}

// ---------------------------------------------------------------------------
// Flash messages (one-shot, stored on the session row; consumed on render)
// ---------------------------------------------------------------------------

export async function readFlash(db: Db, token: string | null | undefined): Promise<FlashData> {
	if (!token) return {};
	const session = await db.findSession(await sha256Hex(token));
	if (!session) return {};
	try {
		const parsed: unknown = JSON.parse(session.flash);
		return parsed && typeof parsed === "object" ? (parsed as FlashData) : {};
	} catch {
		return {};
	}
}

export async function setFlash(db: Db, token: string, flash: FlashData): Promise<void> {
	await db.updateSessionFlash(JSON.stringify(flash), await sha256Hex(token));
}

export async function clearFlash(db: Db, token: string | null | undefined): Promise<void> {
	if (token) await db.updateSessionFlash("{}", await sha256Hex(token));
}

// ---------------------------------------------------------------------------
// Password reset + email verification tokens (hashed at rest)
// ---------------------------------------------------------------------------

export const hashToken = (token: string): Promise<string> => sha256Hex(token);

export async function createPasswordReset(db: Db, email: string): Promise<string> {
	const token = randomHex(32);
	await db.insertPasswordReset(email, await hashToken(token), new Date(Date.now() + RESET_TOKEN_TTL_MS).toISOString());
	return token;
}

export async function verifyPasswordReset(db: Db, email: string, token: string): Promise<boolean> {
	const row = await db.findPasswordReset(await hashToken(token));
	if (!row || row.email.toLowerCase() !== email.toLowerCase()) return false;
	return Date.now() <= new Date(row.expiresAt).getTime();
}

export async function clearPasswordResets(db: Db, email: string): Promise<void> {
	await db.deletePasswordResetsByEmail(email);
}

/** Create a verification token for `userId` and return the raw token. */
export async function createEmailVerification(db: Db, userId: number): Promise<string> {
	const token = randomHex(32);
	await db.deleteUserEmailVerifications(userId);
	await db.insertEmailVerification(await hashToken(token), userId, new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS).toISOString());
	return token;
}

/** Verify a raw token. Returns the user id (consuming the token) or null. */
export async function verifyEmailToken(db: Db, token: string): Promise<number | null> {
	const hashed = await hashToken(token);
	const row = await db.findEmailVerification(hashed);
	if (!row) return null;
	if (Date.now() > new Date(row.expiresAt).getTime()) {
		await db.deleteEmailVerification(hashed);
		return null;
	}
	await db.verifyUserEmail(row.userId);
	await db.deleteUserEmailVerifications(row.userId);
	return row.userId;
}

// ---------------------------------------------------------------------------
// Cookies (hono/cookie helpers — set on the Hono context)
//
// Note: the Inertia adapter returns plain `Response` objects, and Hono drops
// headers queued via `c.header()`/`setCookie()` when a handler returns a
// custom Response. Appending the serialized cookie to `c.res.headers`
// instead works because the `context.res` setter merges `c.res` headers
// (including Set-Cookie) into the handler-returned response.
// ---------------------------------------------------------------------------

export function setSessionCookie(c: Context<AppEnv>, token: string, expiresAt: Date, secure: boolean): void {
	c.res.headers.append(
		"set-cookie",
		generateCookie(SESSION_COOKIE, token, {
			httpOnly: true,
			sameSite: "Lax", // blocks cross-site POSTs (CSRF baseline, see security.ts)
			secure,
			path: "/",
			maxAge: SESSION_TTL_MS / 1000,
			expires: expiresAt,
		}),
	);
}

export function clearSessionCookie(c: Context<AppEnv>, secure: boolean): void {
	c.res.headers.append(
		"set-cookie",
		generateCookie(SESSION_COOKIE, "", {
			httpOnly: true,
			sameSite: "Lax",
			secure,
			path: "/",
			maxAge: 0,
		}),
	);
}

export const OAUTH_STATE_COOKIE = "oauth_state";

/** Short-lived state cookie protecting the OAuth callback from CSRF. */
export function setOAuthStateCookie(c: Context<AppEnv>, state: string, secure: boolean): void {
	c.res.headers.append(
		"set-cookie",
		generateCookie(OAUTH_STATE_COOKIE, state, {
			httpOnly: true,
			sameSite: "Lax",
			secure,
			path: "/",
			maxAge: 600, // 10 minutes
		}),
	);
}

export function clearOAuthStateCookie(c: Context<AppEnv>, secure: boolean): void {
	c.res.headers.append(
		"set-cookie",
		generateCookie(OAUTH_STATE_COOKIE, "", {
			httpOnly: true,
			sameSite: "Lax",
			secure,
			path: "/",
			maxAge: 0,
		}),
	);
}

// ---------------------------------------------------------------------------
// Route guards (Hono middleware: Response short-circuits, next() continues)
// ---------------------------------------------------------------------------

const redirectTo = (request: Request, path: string, appUrl: string) => {
	let protocol = "http:";
	try {
		protocol = new URL(appUrl).protocol;
	} catch {
		/* keep default */
	}
	const url = new URL(request.url);
	url.protocol = protocol;
	return Response.redirect(new URL(path, url.toString()).toString());
};

export const requireAuth = async (c: Context<AppEnv>, next: Next) => {
	if (!c.var.user) return redirectTo(c.req.raw, "/login", getConfig(c.env).appUrl);
	return next();
};

export const guestOnly = async (c: Context<AppEnv>, next: Next) => {
	if (c.var.user) return redirectTo(c.req.raw, "/dashboard", getConfig(c.env).appUrl);
	return next();
};

/** Guard factory: e.g. `requireRole('admin')` — non-admins go to /dashboard. */
export const requireRole =
	(...roles: Role[]) =>
	async (c: Context<AppEnv>, next: Next) => {
		const appUrl = getConfig(c.env).appUrl;
		if (!c.var.user) return redirectTo(c.req.raw, "/login", appUrl);
		if (!roles.includes(c.var.user.role)) return redirectTo(c.req.raw, "/dashboard", appUrl);
		return next();
	};

export { toPublicUser };
