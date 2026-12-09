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
      env: { XDG_DATA_HOME: root } as NodeJS.ProcessEnv,
      canonical: join(data, 'opencode.db'),
      legacy: join(data, 'opencode-v1.db'),
      split: join(data, 'opencode-v2.db')
    }
  }

  it('reserves opencode.db for V2 on a fresh setup with both versions', async () => {
    const { env, canonical, legacy } = fixture()
    const v1Only = { ...env }
    await configureOpenCodeDatabase(v1Only, 1, false)
    expect(v1Only.OPENCODE_DB).toBeUndefined()

    new DatabaseSync(canonical).close()
    const v1 = { ...env }
    const v2 = { ...env }
    await Promise.all([configureOpenCodeDatabase(v1, 1), configureOpenCodeDatabase(v2, 2)])
    expect(v1.OPENCODE_DB).toBe(legacy)
    expect(v2.OPENCODE_DB).toBe(canonical)
  })

  it('keeps the split layout when the standard path still holds V1 history', async () => {
    const { env, canonical, split } = fixture()
    const db = new DatabaseSync(canonical)
    db.exec('CREATE TABLE session (id TEXT); INSERT INTO session VALUES (\'legacy\')')
    db.close()
    new DatabaseSync(split).close()

    const v1 = { ...env }
    const v2 = { ...env }
    await configureOpenCodeDatabase(v1, 1)
    await configureOpenCodeDatabase(v2, 2)
    expect(v1.OPENCODE_DB).toBeUndefined()
    expect(v2.OPENCODE_DB).toBe(split)
  })

  it('keeps the split V2 history when both V2 databases exist', async () => {
    const { env, canonical, legacy, split } = fixture()
    const db = new DatabaseSync(canonical)
    db.exec('CREATE TABLE session_v2 (id TEXT); CREATE TABLE session_message (id TEXT)')
    db.close()

    const v1 = { ...env }
    await configureOpenCodeDatabase(v1, 1)
    expect(v1.OPENCODE_DB).toBe(legacy)
    const v2 = { ...env }
    await configureOpenCodeDatabase(v2, 2)
    expect(v2.OPENCODE_DB).toBe(canonical)

    new DatabaseSync(split).close()
    new DatabaseSync(legacy).close()
    const splitV2 = { ...env }
    await configureOpenCodeDatabase(splitV2, 2)
    expect(splitV2.OPENCODE_DB).toBe(split)
  })

  it('requires a prepared V2 database when the standard path is forced', async () => {
    const { env, canonical } = fixture()
    env.OC_ORCHESTRATOR_OPENCODE_V2_CANONICAL_DB = '1'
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
    env.OC_ORCHESTRATOR_OPENCODE_V2_CANONICAL_DB = '1'
    new DatabaseSync(canonical).close()
    await expect(configureOpenCodeDatabase(env, 1)).rejects.toThrow('separate OpenCode 1 database')
    linkSync(canonical, legacy)
    await expect(configureOpenCodeDatabase(env, 1)).rejects.toThrow('separate OpenCode 1 database')
  })
})
