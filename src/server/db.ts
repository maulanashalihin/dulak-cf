/**
 * Database layer — Cloudflare Workers compatible.
 *
 * `bun:sqlite` (synchronous, file-backed) cannot run on Workers, so the
 * prepared-statement module is replaced by an async `Db` interface with
 * two drivers:
 *  - memory (default): pure-Maps implementation. Used by `bun test`,
 *    `hono serve`, and local Bun dev. Zero imports, same SQL semantics
 *    (email lookup is case-insensitive like `COLLATE NOCASE`).
 *  - D1: `dbFromEnv(env)` returns it when the `DB` binding is present
 *    (production Workers). Schema comes from `migrations/*.sql`, applied
 *    with `wrangler d1 migrations apply` — never at request time.
 *
 * All callers `await` every method; there are no `.get()/.run()/.all()`
 * statement objects anymore.
 */
import type { D1Database } from "@cloudflare/workers-types";
import type { Role } from "../shared/types";

export interface UserRow {
	id: number;
	name: string;
	email: string;
	passwordHash: string;
	role: Role;
	googleId: string | null;
	avatarUrl: string | null;
	emailVerified: number; // 0 or 1 (SQLite boolean)
	createdAt: string;
}

export interface SessionRow {
	tokenHash: string;
	userId: number;
	flash: string;
	expiresAt: string;
	createdAt: string;
}

export interface PasswordResetRow {
	email: string;
	tokenHash: string;
	expiresAt: string;
}

export interface EmailVerificationRow {
	tokenHash: string;
	userId: number;
	expiresAt: string;
}

export interface UploadRow {
	id: string;
	uploadLength: number;
	offset: number;
	metadata: string;
	userId: number | null;
	/** Storage key (R2 object key / memory id). Not a filesystem path. */
	path: string;
	createdAt: string;
	expiresAt: string | null;
}

/** The user shape that may leave the server (never includes passwordHash). */
export type PublicUser = Omit<UserRow, "passwordHash" | "googleId" | "emailVerified"> & { emailVerified: boolean };

export const toPublicUser = (row: UserRow): PublicUser => ({
	id: row.id,
	name: row.name,
	email: row.email,
	role: row.role,
	avatarUrl: row.avatarUrl,
	emailVerified: row.emailVerified === 1,
	createdAt: row.createdAt,
});

export interface Db {
	ping(): Promise<void>;
	activeSessionCount(nowIso: string): Promise<number>;
	createUser(name: string, email: string, passwordHash: string): Promise<{ id: number } | null>;
	createUserWithRole(name: string, email: string, passwordHash: string, role: Role): Promise<{ id: number } | null>;
	createGoogleUser(name: string, email: string, googleId: string, avatarUrl: string): Promise<{ id: number } | null>;
	findUserByEmail(email: string): Promise<UserRow | null>;
	findUserById(id: number): Promise<UserRow | null>;
	findUserByGoogleId(googleId: string): Promise<UserRow | null>;
	linkGoogleAccount(googleId: string, id: number): Promise<void>;
	updateUserPassword(passwordHash: string, id: number): Promise<void>;
	updateUserAvatar(avatarUrl: string, id: number): Promise<void>;
	updateUserProfile(name: string, email: string, id: number): Promise<void>;
	countUsers(): Promise<number>;
	listUsers(limit: number, offset: number): Promise<UserRow[]>;
	recentUsers(limit: number): Promise<UserRow[]>;
	insertSession(tokenHash: string, userId: number, expiresAt: string): Promise<void>;
	findSession(tokenHash: string): Promise<SessionRow | null>;
	deleteSession(tokenHash: string): Promise<void>;
	deleteOtherSessions(userId: number, tokenHash: string): Promise<void>;
	updateSessionFlash(flash: string, tokenHash: string): Promise<void>;
	insertPasswordReset(email: string, tokenHash: string, expiresAt: string): Promise<void>;
	findPasswordReset(tokenHash: string): Promise<PasswordResetRow | null>;
	deletePasswordResetsByEmail(email: string): Promise<void>;
	insertEmailVerification(tokenHash: string, userId: number, expiresAt: string): Promise<void>;
	findEmailVerification(tokenHash: string): Promise<EmailVerificationRow | null>;
	deleteEmailVerification(tokenHash: string): Promise<void>;
	deleteUserEmailVerifications(userId: number): Promise<void>;
	verifyUserEmail(userId: number): Promise<void>;
	insertUpload(id: string, uploadLength: number, metadata: string, userId: number | null, path: string, expiresAt: string | null): Promise<void>;
	findUpload(id: string): Promise<UploadRow | null>;
	/** Advance offset only when it still equals `expected`; returns 1 or 0. */
	advanceOffset(delta: number, id: string, expected: number): Promise<number>;
	deleteUpload(id: string): Promise<void>;
	listExpired(nowIso: string): Promise<UploadRow[]>;
}

