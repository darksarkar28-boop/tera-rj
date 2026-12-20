import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getValidatedEnv } from './env.ts'

let singletonDb: DatabaseSync | null = null
let singletonPath: string | null = null

export function findMigrationsDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'db/migrations'),
    path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../db/migrations'),
  ]
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir
  }
  return candidates[0]
}

export function applySqlMigrations(db: DatabaseSync, migrationsDir = findMigrationsDir()): string[] {
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS _r31_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `)
  if (!fs.existsSync(migrationsDir)) return []
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
  const applied: string[] = []
  const checkStmt = db.prepare('SELECT name FROM _r31_migrations WHERE name = ?')
  const markStmt = db.prepare('INSERT OR IGNORE INTO _r31_migrations (name, applied_at) VALUES (?, ?)')

  for (const file of files) {
    const existing = checkStmt.get(file)
    if (existing) continue
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8')
    db.exec(sql)
    markStmt.run(file, new Date().toISOString())
    applied.push(file)
  }
  return applied
}

export function openDatabase(dbPath?: string): DatabaseSync {
  const resolvedPath = dbPath ?? getValidatedEnv().TERA_RJ_DB_PATH
  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(resolvedPath)), { recursive: true })
  }
  const db = new DatabaseSync(resolvedPath)
  applySqlMigrations(db)
  return db
}

export function getDatabase(): DatabaseSync {
  const resolvedPath = getValidatedEnv().TERA_RJ_DB_PATH
  if (singletonDb && singletonPath === resolvedPath) return singletonDb
  if (singletonDb) {
    try { singletonDb.close() } catch { /* ignore close error */ }
  }
  singletonDb = openDatabase(resolvedPath)
  singletonPath = resolvedPath
  return singletonDb
}

export function resetDatabaseSingleton(): void {
  if (singletonDb) {
    try { singletonDb.close() } catch { /* ignore close error */ }
  }
  singletonDb = null
  singletonPath = null
}
