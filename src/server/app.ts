/**
 * App composition: logging → CSRF origin check → security headers →
 * compression → per-request deps + Inertia session → global rate limit →
 * routes → error/not-found handlers.
 * Middleware runs in registration order — global middleware must precede
 * the routes they cover.
 *
 * Workers/Hono-CLI compatible: no `Bun.*`, no `node:*`, no `process`, no
 * filesystem. Static assets (`/assets/*`) are served by the platform
 * (Workers Static Assets in production, see `wrangler.jsonc`; the local
 * Bun dev entry `src/dev.ts` serves `dist/` directly). This module only
 * builds the Hono app — the runtime entry lives in `src/index.ts`
 * (`export default app`) for Workers/Hono CLI, and `src/dev.ts` for Bun.
 */
import { getCookie } from "hono/cookie";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { getConfig } from "./config";
import type { Db } from "./db";
import type { ByteStorage } from "./storage";
import { rateLimit } from "./rate-limit";
import { readFlash, resolveUser, SESSION_COOKIE } from "./auth";
import { toPublicUser } from "./db";
import { Inertia, type InertiaAssets } from "./inertia";
import { inertiaMiddleware, type AppEnv } from "./inertia-middleware";
import { logError, requestLogger } from "./logger";
import { recordRequest, renderMetrics } from "./metrics";
import { authRoutes, VALIDATION_MESSAGES } from "./routes/auth.routes";
import { googleOauthRoutes } from "./routes/google-oauth.routes";
import { pageRoutes } from "./routes/pages.routes";
import { apiRoutes } from "./routes/api.routes";
import {
	profileRoutes,
	PROFILE_VALIDATION_MESSAGES,
} from "./routes/profile.routes";
import { uploadsRoutes } from "./routes/uploads.routes";
import { checkOrigin } from "./security";
import { stripSpaParam } from "./cache";
import { ValidationFailed } from "./validation";
import type { Context } from "hono";

/** Form routes whose schema-level validation maps back to an Inertia page. */
const COMPONENT_BY_PATH: Record<string, string> = {
	"/register": "Register",
	"/login": "Login",
	"/forgot-password": "ForgotPassword",
	"/reset-password": "ResetPassword",
	"/profile": "Profile",
	"/profile/password": "Profile",
};

const VALIDATION_MESSAGES_ALL = {
	...VALIDATION_MESSAGES,
	...PROFILE_VALIDATION_MESSAGES,
};

const isUploadsPath = (pathname: string) =>
	pathname === "/uploads" || pathname.startsWith("/uploads/");

const UPLOADS_RE = /^\/uploads(\/|$)/;

/**
 * Build the Inertia adapter for error/not-found paths. The global
 * inertiaMiddleware has already run for every request, so `c.var.inertia`
 * is normally set; the fallback only covers exotic failures before it ran.
 */
async function inertiaFromContext(
	c: Context<AppEnv>,
	assets: InertiaAssets,
): Promise<Inertia> {
	const existing = c.get("inertia");
	if (existing) return existing;
	const raw = getCookie(c, SESSION_COOKIE);
	const sessionToken = typeof raw === "string" && raw.length > 0 ? raw : null;
	const row = await resolveUser(c.var.db, sessionToken);
	const cfg = getConfig(c.env);
	return new Inertia(
		{
			request: c.req.raw,
			headers: Object.fromEntries(c.req.raw.headers.entries()),
			user: row ? toPublicUser(row) : null,
			flash: await readFlash(c.var.db, sessionToken),
			sessionToken,
			cspNonce: c.get("cspNonce") ?? "",
			db: c.var.db,
			appUrl: cfg.appUrl,
			ssr: cfg.ssr,
		},
		assets,
	);
}

const startedAt = Date.now();