// ---------------------------------------------------------------------------
// In-memory driver
// ---------------------------------------------------------------------------

const nowIso = (): string => new Date().toISOString();

export const memoryDb = (): Db => {
	let nextId = 1;
	const users = new Map<number, UserRow>();
	const byEmail = new Map<string, number>(); // lowercase email → id
	const byGoogle = new Map<string, number>();
	const sessions = new Map<string, SessionRow>();
	const resets = new Map<string, PasswordResetRow>();
	const verifications = new Map<string, EmailVerificationRow>();
	const uploads = new Map<string, UploadRow>();

	const insertUser = (row: Omit<UserRow, "id" | "createdAt">): { id: number } => {
		const id = nextId++;
		users.set(id, { ...row, id, createdAt: nowIso() });
		byEmail.set(row.email.toLowerCase(), id);
		if (row.googleId) byGoogle.set(row.googleId, id);
		return { id };
	};

	/** Snapshot copy — SQL drivers return detached rows; the memory driver
	 *  must too, otherwise callers observe in-place mutations (e.g. an
	 *  offset advanced after the row was read). */
	const snap = <T extends object>(row: T | undefined): T | null =>
		row ? { ...row } : null;

	return {
		async ping() {},
		async activeSessionCount(now) {
			let n = 0;
			for (const s of sessions.values()) if (s.expiresAt > now) n++;
			return n;
		},
		async createUser(name, email, passwordHash) {
			if (byEmail.has(email.toLowerCase())) throw new Error("UNIQUE constraint failed: users.email");
			return insertUser({ name, email, passwordHash, role: "user", googleId: null, avatarUrl: null, emailVerified: 0 });
		},
		async createUserWithRole(name, email, passwordHash, role) {
			if (byEmail.has(email.toLowerCase())) throw new Error("UNIQUE constraint failed: users.email");
			return insertUser({ name, email, passwordHash, role, googleId: null, avatarUrl: null, emailVerified: 0 });
		},
		async createGoogleUser(name, email, googleId, avatarUrl) {
			if (byEmail.has(email.toLowerCase())) throw new Error("UNIQUE constraint failed: users.email");
			return insertUser({ name, email, passwordHash: "", role: "user", googleId, avatarUrl, emailVerified: 0 });
		},
		async findUserByEmail(email) {
			return snap(users.get(byEmail.get(email.toLowerCase()) ?? -1));
		},
		async findUserById(id) {
			return snap(users.get(id));
		},
		async findUserByGoogleId(googleId) {
			return snap(users.get(byGoogle.get(googleId) ?? -1));
		},
		async linkGoogleAccount(googleId, id) {
			const u = users.get(id);
			if (!u) return;
			if (u.googleId) byGoogle.delete(u.googleId);
			u.googleId = googleId;
			byGoogle.set(googleId, id);
		},
		async updateUserPassword(passwordHash, id) {
			const u = users.get(id);
			if (u) u.passwordHash = passwordHash;
		},
		async updateUserAvatar(avatarUrl, id) {
			const u = users.get(id);
			if (u) u.avatarUrl = avatarUrl;
		},
		async updateUserProfile(name, email, id) {
			const u = users.get(id);
			if (!u) return;
			if (email.toLowerCase() !== u.email.toLowerCase()) {
				if (byEmail.has(email.toLowerCase())) throw new Error("UNIQUE constraint failed: users.email");
				byEmail.delete(u.email.toLowerCase());
				byEmail.set(email.toLowerCase(), id);
			}
			u.name = name;
			u.email = email;
		},
		async countUsers() {
			return users.size;
		},
		async listUsers(limit, offset) {
			return [...users.values()].sort((a, b) => b.id - a.id).slice(offset, offset + limit).map((u) => ({ ...u }));
		},
		async recentUsers(limit) {
			return [...users.values()].sort((a, b) => b.id - a.id).slice(0, limit).map((u) => ({ ...u }));
		},
		async insertSession(tokenHash, userId, expiresAt) {
			sessions.set(tokenHash, { tokenHash, userId, flash: "{}", expiresAt, createdAt: nowIso() });
		},
		async findSession(tokenHash) {
			return snap(sessions.get(tokenHash));
		},
		async deleteSession(tokenHash) {
			sessions.delete(tokenHash);
		},
		async deleteOtherSessions(userId, tokenHash) {
			for (const [k, s] of sessions) if (s.userId === userId && k !== tokenHash) sessions.delete(k);
		},
		async updateSessionFlash(flash, tokenHash) {
			const s = sessions.get(tokenHash);
			if (s) s.flash = flash;
		},
		async insertPasswordReset(email, tokenHash, expiresAt) {
			resets.set(tokenHash, { email, tokenHash, expiresAt });
		},
		async findPasswordReset(tokenHash) {
			return snap(resets.get(tokenHash));
		},
		async deletePasswordResetsByEmail(email) {
			for (const [k, r] of resets) if (r.email.toLowerCase() === email.toLowerCase()) resets.delete(k);
		},
		async insertEmailVerification(tokenHash, userId, expiresAt) {
			verifications.set(tokenHash, { tokenHash, userId, expiresAt });
		},
		async findEmailVerification(tokenHash) {
			return snap(verifications.get(tokenHash));
		},
		async deleteEmailVerification(tokenHash) {
			verifications.delete(tokenHash);
		},
		async deleteUserEmailVerifications(userId) {
			for (const [k, v] of verifications) if (v.userId === userId) verifications.delete(k);
		},
		async verifyUserEmail(userId) {
			const u = users.get(userId);
			if (u) u.emailVerified = 1;
		},
		async insertUpload(id, uploadLength, metadata, userId, path, expiresAt) {
			uploads.set(id, { id, uploadLength, offset: 0, metadata, userId, path, createdAt: nowIso(), expiresAt });
		},
		async findUpload(id) {
			return snap(uploads.get(id));
		},
		async advanceOffset(delta, id, expected) {
			const u = uploads.get(id);
			if (!u || u.offset !== expected) return 0;
			u.offset += delta;
			return 1;
		},
		async deleteUpload(id) {
			uploads.delete(id);
		},
		async listExpired(now) {
			return [...uploads.values()].filter((u) => u.expiresAt !== null && u.expiresAt < now).map((u) => ({ ...u }));
		},
	};
};

