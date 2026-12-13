/**
 * Auth routes: register / login / logout / forgot-password / reset-password —
 * page renders (GET) and form actions (POST) for the auth flow live together.
 * Schema validation maps to 422 page payloads (see server/app.ts).
 * Auth endpoints are rate-limited (brute-force protection).
 */
import { Type as t, type Static } from "@sinclair/typebox";
import { Hono } from "hono";
import {
	clearPasswordResets,
	clearSessionCookie,
	createEmailVerification,
	createPasswordReset,
	createSession,
	deleteSessionByToken,
	guestOnly,
	hashPassword,
	isLegacyPasswordHash,
	requireAuth,
	setFlash,
	setSessionCookie,
	verifyEmailToken,
	verifyPassword,
	verifyPasswordReset,
} from "../auth";
import { getConfig } from "../config";
import type { AppEnv } from "../inertia-middleware";
import { noStore } from "../cache";
import { sendMail } from "../mailer";
import { rateLimit } from "../rate-limit";
import { validateJson } from "../validation";
// `additionalProperties: false` keeps the strict-by-default behavior Elysia's
// TypeBox wrapper had (plain @sinclair/typebox allows extra props).
const registerBody = t.Object(
	{
		name: t.String({ minLength: 2, maxLength: 80 }),
		email: t.String({ format: "email" }),
		password: t.String({ minLength: 8, maxLength: 72 }),
	},
	{ additionalProperties: false },
);
const loginBody = t.Object(
	{
		email: t.String({ format: "email" }),
		password: t.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);
const forgotPasswordBody = t.Object(
	{ email: t.String({ format: "email" }) },
	{ additionalProperties: false },
);
const resetPasswordBody = t.Object(
	{
		email: t.String({ format: "email" }),
		token: t.String({ minLength: 1 }),
		password: t.String({ minLength: 8, maxLength: 72 }),
		passwordConfirmation: t.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);

type RegisterBody = Static<typeof registerBody>;
type LoginBody = Static<typeof loginBody>;
type ForgotPasswordBody = Static<typeof forgotPasswordBody>;
type ResetPasswordBody = Static<typeof resetPasswordBody>;

/** One-shot notice shown on the login page after redirects with ?notice=. */
const LOGIN_NOTICES: Record<string, string> = {
	password_reset: "Your password has been updated. Please sign in.",
	google_failed: "Google sign-in failed. Please try again or use email.",
	email_verified: "Your email has been verified. Please sign in.",
	invalid_verification: "This verification link is invalid or has expired.",
};

/**
 * Friendly per-field messages. TypeBox surfaces raw messages (e.g. "Expected
 * string length greater or equal to 2"), so we map by the failing field path.
 */
export const VALIDATION_MESSAGES: Record<string, string> = {
	"/name": "Name must be at least 2 characters.",
	"/email": "Enter a valid email address.",
	"/password": "Password must be at least 8 characters.",
	"/passwordConfirmation": "Confirm your password.",
	"/token": "The reset token is missing.",
};

export const authRoutes = () => {
	const app = new Hono<AppEnv>();

	app.use((c, next) => {
		const cfg = getConfig(c.env);
		return rateLimit({
			max: cfg.rateLimit.authMax,
			windowSeconds: cfg.rateLimit.authWindow,
			// Sub-app mounted at "/" — without a path filter this limiter
			// throttles every route (see rate-limit.ts).
			paths: [
				"/login",
				"/register",
				"/forgot-password",
				"/reset-password",
				"/logout",
			],
		})(c, next);
	});

	app.get("/login", guestOnly, noStore, (c) => {
		const noticeParam = c.req.query("notice");
		return c.var.inertia.render("Login", {
			googleEnabled: Boolean(getConfig(c.env).google.clientId),
			notice: noticeParam ? (LOGIN_NOTICES[noticeParam] ?? null) : null,
		});
	});
	app.get("/register", guestOnly, noStore, (c) =>
		c.var.inertia.render("Register", {
			googleEnabled: Boolean(getConfig(c.env).google.clientId),
		}),
	);
	app.get("/forgot-password", guestOnly, noStore, (c) =>
		c.var.inertia.render("ForgotPassword"),
	);
	app.get("/reset-password", guestOnly, noStore, (c) =>
		c.var.inertia.render("ResetPassword", {
			email: c.req.query("email") ?? "",
			token: c.req.query("token") ?? "",
		}),
	);

	app.post("/register", validateJson(registerBody), async (c) => {
		const db = c.var.db;
		const cfg = getConfig(c.env);
		const body = c.req.valid("json") as RegisterBody;
		const page = c.var.inertia;
		if (await db.findUserByEmail(body.email)) {
			return page.error("Register", {
				email: "That email is already registered.",
			});
		}
		const passwordHash = await hashPassword(body.password);
		const user = await db.createUser(body.name, body.email, passwordHash);
		if (!user)
			return page.error("Register", {
				email: "Could not create your account.",
			});
		// Rotate the session cookie if one exists (session fixation defense).
		if (c.var.sessionToken) await deleteSessionByToken(db, c.var.sessionToken);
		const session = await createSession(db, user.id);
		setSessionCookie(c, session.token, session.expiresAt, cfg.isProd);
		// Send verification email (best-effort — don't block registration).
		const token = await createEmailVerification(db, user.id);
		const link = `${cfg.appUrl}/verify-email?token=${token}`;
		await sendMail(
			{
				to: body.email,
				subject: "Verify your email",
				text: `Welcome to Dulak!\n\nPlease verify your email address:\n${link}\n\nThis link expires in 24 hours.`,
				html: `<p>Welcome to Dulak!</p><p><a href="${link}">Verify your email</a></p><p>This link expires in 24 hours.</p>`,
			},
			c.env,
		).catch((err) =>
			console.error("[mail] failed to send verification email:", err),
		);
		return page.redirect("/dashboard");
	});

	app.post("/login", validateJson(loginBody), async (c) => {
		const db = c.var.db;
		const cfg = getConfig(c.env);
		const body = c.req.valid("json") as LoginBody;
		const page = c.var.inertia;
		const user = await db.findUserByEmail(body.email);
		if (!user || !(await verifyPassword(body.password, user.passwordHash))) {
			return page.error("Login", {
				email: "These credentials do not match our records.",
			});
		}
		// Transparent upgrade for pre-migration argon2id hashes.
		if (isLegacyPasswordHash(user.passwordHash)) {
			await db.updateUserPassword(await hashPassword(body.password), user.id);
		}
		// Rotate the session cookie if one exists (session fixation defense).
		if (c.var.sessionToken) await deleteSessionByToken(db, c.var.sessionToken);
		const session = await createSession(db, user.id);
		setSessionCookie(c, session.token, session.expiresAt, cfg.isProd);
		await setFlash(db, session.token, { success: `Welcome back, ${user.name}!` });
		return page.redirect("/dashboard");
	});

	app.post("/logout", requireAuth, async (c) => {
		if (c.var.sessionToken) await deleteSessionByToken(c.var.db, c.var.sessionToken);
		clearSessionCookie(c, getConfig(c.env).isProd);
		return c.var.inertia.redirect("/login");
	});

	app.post("/forgot-password", validateJson(forgotPasswordBody), async (c) => {
		const db = c.var.db;
		const body = c.req.valid("json") as ForgotPasswordBody;
		// Always answer the same way (no user enumeration); the reset email
		// is only sent when the account exists.
		const user = await db.findUserByEmail(body.email);
		if (user) {
			const cfg = getConfig(c.env);
			const token = await createPasswordReset(db, user.email);
			const link = `${cfg.appUrl}/reset-password?email=${encodeURIComponent(user.email)}&token=${token}`;
			await sendMail(
				{
					to: user.email,
					subject: "Reset your password",
					text: `Reset your password:\n${link}\n\nThis link expires in 60 minutes.`,
					html: `<p>We received a request to reset your password.</p><p><a href="${link}">Reset password</a></p><p>This link expires in 60 minutes. If you did not request this, you can ignore this email.</p>`,
				},
				c.env,
			).catch((err) =>
				console.error("[mail] failed to send reset email:", err),
			);
		}
		return c.var.inertia.render("ForgotPassword", { status: "sent" });
	});

	app.post("/reset-password", validateJson(resetPasswordBody), async (c) => {
		const db = c.var.db;
		const body = c.req.valid("json") as ResetPasswordBody;
		const page = c.var.inertia;
		if (body.password !== body.passwordConfirmation) {
			return page.error("ResetPassword", {
				password: "Password confirmation does not match.",
			});
		}
		const valid = await verifyPasswordReset(db, body.email, body.token);
		const user = valid ? await db.findUserByEmail(body.email) : null;
		if (!user) {
			return page.error("ResetPassword", {
				token: "This reset link is invalid or has expired.",
			});
		}
		const passwordHash = await hashPassword(body.password);
		await db.updateUserPassword(passwordHash, user.id);
		await clearPasswordResets(db, user.email);
		return page.redirect("/login?notice=password_reset");
	});
	// GET /verify-email?token=... — verify email address, redirect to login.
	app.get("/verify-email", async (c) => {
		const token = c.req.query("token") ?? "";
		const userId = await verifyEmailToken(c.var.db, token);
		if (!userId) {
			return c.var.inertia.redirect("/login?notice=invalid_verification");
		}
		return c.var.inertia.redirect("/login?notice=email_verified");
	});

	return app;
};