export function createApp(assets: InertiaAssets, overrides?: { db?: Db; storage?: ByteStorage }) {
	const app = new Hono<AppEnv>();

	app.use(requestLogger);
	app.use(checkOrigin);
	// NOTE: no compression middleware here — Cloudflare edge owns
	// content-encoding end-to-end (gzip/brotli per client, cached
	// correctly). Worker-side gzip + edge cache/transcode produced
	// double-encoded bodies in production (2026-12-13). For non-CF
	// deployments, mount `compress()` from `hono/compress` instead.
	app.use(
		secureHeaders({
			xFrameOptions: "DENY",
			referrerPolicy: "strict-origin-when-cross-origin",
			permissionsPolicy: { camera: [], microphone: [], geolocation: [] },
			// CSP is set per-request below (needs the per-request nonce from
			// inertiaMiddleware) — not here, where it would be static.
		}),
	);
	app.use(inertiaMiddleware(assets, overrides));
	// Per-request CSP with nonce — must run after inertiaMiddleware (which
	// generates the nonce). Inline scripts (theme boot, page payload) and
	// inline styles (Inertia progress bar) carry the nonce; 'unsafe-inline'
	// is no longer needed. /uploads responses get script-src 'none' (stored-XSS
	// guard: content is attacker-controlled bytes with client-declared content-type).
	app.use(async (c, next) => {
		await next();
		const nonce = c.get("cspNonce");
		const isUploads = UPLOADS_RE.test(c.req.path);
		const csp = [
			`default-src 'self'`,
			isUploads
				? `script-src 'none'`
				: `script-src 'self' 'nonce-${nonce}'`,
			`style-src 'self' 'nonce-${nonce}'`,
			`img-src 'self' data:`,
			`font-src 'self'`,
			`connect-src 'self'`,
			`frame-ancestors 'none'`,
			`base-uri 'self'`,
			`form-action 'self'`,
		].join("; ");
		c.res.headers.set("content-security-policy", csp);
	});
	// Metrics recording — after next() so we know the final status + duration.
	// /metrics itself is excluded (scrape should not count as user traffic).
	app.use(async (c, next) => {
		const start = performance.now();
		await next();
		const pathname = c.req.path;
		if (pathname !== "/metrics") {
			recordRequest(
				c.req.method,
				pathname,
				c.res.status,
				(performance.now() - start) / 1000,
				c.env?.ANALYTICS,
			);
		}
	});
	// Global rate limit (DDoS baseline) — applied to all routes except
	// /health, /metrics (probes), /assets/* (static, served by the platform),
	// and /.well-known/* (DevTools probes). Auth endpoints get a stricter
	// layer on top (see auth.routes.ts).
	const EXEMPT_PREFIXES = ["/assets/", "/.well-known/"] as const;
	app.use((c, next) => {
		const pathname = c.req.path;
		if (
			pathname === "/health" ||
			pathname === "/metrics" ||
			EXEMPT_PREFIXES.some((p) => pathname.startsWith(p))
		)
			return next();
		const cfg = getConfig(c.env);
		return rateLimit({
			max: cfg.rateLimit.globalMax,
			windowSeconds: cfg.rateLimit.globalWindow,
		})(c, next);
	});

	// `?_spa` + `?v` guards: canonicalize stray document loads carrying
	// XHR-only params before they reach the routes.
	app.use(stripSpaParam);

	app.onError(async (err, c) => {
		logError(c, err);
		const pathname = c.req.path;

		if (err instanceof HTTPException) return err.getResponse();

		// tus endpoints speak JSON + tus headers, never Inertia pages.
		if (isUploadsPath(pathname)) {
			c.header("content-type", "application/json");
			c.header("Tus-Resumable", "1.0.0");
			return c.json({ error: "Internal Server Error" }, 500);
		}

		// Schema validation (TypeBox) → 422 with field errors, Inertia-aware.
		if (err instanceof ValidationFailed) {
			const component = COMPONENT_BY_PATH[pathname];
			const errors: Record<string, string> = {};
			for (const item of err.errors) {
				const field = item.path.replace(/^\//, "");
				if (field && !errors[field])
					errors[field] = VALIDATION_MESSAGES_ALL[item.path] ?? item.message;
			}
			if (!component) return c.json({ errors }, 422);
			return (await inertiaFromContext(c, assets)).error(component, errors);
		}

		return c.text("Internal Server Error", 500);
	});

	app.notFound(async (c) => {
		const pathname = c.req.path;
		// Unmatched /uploads routes (e.g. PUT) stay JSON, not Inertia pages.
		if (isUploadsPath(pathname)) {
			return c.json({ error: "Not found" }, 404);
		}
		return (await inertiaFromContext(c, assets)).render(
			"NotFound",
			{},
			{ status: 404 },
		);
	});

	app.get("/health", async (c) => {
		await c.var.db.ping();
		return c.json({ status: "ok", uptime: Math.floor((Date.now() - startedAt) / 1000) });
	});
	// Prometheus/OpenMetrics scrape endpoint. Protected: if METRICS_TOKEN
	// is set, requires `Authorization: Bearer <token>`; otherwise open
	// (set METRICS_TOKEN in production — Workers have no loopback allowlist
	// to fall back on). Counters are per-isolate; the gauge (active_sessions)
	// is queried lazily from the DB.
	app.get("/metrics", async (c) => {
		const token = getConfig(c.env).metricsToken;
		if (token) {
			const auth = c.req.header("authorization") ?? "";
			if (auth !== `Bearer ${token}`) {
				return new Response("Unauthorized", { status: 401 });
			}
		}
		return c.text(await renderMetrics(c.var.db), 200, {
			"content-type": "text/plain; version=0.0.4; charset=utf-8",
		});
	});

	// Browser/DevTools well-known probes (e.g. Chrome DevTools JSON) —
	// return a plain 404 so they never reach the Inertia not-found handler.
	app.get("/.well-known/*", () => new Response(null, { status: 404 }));
	// /assets/* misses (no such hashed file) stay a plain 404. Hits are
	// served by the platform before the Worker runs (Workers Static Assets
	// in production, the Bun dev entry locally) — never by this code.
	app.get("/assets/*", () => new Response("Not found", { status: 404 }));

	app.route("/uploads", uploadsRoutes());
	app.route("/", apiRoutes());
	app.route("/", authRoutes());
	app.route("/", googleOauthRoutes());
	app.route("/", pageRoutes());
	app.route("/", profileRoutes());

	return app;
}
