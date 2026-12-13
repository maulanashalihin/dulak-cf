/**
 * `bun run db:seed [email] [password] [role]` — create a demo user.
 * Defaults: demo@example.com / password123 / user.
 * Example: bun run db:seed admin@example.com admin123 admin
 *
 * Bun-side tooling: uses the local bun:sqlite driver (same file the dev
 * server opens). For Workers production, create users via the app or
 * `wrangler d1 execute`.
 */
import { bunSqliteDb } from '../src/dev-db'
import { hashPassword } from '../src/server/crypto'

const email = process.argv[2] ?? 'demo@example.com'
const password = process.argv[3] ?? 'password123'
const role = (process.argv[4] ?? 'user').toLowerCase()

if (role !== 'user' && role !== 'admin') {
  console.error('Role must be "user" or "admin".')
  process.exit(1)
}

const db = bunSqliteDb(process.env.DATABASE_PATH ?? './data/app.sqlite')

if (await db.findUserByEmail(email)) {
  console.log(`User ${email} already exists.`)
  process.exit(0)
}

const passwordHash = await hashPassword(password)
await db.createUserWithRole('Demo User', email, passwordHash, role as 'user' | 'admin')
console.log(`Seeded ${email} (password: ${password}, role: ${role})`)
process.exit(0)
