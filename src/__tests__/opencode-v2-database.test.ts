import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, linkSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { prepareV2Database } from '../main/services/opencode-v2-database'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'oco-v2-snapshot-'))
  roots.push(root)
  const env = { OPENCODE_DB: join(root, 'legacy.db'), OPENCODE_V2_DB: join(root, 'v2.db') }
  const db = new DatabaseSync(env.OPENCODE_DB)
  db.exec('CREATE TABLE history (text TEXT); INSERT INTO history VALUES (\'saved\')')
  return { root, env, db }
}

describe('OpenCode 2 history snapshot', () => {
  it('copies committed WAL history once and preserves both databases', async () => {
    const { env, db } = fixture()
    db.exec('PRAGMA journal_mode = WAL; INSERT INTO history VALUES (\'in WAL\')')
    try {
      const path = await prepareV2Database(env)
      expect(path).toBe(env.OPENCODE_V2_DB)
      expect(statSync(path).mode & 0o777).toBe(0o600)
      const target = new DatabaseSync(path)
      try {
        expect(target.prepare('SELECT text FROM history').all()).toEqual([{ text: 'saved' }, { text: 'in WAL' }])
        db.exec('INSERT INTO history VALUES (\'later\')')
        expect(await prepareV2Database(env)).toBe(path)
        expect(target.prepare('SELECT COUNT(*) AS count FROM history').get()).toEqual({ count: 2 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM history').get()).toEqual({ count: 3 })
      } finally {
        target.close()
      }
    } finally {
      db.close()
    }
  })

  it('keeps the event loop responsive while SQLite waits for the source lock', async () => {
    const { root, env, db } = fixture()
    db.exec('BEGIN EXCLUSIVE')
    const timer = setTimeout(() => db.exec('COMMIT'), 200)
    try {
      await expect(prepareV2Database(env)).resolves.toBe(env.OPENCODE_V2_DB)
      expect(readdirSync(root).some((name) => name.startsWith('.oco-opencode-'))).toBe(false)
    } finally {
      clearTimeout(timer)
      db.close()
    }
  })

  it('rejects the legacy path and hard links without replacing the source', async () => {
    const { env, db } = fixture()
    db.close()
    await expect(prepareV2Database({ ...env, OPENCODE_V2_DB: env.OPENCODE_DB })).rejects.toThrow('different file')
    linkSync(env.OPENCODE_DB, env.OPENCODE_V2_DB)
    await expect(prepareV2Database(env)).rejects.toThrow('different file')
    expect(existsSync(env.OPENCODE_DB)).toBe(true)
  })
})
