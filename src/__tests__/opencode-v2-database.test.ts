import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { configureOpenCodeDatabase, prepareV2Database } from '../main/services/opencode-v2-database'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function temporaryDirectory() {
  const root = mkdtempSync(join(tmpdir(), 'oco-v2-snapshot-'))
  roots.push(root)
  return root
}

function fixture() {
  const root = temporaryDirectory()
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

describe('OpenCode 2 at the standard database path', () => {
  function fixture() {
    const root = temporaryDirectory()
    const data = join(root, 'opencode')
    mkdirSync(data)
    return {
      env: { XDG_DATA_HOME: root, OC_ORCHESTRATOR_OPENCODE_V2_CANONICAL_DB: '1' },
      canonical: join(data, 'opencode.db'),
      legacy: join(data, 'opencode-v1.db')
    }
  }

  it('requires a prepared V2 database and leaves an unmigrated database untouched', async () => {
    const { env, canonical } = fixture()
    await expect(configureOpenCodeDatabase(env, 2)).rejects.toThrow('Place your migrated OpenCode 2 database')
    expect(existsSync(canonical)).toBe(false)

    const db = new DatabaseSync(canonical)
    try {
      db.exec('CREATE TABLE session (id TEXT); INSERT INTO session VALUES (\'legacy\')')
      await expect(configureOpenCodeDatabase(env, 2)).rejects.toThrow('Place your migrated OpenCode 2 database')
      expect(db.prepare('SELECT id FROM session').get()).toEqual({ id: 'legacy' })

      db.exec('CREATE TABLE session_v2 (id TEXT); CREATE TABLE session_message (id TEXT)')
      db.exec('CREATE TABLE kv (key TEXT, value TEXT)')
      db.prepare('INSERT INTO kv VALUES (?, ?)').run('migration.v1-v2', '{"phase":"sessions"}')
      await expect(configureOpenCodeDatabase(env, 2)).rejects.toThrow('Place your migrated OpenCode 2 database')
    } finally {
      db.close()
    }
  })

  it('refuses to start V1 if its separate database is missing or aliases opencode.db', async () => {
    const { env, canonical, legacy } = fixture()
    new DatabaseSync(canonical).close()
    await expect(configureOpenCodeDatabase(env, 1)).rejects.toThrow('separate OpenCode 1 database')
    linkSync(canonical, legacy)
    await expect(configureOpenCodeDatabase(env, 1)).rejects.toThrow('separate OpenCode 1 database')
  })
})
