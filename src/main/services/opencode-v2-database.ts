import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { OpenCodeMajor } from '../../shared/opencode'

function dataDirectory(env: NodeJS.ProcessEnv): string {
  return resolve(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode')
}

function sameDatabase(first: string, second: string): boolean {
  if (first === second) return true
  if (!existsSync(first) || !existsSync(second)) return false
  const source = statSync(first)
  const destination = statSync(second)
  return source.dev === destination.dev && source.ino === destination.ino
}

export async function configureOpenCodeDatabase(env: NodeJS.ProcessEnv, major: OpenCodeMajor): Promise<void> {
  if (env.OC_ORCHESTRATOR_OPENCODE_V2_CANONICAL_DB !== '1') {
    if (major === 2) env.OPENCODE_DB = await prepareV2Database(env)
    return
  }

  const data = dataDirectory(env)
  const canonical = join(data, 'opencode.db')
  if (major === 2) {
    await requireMigratedV2Database(canonical)
    env.OPENCODE_DB = canonical
    return
  }

  const legacy = join(data, 'opencode-v1.db')
  if (!existsSync(legacy) || sameDatabase(legacy, canonical)) {
    throw new Error(`Place the separate OpenCode 1 database at ${legacy} before starting OpenCode 1 in OCO`)
  }
  env.OPENCODE_DB = legacy
}

async function requireMigratedV2Database(path: string): Promise<void> {
  const error = `Place your migrated OpenCode 2 database at ${path} to use OC_ORCHESTRATOR_OPENCODE_V2_CANONICAL_DB`
  if (!existsSync(path)) throw new Error(error)

  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name))
    if (!tables.has('session_v2') || !tables.has('session_message')) throw new Error(error)
    if (tables.has('session')) {
      const migration = tables.has('kv') && db.prepare(`
        SELECT json_extract(value, '$.phase') AS phase FROM kv WHERE key = 'migration.v1-v2'
      `).get()
      if (!migration || migration.phase !== 'completed') throw new Error(error)
    }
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
