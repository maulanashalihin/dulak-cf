/**
 * Profile routes at /profile — page render, avatar uploads, profile info and
 * password changes.
 *
 * Two upload protocols coexist in this boilerplate:
 *  - Regular upload (multipart/form-data) — for files ≤ 100 MB. Avatar
 *    uploads use this path: the image is validated (declared type + magic
 *    bytes, raster only) and stored; on Workers with the Images binding the
 *    copy is resized to 256×256 WebP first, otherwise the validated
 *    original is kept. Serving always happens from our own origin.
 *  - tus protocol at /uploads (see uploads.routes.ts) — resumable chunked
 *    uploads for files > 100 MB where a plain multipart request would be
 *    unreliable.
 */
import { Type as t, type Static } from "@sinclair/typebox";
import { Hono } from "hono";
import {
	deleteOtherSessionsByToken,
	hashPassword,
	requireAuth,
	setFlash,
	verifyPassword,
} from "../auth";
import { generateUploadId } from "../tus-protocol";
import { getConfig } from "../config";
import type { AppEnv } from "../inertia-middleware";
import type { ImagesBinding } from "@cloudflare/workers-types";
import { noStore } from "../cache";
import { validateJson } from "../validation";

const infoBody = t.Object(
	{
		name: t.String({ minLength: 2, maxLength: 80 }),
		email: t.String({ format: "email" }),
	},
	{ additionalProperties: false },
);
const passwordBody = t.Object(
	{
		currentPassword: t.String({ minLength: 1 }),
		password: t.String({ minLength: 8, maxLength: 72 }),
		passwordConfirmation: t.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);

type InfoBody = Static<typeof infoBody>;
type PasswordBody = Static<typeof passwordBody>;

/** Field messages for the profile forms (merged into VALIDATION_MESSAGES in app.ts). */
export const PROFILE_VALIDATION_MESSAGES: Record<string, string> = {
	"/name": "Name must be at least 2 characters.",
	"/currentPassword": "Enter your current password.",
	"/passwordConfirmation": "Confirm your password.",
};

/** Raster-only allowlist — SVG can carry inline scripts. */
const AVATAR_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/**
 * Sniff the real image format from magic bytes (ignores Content-Type, so a
 * mismatched declared type is caught). Pure Web API — runs on Workers.
 * Returns null for anything that is not PNG/JPEG/GIF/WebP.
 */
export function sniffImageType(bytes: Uint8Array): string | null {
	if (bytes.length >= 8 &&
		bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
		bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (bytes.length >= 6 &&
		bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 &&
		bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
		return "image/gif";
	}
	if (bytes.length >= 12 &&
		bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
		bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
		return "image/webp";
	}
	return null;
}

async function streamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of stream) chunks.push(chunk);
	const total = chunks.reduce((n, c) => n + c.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

export const profileRoutes = () => {
	const app = new Hono<AppEnv>();

	app.get("/profile", requireAuth, noStore, (c) =>
		c.var.inertia.render("Profile", {
			uploadsEnabled: getConfig(c.env).upload.enabled,
		}),
	);

	app.post("/profile/avatar", requireAuth, async (c) => {
		if (!getConfig(c.env).upload.enabled) {
			return new Response(
				JSON.stringify({ error: "File uploads are disabled on this instance." }),
				{ status: 503, headers: { "content-type": "application/json" } },
			);
		}
		const user = c.var.user;
		if (!user) return new Response("Unauthorized", { status: 401 });

		let form: FormData;
		try {
			form = await c.req.formData();
		} catch {
			return new Response("Malformed multipart request", { status: 400 });
		}
		const file = form.get("avatar");
		if (!(file instanceof Blob)) {
			return new Response("No file uploaded", { status: 422 });
		}

		// Raster-only: SVG can carry inline scripts — keeping avatars raster
		// avoids serving attacker-controlled scripts from our origin.
		if (!AVATAR_TYPES.includes(file.type)) {
			return new Response("Only PNG, JPEG, GIF, or WebP images are allowed", {
				status: 422,
			});
		}
		// 10 MB raw cap — the stored copy is far smaller after resize.
		if (file.size > 10 * 1024 * 1024) {
			return new Response("Avatar image must be under 10 MB", { status: 413 });
		}

		const bytes = new Uint8Array(await file.arrayBuffer());
		const sniffed = sniffImageType(bytes);
		if (!sniffed || !AVATAR_TYPES.includes(sniffed)) {
			return new Response("Could not decode the image", { status: 422 });
		}

		// Resize → 256×256 WebP via Cloudflare Images when bound (production
		// Workers); otherwise keep the validated original (local dev, tests).
		let out: Uint8Array = bytes;
		let filetype = sniffed;
		const images = c.env?.IMAGES;
		if (images) {
			try {
				// DOM <-> workers-types streams are structurally identical at
				// runtime; only the static types differ (BYOB reader shape).
				type ImagesInput = Parameters<ImagesBinding["input"]>[0];
				const result = await images
					.input(new Blob([bytes]).stream() as unknown as ImagesInput)
					.transform({ width: 256, height: 256, fit: "scale-down" })
					.output({ format: "image/webp" });
				out = await streamToBytes(
					result.image() as unknown as ReadableStream<Uint8Array>,
				);
				filetype = result.contentType() || "image/webp";
			} catch (err) {
				console.error("[avatar] image transform failed, storing original:", err);
			}
		}
		const id = generateUploadId();
		await c.var.storage.write(id, out);
		await c.var.db.insertUpload(
			id,
			out.byteLength,
			JSON.stringify({ filetype }),
			user.id,
			id,
			null,
		);
		await c.var.db.updateUserAvatar(`/uploads/${id}`, user.id);
		return new Response(null, { status: 204 });
	});

	app.patch("/profile", requireAuth, validateJson(infoBody), async (c) => {
		const user = c.var.user;
		if (!user) return new Response("Unauthorized", { status: 401 });
		const body = c.req.valid("json") as InfoBody;
		const existing = await c.var.db.findUserByEmail(body.email);
		if (existing && existing.id !== user.id) {
			return c.var.inertia.error("Profile", {
				email: "That email is already registered.",
			});
		}
		try {
			await c.var.db.updateUserProfile(body.name, body.email, user.id);
		} catch {
			return c.var.inertia.error("Profile", {
				email: "That email is already registered.",
			});
		}
		if (c.var.sessionToken)
			await setFlash(c.var.db, c.var.sessionToken, { success: "Profile updated." });
		return c.var.inertia.redirect("/profile");
	});

	app.post(
		"/profile/password",
		requireAuth,
		validateJson(passwordBody),
		async (c) => {
			const user = c.var.user;
			if (!user) return new Response("Unauthorized", { status: 401 });
			const body = c.req.valid("json") as PasswordBody;
			if (body.password !== body.passwordConfirmation) {
				return c.var.inertia.error("Profile", {
					password: "Password confirmation does not match.",
				});
			}
			const full = await c.var.db.findUserById(user.id);
			if (!full) return new Response("Unauthorized", { status: 401 });
			if (!(await verifyPassword(body.currentPassword, full.passwordHash))) {
				return c.var.inertia.error("Profile", {
					currentPassword: "Your current password is incorrect.",
				});
			}
			const passwordHash = await hashPassword(body.password);
			await c.var.db.updateUserPassword(passwordHash, user.id);
			if (c.var.sessionToken) {
				await deleteOtherSessionsByToken(c.var.db, c.var.sessionToken, user.id);
				await setFlash(c.var.db, c.var.sessionToken, { success: "Password updated." });
			}
			return c.var.inertia.redirect("/profile");
		},
	);

	return app;
};