/** Shared in-memory database (tests, `hono serve`, local dev without D1). */
let shared: Db | null = null;
export const sharedMemoryDb = (): Db => (shared ??= memoryDb());

/** Fresh isolated database (per-test isolation when needed). */
export const freshMemoryDb = (): Db => memoryDb();

// ---------------------------------------------------------------------------
// D1 driver
// ---------------------------------------------------------------------------

interface UserRowRaw {
	id: number;
	name: string;
	email: string;
	password_hash: string;
	role: Role;
	google_id: string | null;
	avatar_url: string | null;
	email_verified: number;
	created_at: string;
}

const toUser = (r: UserRowRaw): UserRow => ({
	id: r.id,
	name: r.name,
	email: r.email,
	passwordHash: r.password_hash,
	role: r.role,
	googleId: r.google_id,
	avatarUrl: r.avatar_url,
	emailVerified: r.email_verified,
	createdAt: r.created_at,
});

interface SessionRowRaw {
	token_hash: string;
	user_id: number;
	flash: string;
	expires_at: string;
	created_at: string;
}

const toSession = (r: SessionRowRaw): SessionRow => ({
	tokenHash: r.token_hash,
	userId: r.user_id,
	flash: r.flash,
	expiresAt: r.expires_at,
	createdAt: r.created_at,
});

