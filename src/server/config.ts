/**
 * Centralised configuration, Cloudflare Workers compatible.
 *
 * Values resolve per call (never cached at import): explicit `env` bindings
 * first (Workers `c.env`, i.e. `wrangler.jsonc` `[vars]` + secrets), then
 * `process.env` (Bun/Node: `bun test`, `hono serve`), then defaults.
 *
 * There is deliberately no module-level singleton and no direct `process`
 * reference: Workers isolates have no `process`, and bindings only exist
 * per request (`c.env`). Handlers call `getConfig(c.env)`; leaf modules
 * that run outside a request (tests, scripts) call `getConfig()`.
 */
import type {
	AnalyticsEngineDataset,
	D1Database,
	Fetcher,
	ImagesBinding,
	KVNamespace,
	R2Bucket,
} from "@cloudflare/workers-types";

export type MailDriver = "log" | "resend" | "mailtrap";
export type Role = "user" | "admin";

/**
 * Worker bindings + vars. Resources are optional so `bun test` and
 * `hono serve` run on the in-memory fallbacks; declare the real ones in
 * `wrangler.jsonc` for deploys (D1 `DB`, R2 `UPLOADS`, Images `IMAGES`).
 */
export interface Env {
	DB?: D1Database;
	UPLOADS?: R2Bucket;
	IMAGES?: ImagesBinding;
	ANALYTICS?: AnalyticsEngineDataset;
	RATE_LIMIT_KV?: KVNamespace;
	ASSETS?: Fetcher;
	APP_URL?: string;
	SSR?: string;
	MAIL_DRIVER?: string;
	MAIL_FROM?: string;
	RESEND_API_KEY?: string;
	MAILTRAP_API_TOKEN?: string;
	MAILTRAP_INBOX_ID?: string;
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	RATE_LIMIT_GLOBAL_MAX?: string;
	RATE_LIMIT_GLOBAL_WINDOW?: string;
	RATE_LIMIT_AUTH_MAX?: string;
	RATE_LIMIT_AUTH_WINDOW?: string;
	TUS_MAX_SIZE?: string;
	TUS_EXPIRATION_SECONDS?: string;
	/** Set "true" to enable file uploads (requires R2 `UPLOADS` binding in prod). */
	UPLOADS_ENABLED?: string;
	METRICS_TOKEN?: string;
	NODE_ENV?: string;
}

const procEnv = (): Record<string, string | undefined> => {
	const g = globalThis as {
		process?: { env?: Record<string, string | undefined> };
	};
	return g.process?.env ?? {};
};

const pick = (
	env: Env | undefined,
	key: keyof Env,
	fallback: string,
): string => {
	const fromEnv = env?.[key];
	if (typeof fromEnv === "string" && fromEnv !== "") return fromEnv;
	const fromProc = procEnv()[key as string];
	return fromProc === undefined || fromProc === "" ? fallback : fromProc;
};

export interface AppConfig {
	isProd: boolean;
	/** Server-side rendering. Set SSR=false to ship an empty shell. */
	ssr: boolean;
	/** Absolute base URL — used for email links and OAuth redirect URIs. */
	appUrl: string;
	upload: {
		/** Kill-switch: false (default) disables /uploads* + avatar upload
		 *  with 503. Enable only with persistent storage (R2 in prod) —
		 *  see `.agents/skills/r2-uploads`. */
		enabled: boolean;
		/** Maximum total upload size in bytes (Tus-Max-Size). 0 = unlimited. */
		maxSize: number;
		/** Seconds after which an unfinished upload may be swept. 0 = no expiry. */
		expirationSeconds: number;
	};
	mail: {
		driver: MailDriver;
		from: string;
		resendApiKey: string;
		mailtrapToken: string;
		mailtrapInboxId: string;
	};
	google: {
		clientId: string | null;
		clientSecret: string | null;
	};
	rateLimit: {
		globalMax: number;
		globalWindow: number;
		authMax: number;
		authWindow: number;
	};
	/** Optional bearer token for /metrics. */
	metricsToken: string;
}

/**
 * Resolve configuration. Throws on invalid combinations (Google pair,
 * resend/mailtrap without keys) — fail loudly, as before.
 */
export function getConfig(env?: Env): AppConfig {
	const mailDriver = pick(env, "MAIL_DRIVER", "log").toLowerCase() as MailDriver;
	const problems: string[] = [];
	if (!["log", "resend", "mailtrap"].includes(mailDriver)) {
		problems.push(
			`MAIL_DRIVER must be one of log|resend|mailtrap (got "${mailDriver}")`,
		);
	}
	const resendApiKey = pick(env, "RESEND_API_KEY", "");
	if (mailDriver === "resend" && !resendApiKey)
		problems.push("MAIL_DRIVER=resend requires RESEND_API_KEY");
	const mailtrapToken = pick(env, "MAILTRAP_API_TOKEN", "");
	if (mailDriver === "mailtrap" && !mailtrapToken)
		problems.push("MAIL_DRIVER=mailtrap requires MAILTRAP_API_TOKEN");

	const googleClientId = pick(env, "GOOGLE_CLIENT_ID", "");
	const googleClientSecret = pick(env, "GOOGLE_CLIENT_SECRET", "");
	if (Boolean(googleClientId) !== Boolean(googleClientSecret)) {
		problems.push(
			"GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together (Google OAuth stays disabled otherwise)",
		);
	}
	if (problems.length > 0) {
		throw new Error(`Invalid configuration:\n  - ${problems.join("\n  - ")}`);
	}

	return {
		isProd: pick(env, "NODE_ENV", "development") === "production",
		ssr: pick(env, "SSR", "true") !== "false",
		appUrl: pick(env, "APP_URL", "http://localhost:4000").replace(/\/+$/, ""),
		upload: {
			enabled: pick(env, "UPLOADS_ENABLED", "false") === "true",
			maxSize: Number(pick(env, "TUS_MAX_SIZE", "0")),
			expirationSeconds: Number(pick(env, "TUS_EXPIRATION_SECONDS", "0")),
		},
		mail: {
			driver: mailDriver,
			from: pick(env, "MAIL_FROM", "no-reply@example.com"),
			resendApiKey,
			mailtrapToken,
			mailtrapInboxId: pick(env, "MAILTRAP_INBOX_ID", ""),
		},
		google: {
			clientId: googleClientId || null,
			clientSecret: googleClientSecret || null,
		},
		rateLimit: {
			globalMax: Number(pick(env, "RATE_LIMIT_GLOBAL_MAX", "200")),
			globalWindow: Number(pick(env, "RATE_LIMIT_GLOBAL_WINDOW", "60")),
			authMax: Number(pick(env, "RATE_LIMIT_AUTH_MAX", "30")),
			authWindow: Number(pick(env, "RATE_LIMIT_AUTH_WINDOW", "60")),
		},
		metricsToken: pick(env, "METRICS_TOKEN", ""),
	};
}
