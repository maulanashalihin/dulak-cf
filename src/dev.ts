/**
 * Local development entry (Bun ONLY — never bundled to Workers).
 *
 * Single-server DX the agent lifecycle expects: builds client assets on
 * first run / in dev, serves `dist/assets/*` from disk, and serves the
 * Worker-compatible Hono app for everything else (persistence via
 * `bun:sqlite` file, uploads on disk — same outside shape as production,
 * where the platform serves assets and D1/R2 serve data).
 *
 *   bun run dev              → watch mode (this file), rebuilds on restart
 *   bun run dev:background   → detached via scripts/dev.ts (lock file)
 *
 * Production Cloudflare Workers use `src/index.ts` (`export default app`).
 * Hono CLI smoke tests use `hono serve src/index.ts` / `hono request`.
 */
import { appendFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildClientAssets, loadManifest, manifestExists } from "../scripts/build-client";
import { bunSqliteDb } from "./dev-db";
// Track stylesheets so `bun --watch` restarts (and rebuilds assets) when
// they change. Bun-only: the Worker/Hono-CLI entry must never import CSS.
import "./client/styles.css";
import "./client/tailwind.css";
import { createApp } from "./server/app";
import type { ByteStorage } from "./server/storage";
import net from "node:net";

const isProd = process.env.NODE_ENV === "production";
if (!isProd || !manifestExists()) {
	await buildClientAssets();
}

const assets = loadManifest();

/** Disk-backed ByteStorage for local dev (mirrors the old UPLOAD_DIR). */
function diskStorage(dir: string): ByteStorage {
	const resolved = resolve(dir);
	mkdirSync(resolved, { recursive: true });
	const pathOf = (id: string): string => {
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error(`Invalid upload id: ${id}`);
		return join(resolved, id);
	};
	return {
		async append(id, data) {
			await appendFile(pathOf(id), data);
			return data.byteLength;
		},
		async write(id, data) {
			await writeFile(pathOf(id), data);
		},
		async read(id) {
			try {
				return Buffer.from(await readFile(pathOf(id)));
			} catch {
				return null;
			}
		},
		async size(id) {
			try {
				return (await stat(pathOf(id))).size;
			} catch {
				return 0;
			}
		},
		async remove(id) {
			try {
				await rm(pathOf(id), { force: true });
			} catch {
				/* ignore */
			}
		},
	};
}

const dbPath = process.env.DATABASE_PATH ?? "./data/app.sqlite";
const db = bunSqliteDb(dbPath) as ReturnType<typeof bunSqliteDb> & { close: () => void };
const storage = diskStorage(process.env.UPLOAD_DIR ?? "./data/uploads");

const app = createApp(assets, { db, storage });

const CONTENT_TYPES: Record<string, string> = {
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".map": "application/json; charset=utf-8",
};

/** Serve /assets/* from dist/assets (Workers Static Assets do this in prod). */
async function serveDistAsset(pathname: string): Promise<Response | null> {
	const relPath = pathname.slice("/assets/".length);
	if (!relPath || relPath.includes("..")) return new Response("Not found", { status: 404 });
	const file = Bun.file(`dist/assets/${relPath}`);
	if (!(await file.exists())) return new Response("Not found", { status: 404 });
	const ext = relPath.slice(relPath.lastIndexOf("."));
	return new Response(file, {
		headers: {
			"content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
			"cache-control": "public, max-age=31536000, immutable",
		},
	});
}

/**
 * Dev-only: find the first free port starting from `start`, probing up to
 * `max` increments. In production the configured port is used as-is — a busy
 * port fails loudly instead of silently shifting (which would break reverse
 * proxies, health checks, and OAuth redirect URIs that point at a fixed port).
 */
async function findAvailablePort(start: number, max = 100): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	let port = start;
	const probe = () => {
		const tester = net.createServer();
		tester.once("error", (err: NodeJS.ErrnoException) => {
			if (err.code !== "EADDRINUSE") return reject(err);
			if (++port > start + max)
				return reject(new Error(`No available port in ${start}–${start + max}`));
			probe();
		});
		tester.once("listening", () => tester.close(() => resolve(port)));
		tester.listen(port);
	};
	probe();
	return promise;
}

const DEFAULT_PORT = Number(process.env.PORT ?? "4000");
let port = DEFAULT_PORT;
if (!isProd) {
	port = await findAvailablePort(DEFAULT_PORT);
	if (port !== DEFAULT_PORT) {
		console.log(
			`Port ${DEFAULT_PORT} in use — switching to ${port} (set PORT to skip)`,
		);
		// Only derive the base URL from the actual port when the user did not
		// set APP_URL explicitly (an explicit APP_URL wins — OAuth redirect
		// URIs must match Google Console regardless of the dev port).
		// getConfig() reads process.env live, so this applies per request.
		if (!process.env.APP_URL) process.env.APP_URL = `http://localhost:${port}`;
	}
}

const server = Bun.serve({
	port,
	fetch: async (req) => {
		const pathname = new URL(req.url).pathname;
		if (pathname === "/assets" || pathname.startsWith("/assets/")) {
			const res = await serveDistAsset(pathname);
			if (res) return res;
		}
		return app.fetch(req);
	},
});
console.log(`Dulak boilerplate → http://localhost:${port}`);

function shutdown(signal: string): void {
	console.log(`\n${signal} received — shutting down`);
	server.stop(true); // graceful: wait for in-flight requests
	try {
		db.close();
	} catch {
		/* ignore */
	}
	process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
// Fail loudly on stray async errors instead of swallowing them; the
// supervisor (Docker restart policy) brings the process back up.
process.on("unhandledRejection", (reason) => {
	console.error("Unhandled promise rejection:", reason);
	process.exit(1);
});