interface UploadRowRaw {
	id: string;
	upload_length: number;
	offset: number;
	metadata: string;
	user_id: number | null;
	path: string;
	created_at: string;
	expires_at: string | null;
}

const toUpload = (r: UploadRowRaw): UploadRow => ({
	id: r.id,
	uploadLength: r.upload_length,
	offset: r.offset,
	metadata: r.metadata,
	userId: r.user_id,
	path: r.path,
	createdAt: r.created_at,
	expiresAt: r.expires_at,
});

const USER_COLS = `id, name, email, password_hash, role, google_id, avatar_url, email_verified, created_at`;

export const d1Db = (db: D1Database): Db => ({
	async ping() {
		await db.prepare(`SELECT 1 AS n`).first();
	},
	async activeSessionCount(now) {
		const row = await db
			.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?`)
			.bind(now)
			.first<{ n: number }>();
		return row?.n ?? 0;
	},
	async createUser(name, email, passwordHash) {
		return db
			.prepare(`INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?) RETURNING id`)
			.bind(name, email, passwordHash)
			.first<{ id: number }>();
	},
	async createUserWithRole(name, email, passwordHash, role) {
		return db
			.prepare(`INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?) RETURNING id`)
			.bind(name, email, passwordHash, role)
			.first<{ id: number }>();
	},
	async createGoogleUser(name, email, googleId, avatarUrl) {
		return db
			.prepare(`INSERT INTO users (name, email, password_hash, google_id, avatar_url) VALUES (?, ?, '', ?, ?) RETURNING id`)
			.bind(name, email, googleId, avatarUrl)
			.first<{ id: number }>();
	},
	async findUserByEmail(email) {
		const row = await db
			.prepare(`SELECT ${USER_COLS} FROM users WHERE email = ?`)
			.bind(email)
			.first<UserRowRaw>();
		return row ? toUser(row) : null;
	},
	async findUserById(id) {
		const row = await db
			.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`)
			.bind(id)
			.first<UserRowRaw>();
		return row ? toUser(row) : null;
	},
	async findUserByGoogleId(googleId) {
		const row = await db
			.prepare(`SELECT ${USER_COLS} FROM users WHERE google_id = ?`)
			.bind(googleId)
			.first<UserRowRaw>();
		return row ? toUser(row) : null;
	},
	async linkGoogleAccount(googleId, id) {
		await db.prepare(`UPDATE users SET google_id = ? WHERE id = ?`).bind(googleId, id).run();
	},
	async updateUserPassword(passwordHash, id) {
		await db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).bind(passwordHash, id).run();
	},
	async updateUserAvatar(avatarUrl, id) {
		await db.prepare(`UPDATE users SET avatar_url = ? WHERE id = ?`).bind(avatarUrl, id).run();
	},
	async updateUserProfile(name, email, id) {
		await db.prepare(`UPDATE users SET name = ?, email = ? WHERE id = ?`).bind(name, email, id).run();
	},
	async countUsers() {
		const row = await db.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>();
		return row?.n ?? 0;
	},
	async listUsers(limit, offset) {
		const res = await db
			.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id DESC LIMIT ? OFFSET ?`)
			.bind(limit, offset)
			.all<UserRowRaw>();
		return (res.results ?? []).map(toUser);
	},
	async recentUsers(limit) {
		const res = await db
			.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id DESC LIMIT ?`)
			.bind(limit)
			.all<UserRowRaw>();
		return (res.results ?? []).map(toUser);
	},
	async insertSession(tokenHash, userId, expiresAt) {
		await db
			.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`)
			.bind(tokenHash, userId, expiresAt)
			.run();
	},
	async findSession(tokenHash) {
		const row = await db
			.prepare(`SELECT token_hash, user_id, flash, expires_at, created_at FROM sessions WHERE token_hash = ?`)
			.bind(tokenHash)
			.first<SessionRowRaw>();
		return row ? toSession(row) : null;
	},
	async deleteSession(tokenHash) {
		await db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run();
	},
	async deleteOtherSessions(userId, tokenHash) {
		await db
			.prepare(`DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`)
			.bind(userId, tokenHash)
			.run();
	},
	async updateSessionFlash(flash, tokenHash) {
		await db.prepare(`UPDATE sessions SET flash = ? WHERE token_hash = ?`).bind(flash, tokenHash).run();
	},
	async insertPasswordReset(email, tokenHash, expiresAt) {
		await db
			.prepare(`INSERT INTO password_resets (email, token_hash, expires_at) VALUES (?, ?, ?)`)
			.bind(email, tokenHash, expiresAt)
			.run();
	},
	async findPasswordReset(tokenHash) {
		const row = await db
			.prepare(`SELECT email, token_hash AS tokenHash, expires_at AS expiresAt FROM password_resets WHERE token_hash = ?`)
			.bind(tokenHash)
			.first<PasswordResetRow>();
		return row ?? null;
	},
	async findEmailVerification(tokenHash) {
		const row = await db
			.prepare(`SELECT token_hash AS tokenHash, user_id AS userId, expires_at AS expiresAt FROM email_verifications WHERE token_hash = ?`)
			.bind(tokenHash)
			.first<EmailVerificationRow>();
		return row ?? null;
	},
	async deletePasswordResetsByEmail(email) {
		await db.prepare(`DELETE FROM password_resets WHERE email = ?`).bind(email).run();
	},
	async insertEmailVerification(tokenHash, userId, expiresAt) {
		await db
			.prepare(`INSERT INTO email_verifications (token_hash, user_id, expires_at) VALUES (?, ?, ?)`)
			.bind(tokenHash, userId, expiresAt)
			.run();
	},
	async deleteEmailVerification(tokenHash) {
		await db.prepare(`DELETE FROM email_verifications WHERE token_hash = ?`).bind(tokenHash).run();
	},
	async deleteUserEmailVerifications(userId) {
		await db.prepare(`DELETE FROM email_verifications WHERE user_id = ?`).bind(userId).run();
	},
	async verifyUserEmail(userId) {
		await db.prepare(`UPDATE users SET email_verified = 1 WHERE id = ?`).bind(userId).run();
	},
	async insertUpload(id, uploadLength, metadata, userId, path, expiresAt) {
		await db
			.prepare(`INSERT INTO uploads (id, upload_length, metadata, user_id, path, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
			.bind(id, uploadLength, metadata, userId, path, expiresAt)
			.run();
	},
	async findUpload(id) {
		const row = await db
			.prepare(`SELECT id, upload_length, offset, metadata, user_id, path, created_at, expires_at FROM uploads WHERE id = ?`)
			.bind(id)
			.first<UploadRowRaw>();
		return row ? toUpload(row) : null;
	},
	async advanceOffset(delta, id, expected) {
		const row = await db
			.prepare(`UPDATE uploads SET offset = offset + ? WHERE id = ? AND offset = ? RETURNING 1 AS n`)
			.bind(delta, id, expected)
			.first<{ n: number }>();
		return row?.n ?? 0;
	},
	async deleteUpload(id) {
		await db.prepare(`DELETE FROM uploads WHERE id = ?`).bind(id).run();
	},
	async listExpired(now) {
		const res = await db
			.prepare(`SELECT id, upload_length, offset, metadata, user_id, path, created_at, expires_at FROM uploads WHERE expires_at IS NOT NULL AND expires_at < ?`)
			.bind(now)
			.all<UploadRowRaw>();
		return (res.results ?? []).map(toUpload);
	},
});

export interface DbEnv {
	DB?: D1Database;
}

/** D1 when the binding is present, otherwise the shared in-memory database. */
export function dbFromEnv(env?: DbEnv): Db {
	return env?.DB ? d1Db(env.DB) : sharedMemoryDb();
}
