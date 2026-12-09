import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { OpenCodeMajor } from '../../shared/opencode'

function dataDirectory(env: NodeJS.ProcessEnv): string {
  return resolve(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode')
}

function sameDatabase(first: string, second: string): boolean {
  if (first === ':memory:' || second === ':memory:') return false
  if (first === second) return true
  if (!existsSync(first) || !existsSync(second)) return false
  const source = statSync(first)
  const destination = statSync(second)
  return source.dev === destination.dev && source.ino === destination.ino
}

export async function configureOpenCodeDatabase(
  env: NodeJS.ProcessEnv, major: OpenCodeMajor, v2Installed = true
): Promise<void> {
  const data = dataDirectory(env)
  const canonical = join(data, 'opencode.db')
  const legacy = join(data, 'opencode-v1.db')
  const split = join(data, 'opencode-v2.db')

  if (env.OC_ORCHESTRATOR_OPENCODE_V2_CANONICAL_DB === '1') {
    if (major === 2) {
      if (await readCanonicalDatabase(canonical) !== 'v2') {
        throw new Error(`Place your migrated OpenCode 2 database at ${canonical} to use OC_ORCHESTRATOR_OPENCODE_V2_CANONICAL_DB`)
      }
      env.OPENCODE_DB = canonical
    } else {
      if (!existsSync(legacy) || sameDatabase(legacy, canonical)) {
        throw new Error(`Place the separate OpenCode 1 database at ${legacy} before starting OpenCode 1 in OCO`)
      }
      env.OPENCODE_DB = legacy
    }
    return
  }

  const v1Override = databaseOverride(data, env.OPENCODE_DB)
  const v2Override = databaseOverride(data, env.OPENCODE_V2_DB)
  const layout = !v1Override || sameDatabase(v1Override, canonical) || (major === 2 && !v2Override)
    ? await readCanonicalDatabase(canonical)
    : undefined
  const canonicalIsV2 = layout === 'v2' || layout === 'v2-migrating'
  const hasSplit = existsSync(split)
  const reserveCanonicalForV2 = layout === 'empty' && v2Installed && !hasSplit && !v1Override && !v2Override
  const useSeparateV1 = canonicalIsV2 || (layout === 'empty' && (existsSync(legacy) || reserveCanonicalForV2))
  const v1Path = v1Override ?? (useSeparateV1 ? legacy : canonical)
  // An existing split database may contain history that isn't in opencode.db
  const useCanonicalV2 = !v2Override && !hasSplit && (canonicalIsV2 || reserveCanonicalForV2)
  const v2Path = v2Override ?? (useCanonicalV2 ? canonical : split)

  if (sameDatabase(v1Path, v2Path) || (major === 1 && canonicalIsV2 && sameDatabase(v1Path, canonical))) {
    throw new Error(`OpenCode 1 and OpenCode 2 need separate databases. Check the database paths in ${data}.`)
  }
  if (major === 1) {
    if (!v1Override && useSeparateV1) env.OPENCODE_DB = legacy
    return
  }

  env.OPENCODE_DB = useCanonicalV2
    ? canonical
    : await prepareV2Database({ ...env, OPENCODE_DB: v1Path, OPENCODE_V2_DB: v2Path })
}

function databaseOverride(data: string, path: string | undefined): string | undefined {
  if (!path) return
  return path === ':memory:' ? path : resolve(data, path)
}

async function readCanonicalDatabase(path: string): Promise<'empty' | 'v1' | 'v2' | 'v2-migrating'> {
  if (!existsSync(path)) return 'empty'
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name))
    if (tables.size === 0) return 'empty'
    if (!tables.has('session_v2')) return 'v1'
    if (!tables.has('session_message')) return 'v2-migrating'
    if (!tables.has('session')) return 'v2'
    const migration = tables.has('kv') && db.prepare(`
      SELECT json_extract(value, '$.phase') AS phase FROM kv WHERE key = 'migration.v1-v2'
    `).get()
    return migration && migration.phase === 'completed' ? 'v2' : 'v2-migrating'
  } finally {
    db.close()
  }
}

export async function prepareV2Database(env: NodeJS.ProcessEnv): Promise<string> {
  const data = dataDirectory(env)
  const legacy = env.OPENCODE_DB === ':memory:' ? undefined : resolve(data, env.OPENCODE_DB || 'opencode.db')
  if (env.OPENCODE_V2_DB === ':memory:') return ':memory:'
  const target = resolve(data, env.OPENCODE_V2_DB || 'opencode-v2.db')
  if (legacy && sameDatabase(legacy, target)) {
    throw new Error('Set OPENCODE_V2_DB to a different file from the OpenCode 1 database')
  }
  if (existsSync(target)) return target

  mkdirSync(dirname(target), { recursive: true })
  if (!legacy || !existsSync(legacy)) return target

  const staging = mkdtempSync(join(dirname(target), '.oco-opencode-'))
  const snapshot = join(staging, 'snapshot.db')
  try {
    await new Promise<void>((resolve, reject) => {
      const worker = new Worker(`
        const { workerData } = require('node:worker_threads')
        const { DatabaseSync } = require('node:sqlite')
        const db = new DatabaseSync(workerData.legacy, { readOnly: true })
        try {
          // SQLite includes committed history that still lives in the WAL
          db.exec('PRAGMA busy_timeout = 5000')
          db.prepare('VACUUM INTO ?').run(workerData.snapshot)
        } finally {
          db.close()
        }
      `, { eval: true, workerData: { legacy, snapshot } })
      worker.once('error', reject)
      worker.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`OpenCode history snapshot worker exited with code ${code}`)))
    })
    chmodSync(snapshot, 0o600)
    try {
      linkSync(snapshot, target)
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error
      if (!existsSync(target)) throw error
      return prepareV2Database(env)
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return target
}
