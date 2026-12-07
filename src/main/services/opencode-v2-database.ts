import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'

export async function prepareV2Database(env: NodeJS.ProcessEnv): Promise<string> {
  const data = join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode')
  const legacy = env.OPENCODE_DB === ':memory:' ? undefined : resolve(data, env.OPENCODE_DB || 'opencode.db')
  if (env.OPENCODE_V2_DB === ':memory:') return ':memory:'
  const target = resolve(data, env.OPENCODE_V2_DB || 'opencode-v2.db')
  if (legacy === target) throw new Error('Set OPENCODE_V2_DB to a different file from the OpenCode 1 database')
  if (existsSync(target)) {
    if (legacy && existsSync(legacy)) {
      const source = statSync(legacy)
      const dest = statSync(target)
      if (source.dev === dest.dev && source.ino === dest.ino) {
        throw new Error('Set OPENCODE_V2_DB to a different file from the OpenCode 1 database')
      }
    }
    return target
  }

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
