---
name: r2-uploads
description: Enable file uploads (tus + avatars) on this Workers boilerplate by provisioning R2 (plus optional Images and Analytics Engine), wiring the bindings, and flipping UPLOADS_ENABLED. Use when the user asks to turn uploads on, store user files, or fix 503 "File uploads are disabled".
---

# r2-uploads

The boilerplate ships with uploads **disabled** (`UPLOADS_ENABLED=false`,
no R2/Images/Analytics bindings in `wrangler.jsonc`) so a fresh account
deploys with zero product opt-ins. Everything else is already wired: the
async `ByteStorage` interface (`src/server/storage.ts`) auto-selects R2
when the `UPLOADS` binding exists, the tus router + avatar endpoint sit
behind the `UPLOADS_ENABLED` kill-switch (503 while off), the Profile page
hides its uploader via the `uploadsEnabled` prop, and Google OAuth skips
its avatar download while off.

## Workflow

1. Confirm billing posture with the user: R2 has a free tier (10 GB-mo
   storage included), but enabling it requires accepting R2 terms in the
   dashboard. If they decline, stop — uploads stay off.
2. Enable R2: dash.cloudflare.com → R2 Object Storage → enable for the
   account. Verify with `bunx wrangler r2 bucket list` (must not error).
3. Create the bucket (once per project):
   `bunx wrangler r2 bucket create dulak-uploads`
   (rename in `wrangler.jsonc` first if they want another name).
4. Add the bindings to `wrangler.jsonc` (replace the NOTE comment above
   `d1_databases`):
   ```jsonc
   "r2_buckets": [{ "binding": "UPLOADS", "bucket_name": "dulak-uploads" }],
   ```
   Optional, same edit: `"images": { "binding": "IMAGES" }` (avatar
   resize-to-WebP in production; without it originals are stored as-is)
   and `"analytics_engine_datasets": [{ "binding": "ANALYTICS",
   "dataset": "dulak_metrics" }]` (fleet-wide request analytics; the
   `/metrics` text endpoint works without it).
5. Flip the kill-switch: `"UPLOADS_ENABLED": "true"` in `wrangler.jsonc`
   `[vars]`, and `UPLOADS_ENABLED=true` in `.env.example` + local `.env`
   (local dev uses disk/memory storage — no R2 needed).
6. Migrate nothing (no schema change — the `uploads` table already
   exists). Deploy: `bun run deploy`.
7. Verify end to end, in order:
   - `curl <APP_URL>/health` → 200.
   - tus: POST `/uploads` with `Tus-Resumable: 1.0.0` + `Upload-Length`
     (use an authed session cookie) → 201 + `Location`; PATCH bytes →
     204; GET the `Location` → same bytes back.
   - Avatar: upload a PNG via the Profile page → 204, dashboard shows
     `/uploads/<id>`, GET serves it as `image/webp` (Images bound) or
     the sniffed original (unbound).
   - `bun run test` stays green (the suite covers both the enabled
     path in `tests/tus.test.ts` and the 503 path in
     `tests/uploads-disabled.test.ts`).

## Gotchas (do not "fix" — design constraints)

- R2 has no append: `storage.append` is read-modify-write. Fine for
  avatars and tus chunks; multi-GB single uploads want R2 multipart
  (future work, out of scope for this skill).
- Without the `UPLOADS` binding the app falls back to per-isolate memory
  — uploads appear to work then vanish. That is why the kill-switch
  exists: never enable `UPLOADS_ENABLED` in production without R2 bound.
- `verifyChecksum` rejects MD5 (WebCrypto has no MD5) — use sha1+.
- Expired uploads are swept lazily on touch (HEAD/PATCH/GET/DELETE → 404
  + delete); `sweepExpired()` is exported for an optional cron trigger.
- Secrets reminder: bucket names and flags go in `wrangler.jsonc`; API
  tokens and OAuth secrets only via `bunx wrangler secret put`.
