/**
 * Local-development database driver (Bun ONLY — never bundled to Workers).
 *
 * Implements the async `Db` interface on top of `bun:sqlite` with a file
 * (default `./data/app.sqlite`) or `:memory:` database, applying
 * `migrations/*.sql` at startup. Used by `src/dev.ts`, `scripts/seed.ts`,
 * and any Bun-side tooling that needs persistent local state.
 *
 * Production Workers use the D1 driver (`d1Db` in `src/server/db.ts`);
 * `bun test` / `hono serve` use the in-memory driver. This file exists so
 * local `bun run dev` keeps file persistence without leaking `bun:sqlite`
 * into the Worker bundle (wrangler only bundles from `src/index.ts`, which
 * never imports this module).
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Role } from "./shared/types";
import {
	type Db,
	type EmailVerificationRow,
	type PasswordResetRow,
	type SessionRow,
	type UploadRow,
	type UserRow,
} from "./server/db";

const MIGRATIONS_DIR = "migrations";

function migrate(db: Database): void {
	db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);

	const applied = new Set(
		db.query<{ version: string }, []>(`SELECT version FROM schema_migrations`)
			.all()
			.map((row) => row.version),
	);

	if (!existsSync(MIGRATIONS_DIR)) return;
	const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();

	for (const file of files) {
		if (applied.has(file)) continue;
		const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
		const apply = db.transaction((version: string) => {
			db.exec(sql);
			db.query(`INSERT INTO schema_migrations (version) VALUES (?)`).run(version);
		});
		apply(file);
		console.log(`[migrate] applied ${file}`);
	}
}

const mapUser = (r: Record<string, unknown>): UserRow => ({
	id: r.id as number,
	name: r.name as string,
	email: r.email as string,
	passwordHash: r.password_hash as string,
	role: r.role as Role,
	googleId: (r.google_id as string | null) ?? null,
	avatarUrl: (r.avatar_url as string | null) ?? null,
	emailVerified: r.email_verified as number,
	createdAt: r.created_at as string,
});

/** Open (and migrate) a bun:sqlite database, wrapped as an async `Db`. */
export function bunSqliteDb(path: string): Db {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
	const db = new Database(path, { create: true });
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA synchronous = NORMAL");
	db.exec("PRAGMA busy_timeout = 5000");
	db.exec("PRAGMA foreign_keys = ON");
	migrate(db);

	const SELECT_USER = `SELECT id, name, email, password_hash, role, google_id, avatar_url, email_verified, created_at FROM users`;
	const q = {
		ping: db.query<{ n: number }, []>(`SELECT 1 AS n`),
		createUser: db.query<{ id: number }, [string, string, string]>(
			`INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?) RETURNING id`,
		),
		createUserWithRole: db.query<{ id: number }, [string, string, string, Role]>(
			`INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?) RETURNING id`,
		),
		createGoogleUser: db.query<{ id: number }, [string, string, string, string]>(
			`INSERT INTO users (name, email, password_hash, google_id, avatar_url) VALUES (?, ?, '', ?, ?) RETURNING id`,
		),
		findUserByEmail: db.query<Record<string, unknown>, [string]>(`${SELECT_USER} WHERE email = ?`),
		findUserById: db.query<Record<string, unknown>, [number]>(`${SELECT_USER} WHERE id = ?`),
		findUserByGoogleId: db.query<Record<string, unknown>, [string]>(`${SELECT_USER} WHERE google_id = ?`),
		linkGoogleAccount: db.query<null, [string, number]>(`UPDATE users SET google_id = ? WHERE id = ?`),
		updateUserPassword: db.query<null, [string, number]>(`UPDATE users SET password_hash = ? WHERE id = ?`),
		updateUserAvatar: db.query<null, [string, number]>(`UPDATE users SET avatar_url = ? WHERE id = ?`),
		updateUserProfile: db.query<null, [string, string, number]>(`UPDATE users SET name = ?, email = ? WHERE id = ?`),
		countUsers: db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM users`),
		listUsers: db.query<Record<string, unknown>, [number, number]>(`${SELECT_USER} ORDER BY id DESC LIMIT ? OFFSET ?`),
		recentUsers: db.query<Record<string, unknown>, [number]>(`${SELECT_USER} ORDER BY id DESC LIMIT ?`),
		insertSession: db.query<null, [string, number, string]>(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`),
		findSession: db.query<SessionRow, [string]>(`SELECT token_hash AS tokenHash, user_id AS userId, flash, expires_at AS expiresAt, created_at AS createdAt FROM sessions WHERE token_hash = ?`),
		deleteSession: db.query<null, [string]>(`DELETE FROM sessions WHERE token_hash = ?`),
		deleteOtherSessions: db.query<null, [number, string]>(`DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`),
		updateSessionFlash: db.query<null, [string, string]>(`UPDATE sessions SET flash = ? WHERE token_hash = ?`),
		insertPasswordReset: db.query<null, [string, string, string]>(`INSERT INTO password_resets (email, token_hash, expires_at) VALUES (?, ?, ?)`),
		findPasswordReset: db.query<PasswordResetRow, [string]>(`SELECT email, token_hash AS tokenHash, expires_at AS expiresAt FROM password_resets WHERE token_hash = ?`),
		deletePasswordResetsByEmail: db.query<null, [string]>(`DELETE FROM password_resets WHERE email = ?`),
		insertEmailVerification: db.query<null, [string, number, string]>(`INSERT INTO email_verifications (token_hash, user_id, expires_at) VALUES (?, ?, ?)`),
		findEmailVerification: db.query<EmailVerificationRow, [string]>(`SELECT token_hash AS tokenHash, user_id AS userId, expires_at AS expiresAt FROM email_verifications WHERE token_hash = ?`),
		deleteEmailVerification: db.query<null, [string]>(`DELETE FROM email_verifications WHERE token_hash = ?`),
		deleteUserEmailVerifications: db.query<null, [number]>(`DELETE FROM email_verifications WHERE user_id = ?`),
		verifyUserEmail: db.query<null, [number]>(`UPDATE users SET email_verified = 1 WHERE id = ?`),
		insertUpload: db.query<null, [string, number, string, number | null, string, string | null]>(`INSERT INTO uploads (id, upload_length, metadata, user_id, path, expires_at) VALUES (?, ?, ?, ?, ?, ?)`),
		findUpload: db.query<UploadRow, [string]>(`SELECT id, upload_length AS uploadLength, offset, metadata, user_id AS userId, path, created_at AS createdAt, expires_at AS expiresAt FROM uploads WHERE id = ?`),
		advanceOffset: db.query<{ n: number }, [number, string, number]>(`UPDATE uploads SET offset = offset + ? WHERE id = ? AND offset = ? RETURNING 1 AS n`),
		deleteUpload: db.query<null, [string]>(`DELETE FROM uploads WHERE id = ?`),
		listExpired: db.query<UploadRow, [string]>(`SELECT id, upload_length AS uploadLength, offset, metadata, user_id AS userId, path, created_at AS createdAt, expires_at AS expiresAt FROM uploads WHERE expires_at IS NOT NULL AND expires_at < ?`),
		activeSessionCount: db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?`),
	};

	const wrap = <T>(fn: () => T): Promise<T> => Promise.resolve().then(fn);

	return {
		ping: () => wrap(() => { q.ping.get(); }),
		activeSessionCount: (now) => wrap(() => q.activeSessionCount.get(now)?.n ?? 0),
		createUser: (name, email, passwordHash) => wrap(() => q.createUser.get(name, email, passwordHash)),
		createUserWithRole: (name, email, passwordHash, role) => wrap(() => q.createUserWithRole.get(name, email, passwordHash, role)),
		createGoogleUser: (name, email, googleId, avatarUrl) => wrap(() => q.createGoogleUser.get(name, email, googleId, avatarUrl)),
		findUserByEmail: (email) => wrap(() => { const r = q.findUserByEmail.get(email); return r ? mapUser(r) : null; }),
		findUserById: (id) => wrap(() => { const r = q.findUserById.get(id); return r ? mapUser(r) : null; }),
		findUserByGoogleId: (googleId) => wrap(() => { const r = q.findUserByGoogleId.get(googleId); return r ? mapUser(r) : null; }),
		linkGoogleAccount: (googleId, id) => wrap(() => { q.linkGoogleAccount.run(googleId, id); }),
		updateUserPassword: (passwordHash, id) => wrap(() => { q.updateUserPassword.run(passwordHash, id); }),
		updateUserAvatar: (avatarUrl, id) => wrap(() => { q.updateUserAvatar.run(avatarUrl, id); }),
		updateUserProfile: (name, email, id) => wrap(() => { q.updateUserProfile.run(name, email, id); }),
		countUsers: () => wrap(() => q.countUsers.get()?.n ?? 0),
		listUsers: (limit, offset) => wrap(() => q.listUsers.all(limit, offset).map(mapUser)),
		recentUsers: (limit) => wrap(() => q.recentUsers.all(limit).map(mapUser)),
		insertSession: (tokenHash, userId, expiresAt) => wrap(() => { q.insertSession.run(tokenHash, userId, expiresAt); }),
		findSession: (tokenHash) => wrap(() => q.findSession.get(tokenHash)),
		deleteSession: (tokenHash) => wrap(() => { q.deleteSession.run(tokenHash); }),
		deleteOtherSessions: (userId, tokenHash) => wrap(() => { q.deleteOtherSessions.run(userId, tokenHash); }),
		updateSessionFlash: (flash, tokenHash) => wrap(() => { q.updateSessionFlash.run(flash, tokenHash); }),
		insertPasswordReset: (email, tokenHash, expiresAt) => wrap(() => { q.insertPasswordReset.run(email, tokenHash, expiresAt); }),
		findPasswordReset: (tokenHash) => wrap(() => q.findPasswordReset.get(tokenHash)),
		deletePasswordResetsByEmail: (email) => wrap(() => { q.deletePasswordResetsByEmail.run(email); }),
		insertEmailVerification: (tokenHash, userId, expiresAt) => wrap(() => { q.insertEmailVerification.run(tokenHash, userId, expiresAt); }),
		findEmailVerification: (tokenHash) => wrap(() => q.findEmailVerification.get(tokenHash)),
		deleteEmailVerification: (tokenHash) => wrap(() => { q.deleteEmailVerification.run(tokenHash); }),
		deleteUserEmailVerifications: (userId) => wrap(() => { q.deleteUserEmailVerifications.run(userId); }),
		verifyUserEmail: (userId) => wrap(() => { q.verifyUserEmail.run(userId); }),
		insertUpload: (id, uploadLength, metadata, userId, path, expiresAt) => wrap(() => { q.insertUpload.run(id, uploadLength, metadata, userId, path, expiresAt); }),
		findUpload: (id) => wrap(() => q.findUpload.get(id)),
		advanceOffset: (delta, id, expected) => wrap(() => q.advanceOffset.get(delta, id, expected)?.n ?? 0),
		deleteUpload: (id) => wrap(() => { q.deleteUpload.run(id); }),
		listExpired: (now) => wrap(() => q.listExpired.all(now)),
		close: () => db.close(),
	} as Db & { close: () => void };
}
