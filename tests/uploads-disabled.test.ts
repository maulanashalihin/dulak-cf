/**
 * Uploads kill-switch tests: with `UPLOADS_ENABLED` unset (the boilerplate
 * default — no R2 bound), every upload surface answers 503 and the Profile
 * page reports `uploadsEnabled: false`. The happy paths live in
 * tests/tus.test.ts (which opts in via `UPLOADS_ENABLED=true`).
 * Run with: bun test --isolate.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { freshMemoryDb } from "../src/server/db";
import { freshMemoryStorage } from "../src/server/storage";

let app: Awaited<ReturnType<typeof import("../src/server/app")["createApp"]>>;

beforeAll(async () => {
	// UPLOADS_ENABLED deliberately unset → uploads disabled.
	process.env.APP_URL = "http://localhost:3000";
	process.env.RATE_LIMIT_AUTH_MAX = "1000";
	process.env.RATE_LIMIT_GLOBAL_MAX = "10000";
	const { createApp } = await import("../src/server/app");
	app = createApp(
		{ version: "test-version", js: "app.js", css: "app.css" },
		{ db: freshMemoryDb(), storage: freshMemoryStorage() },
	);
});

const BASE = "http://localhost:3000";
const TUS = { "Tus-Resumable": "1.0.0" };

async function call(
	path: string,
	options: { method?: string; headers?: Record<string, string>; body?: BodyInit; cookie?: string } = {},
): Promise<Response> {
	const headers = new Headers({ ...TUS, ...(options.headers ?? {}) });
	if (options.cookie) headers.set("cookie", options.cookie);
	return app.request(`${BASE}${path}`, {
		method: options.method ?? "GET",
		headers,
		body: options.body,
	});
}

async function registerUser(email: string): Promise<string> {
	const res = await call("/register", {
		method: "POST",
		headers: { "x-inertia": "true", "content-type": "application/json" },
		body: JSON.stringify({ name: "Test User", email, password: "password123" }),
	});
	expect(res.status).toBe(303);
	const setCookie = res.headers.get("set-cookie") ?? "";
	return setCookie.split(";")[0]!;
}

describe("uploads disabled (boilerplate default)", () => {
	let cookie: string;

	beforeAll(async () => {
		cookie = await registerUser("disabled-uploads@example.com");
	});

	it("answers 503 on tus creation", async () => {
		const res = await call("/uploads", {
			method: "POST",
			headers: { "Upload-Length": "10" },
			cookie,
		});
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({
			error: "File uploads are disabled on this instance.",
		});
	});

	it("answers 503 on tus HEAD/PATCH/DELETE/GET/OPTIONS", async () => {
		for (const method of ["HEAD", "PATCH", "DELETE", "GET", "OPTIONS"]) {
			const res = await call("/uploads/some-id", {
				method,
				headers: { "Upload-Offset": "0" },
				cookie,
			});
			expect(res.status).toBe(503);
		}
	});

	it("answers 503 on avatar upload", async () => {
		const fd = new FormData();
		fd.append("avatar", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }));
		const res = await call("/profile/avatar", {
			method: "POST",
			body: fd,
			cookie,
		});
		expect(res.status).toBe(503);
	});

	it("reports uploadsEnabled=false on the Profile page", async () => {
		const res = await call("/profile", {
			headers: { "x-inertia": "true" },
			cookie,
		});
		expect(res.status).toBe(200);
		const data = (await res.json()) as {
			component: string;
			props: { uploadsEnabled: boolean };
		};
		expect(data.component).toBe("Profile");
		expect(data.props.uploadsEnabled).toBe(false);
	});
});
