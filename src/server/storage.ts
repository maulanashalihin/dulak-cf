/**
 * Byte storage for tus uploads and avatars — Workers compatible.
 *
 * Two drivers behind one async interface:
 *  - memory (default): per-isolate Map. Used by `bun test`, `hono serve`,
 *    and local Bun dev. No persistence, no imports.
 *  - R2: `storageFromEnv(env)` returns it when the `UPLOADS` binding is
 *    present (production Workers). R2 has no append operation, so `append`
 *    is read-modify-write — fine for avatars and modest chunks; very large
 *    resumable uploads should use R2 multipart directly (future work).
 *
 * Replaces `tus-storage.ts` (`node:fs/promises` on-disk files), which
 * cannot exist on Workers (no filesystem).
 */
import type { R2Bucket } from "@cloudflare/workers-types";

export interface ByteStorage {
	/** Append bytes to the object. Returns bytes written. */
	append(id: string, data: Uint8Array): Promise<number>;
	/** Write a complete object in one shot (avatars, creation-with-upload). */
	write(id: string, data: Uint8Array): Promise<void>;
	/** Read the stored bytes, or null when missing. */
	read(id: string): Promise<Uint8Array | null>;
	/** Current size in bytes (0 when missing). */
	size(id: string): Promise<number>;
	/** Delete (best-effort, never throws when missing). */
	remove(id: string): Promise<void>;
}

/** Reject path traversal — ids are server-generated, defence in depth. */
export function assertStorageId(id: string): void {
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
		throw new Error(`Invalid upload id: ${id}`);
	}
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

const memoryStorage = (): ByteStorage => {
	const objects = new Map<string, Uint8Array>();
	return {
		async append(id, data) {
			assertStorageId(id);
			objects.set(id, concat(objects.get(id) ?? new Uint8Array(0), data));
			return data.byteLength;
		},
		async write(id, data) {
			assertStorageId(id);
			objects.set(id, data.slice());
		},
		async read(id) {
			assertStorageId(id);
			return objects.get(id) ?? null;
		},
		async size(id) {
			assertStorageId(id);
			return objects.get(id)?.byteLength ?? 0;
		},
		async remove(id) {
			assertStorageId(id);
			objects.delete(id);
		},
	};
};

/** Shared in-memory store (tests, `hono serve`, local dev without R2). */
let shared: ByteStorage | null = null;
export const sharedMemoryStorage = (): ByteStorage =>
	(shared ??= memoryStorage());

/** Fresh isolated store (per-test isolation when needed). */
export const freshMemoryStorage = (): ByteStorage => memoryStorage();

const r2Storage = (bucket: R2Bucket): ByteStorage => ({
	async append(id, data) {
		assertStorageId(id);
		const existing = await bucket.get(id);
		const prev = existing ? new Uint8Array(await existing.arrayBuffer()) : new Uint8Array(0);
		await bucket.put(id, concat(prev, data));
		return data.byteLength;
	},
	async write(id, data) {
		assertStorageId(id);
		await bucket.put(id, data);
	},
	async read(id) {
		assertStorageId(id);
		const obj = await bucket.get(id);
		return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
	},
	async size(id) {
		assertStorageId(id);
		const head = await bucket.head(id);
		return head?.size ?? 0;
	},
	async remove(id) {
		assertStorageId(id);
		await bucket.delete(id);
	},
});

export interface StorageEnv {
	UPLOADS?: R2Bucket;
}

/** R2 when bound, otherwise the shared in-memory store. */
export function storageFromEnv(env?: StorageEnv): ByteStorage {
	return env?.UPLOADS ? r2Storage(env.UPLOADS) : sharedMemoryStorage();
}
