/**
 * Web-standard cryptography for Cloudflare Workers + Bun + Node.
 *
 * No `node:` or `Bun.*` imports — everything here (`crypto.getRandomValues`,
 * `crypto.subtle`, `atob`/`btoa`) exists in all three runtimes.
 *
 * Passwords: new hashes use PBKDF2-SHA256 via WebCrypto (the only password
 * KDF the Workers runtime offers natively). Hashes created by `Bun.password`
 * before the Workers migration (`$argon2id$…`) are still *verified* via
 * `hash-wasm` (pure WASM, runs everywhere) so existing users keep signing
 * in — lazily imported so the WASM payload only loads on the legacy path
 * (and never at module init, which some sandboxes reject). Callers should
 * re-hash with `hashPassword` on success (transparent upgrade, see
 * `verifyPassword` + `isLegacyPasswordHash`).
 */
const TE = new TextEncoder();

/** `n` cryptographically random bytes as lowercase hex. */
export function randomHex(byteLength: number): string {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	let out = "";
	for (const b of bytes) out += b.toString(16).padStart(2, "0");
	return out;
}

/** SHA-256 hex digest (async — WebCrypto has no sync digest). */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
	const bytes = typeof data === "string" ? TE.encode(data) : data;
	const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
	const view = new Uint8Array(digest);
	let out = "";
	for (const b of view) out += b.toString(16).padStart(2, "0");
	return out;
}

// ---------------------------------------------------------------------------
// base64 helpers (no Buffer — Workers has no `node:buffer` without compat)
// ---------------------------------------------------------------------------

export function bytesToBase64(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
	const s = atob(b64);
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
	return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
	return bytesToBase64(bytes)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

export function base64UrlToBytes(s: string): Uint8Array {
	const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
	return base64ToBytes(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
}

// ---------------------------------------------------------------------------
// Passwords (PBKDF2-SHA256, OWASP fallback when argon2 is unavailable)
// ---------------------------------------------------------------------------

// workerd (Cloudflare Workers) caps PBKDF2 at 100,000 iterations —
// `deriveBits` throws NotSupportedError above that. 100k is the
// strongest setting that runs on every supported runtime.
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const KEY_BYTES = 32;

async function pbkdf2(
	password: string,
	salt: Uint8Array,
	iterations: number,
): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey(
		"raw",
		TE.encode(password),
		"PBKDF2",
		false,
		["deriveBits"],
	);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
		key,
		KEY_BYTES * 8,
	);
	return new Uint8Array(bits);
}

/** Hash a password. Format: `pbkdf2-sha256$<iterations>$<salt-b64>$<key-b64>`. */
export async function hashPassword(password: string): Promise<string> {
	const salt = new Uint8Array(SALT_BYTES);
	crypto.getRandomValues(salt);
	const key = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
	return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(key)}`;
}

const timingSafeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
	return diff === 0;
};

/**
 * Verify a password against a stored hash. Returns false (never throws)
 * for malformed input.
 */
export async function verifyPassword(
	password: string,
	hash: string,
): Promise<boolean> {
	// Legacy argon2id hashes (Bun.password era) — verify via WASM.
	// Legacy argon2id hashes (Bun.password era) — verified via WASM, loaded
	// lazily so the payload never initializes at module load.
	if (hash.startsWith("$argon2")) {
		try {
			const { argon2Verify } = await import("hash-wasm");
			return await argon2Verify({ password, hash });
		} catch {
			return false;
		}
	}
	const parts = hash.split("$");
	if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
	const iterations = Number(parts[1]);
	if (!Number.isInteger(iterations) || iterations <= 0) return false;
	let salt: Uint8Array;
	let expected: Uint8Array;
	try {
		salt = base64ToBytes(parts[2] ?? "");
		expected = base64ToBytes(parts[3] ?? "");
	} catch {
		return false;
	}
	try {
		return timingSafeEqual(await pbkdf2(password, salt, iterations), expected);
	} catch {
		return false;
	}
}

/** True for pre-migration argon2id hashes — re-hash on next login. */
export const isLegacyPasswordHash = (hash: string): boolean =>
	hash.startsWith("$argon2");
