import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { getValidatedEnv } from './env.ts'

let singleton: { db: DatabaseSync; path: string } | undefined

export function findMigrationsDir(): string {
  const entry = path.dirname(path.resolve(process.argv[1] || '.'))
  const candidates = [
    path.join(entry, 'db/migrations'),
    path.join(entry, '.output/server/db/migrations'),
    fileURLToPath(new URL('../../db/migrations/', import.meta.url)),
    path.resolve('db/migrations'),
  ]
  const dir = candidates.find(candidate => fs.existsSync(path.join(candidate, '0000_auth_and_tenants.sql')))
  if (!dir) throw new Error('Missing R31 migration files. Deploy the complete build output.')
  return dir
}

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function applySqlMigrations(db: DatabaseSync, migrationsDir = findMigrationsDir()): string[] {
  const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort()
  if (files.length === 0) throw new Error('No R31 database migrations found')
  if (files.includes('0000_auth_and_tenants.sql')) {
    if (files.length < 18 || files.some((file, i) => !file.startsWith(String(i).padStart(4, '0') + '_'))) {
      throw new Error('Incomplete or out-of-order R31 migration package')
    }
  }
  const plan = files.map(name => {
    const sql = fs.readFileSync(path.join(migrationsDir, name), 'utf8')
    return { name, sql, digest: createHash('sha256').update(sql).digest('hex') }
  })
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;')
  return transaction(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS _r31_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL, digest TEXT)')
    const columns = db.prepare('PRAGMA table_info(_r31_migrations)').all()
    if (!columns.some(c => c.name === 'digest')) db.exec('ALTER TABLE _r31_migrations ADD COLUMN digest TEXT')
    const history = db.prepare('SELECT name, digest FROM _r31_migrations ORDER BY name').all()
    // Existing installations predate checksums. Pin their ordered history once on upgrade.
    for (const [i, entry] of history.entries()) {
      const next = plan[i]
      if (!next || next.name !== entry.name || (entry.digest !== null && entry.digest !== next.digest)) {
        throw new Error('R31 migration history mismatch at ' + entry.name)
      }
      if (entry.digest === null) {
        db.prepare('UPDATE _r31_migrations SET digest = ? WHERE name = ?').run(next.digest, next.name)
      }
    }
    const applied: string[] = []
    const mark = db.prepare('INSERT INTO _r31_migrations (name, applied_at, digest) VALUES (?, ?, ?)')
    for (const file of plan.slice(history.length)) {
      db.exec(file.sql)
      mark.run(file.name, new Date().toISOString(), file.digest)
      applied.push(file.name)
    }
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('R31 foreign key check failed')
    return applied
  })
}

export function openDatabase(dbPath?: string): DatabaseSync {
  const filename = dbPath ?? getValidatedEnv().TERA_RJ_DB_PATH
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(filename)
  try {
    applySqlMigrations(db)
    for (const name of ['r31_tenants', 'r31_sessions', 'r31_api_keys', 'r31_workspace_settings', 'r31_bootstrap_limits']) {
      db.prepare(`SELECT 1 FROM ${name} LIMIT 0`)
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function getDatabase(): DatabaseSync {
  const filename = getValidatedEnv().TERA_RJ_DB_PATH
  if (singleton?.path === filename) return singleton.db
  resetDatabaseSingleton()
  const db = openDatabase(filename)
  singleton = { db, path: filename }
  return db
}

export function resetDatabaseSingleton(): void {
  singleton?.db.close()
  singleton = undefined
}
