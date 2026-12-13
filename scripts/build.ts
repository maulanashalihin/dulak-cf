/**
 * `bun run build` — prebuild client assets for production.
 * Assets land in dist/ with content-hashed names, dist/manifest.json,
 * and the generated `src/server/manifest.gen.ts` consumed by the Worker.
 */
import { buildClientAssets } from './build-client'

await buildClientAssets()
