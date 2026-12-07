import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { OpenCodeInstallation, OpenCodeMajor } from '../../shared/opencode'

const runFile = promisify(execFile)
const INSTALLATION_CACHE_MS = 5_000

export interface OpenCodeExecutable extends OpenCodeInstallation {
  command: string
}

export function opencodeEnvironment(command: string): NodeJS.ProcessEnv {
  const home = homedir()
  const path = [
    ...(process.env.PATH?.split(delimiter) ?? []),
    join(home, '.opencode', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'
  ]
  if (command.includes('/') && existsSync(command)) path.unshift(dirname(command))
  return { ...process.env, PATH: [...new Set(path.filter(Boolean))].join(delimiter) }
}

let pending: Promise<OpenCodeExecutable[]> | undefined
let cached: { installations: OpenCodeExecutable[]; expiresAt: number } | undefined

export function detectOpenCode(): Promise<OpenCodeExecutable[]> {
  if (pending) return pending
  if (cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.installations)
  const primary = process.env.OPENCODE_PATH?.trim() || 'opencode'
  const v2 = process.env.OPENCODE_V2_PATH?.trim() || 'opencode2'
  pending = Promise.all([
    inspect(primary),
    ...(v2 === primary ? [] : [inspect(v2, 2)]),
    ...(!process.env.OPENCODE_V2_PATH && v2 !== primary && primary !== 'opencode-v2' ? [inspect('opencode-v2', 2)] : [])
  ]).then((results) => {
    const installations = results.filter((item): item is OpenCodeExecutable => !!item)
      .filter((item, index, all) => all.findIndex((other) => other.major === item.major) === index)
    cached = { installations, expiresAt: Date.now() + INSTALLATION_CACHE_MS }
    return installations
  }).finally(() => { pending = undefined })
  return pending
}

async function inspect(command: string, expected?: OpenCodeMajor): Promise<OpenCodeExecutable | undefined> {
  try {
    const { stdout } = await runFile(command, ['--version'], {
      env: opencodeEnvironment(command), timeout: 5_000, maxBuffer: 4096
    })
    const version = /^(?:opencode\s+)?v?(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)$/im.exec(stdout.trim())?.[1]
    if (!version) return
    let major: OpenCodeMajor | undefined
    if (version.startsWith('2.')) major = 2
    else if (version.startsWith('1.') || version.startsWith('0.0.0-compat-')) major = 1
    if (major && (!expected || expected === major)) return { command, major, version }
  } catch (error) {
    // An unavailable executable is omitted from the picker
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      console.warn('[OpenCode] Could not check the executable version', { command, error })
    }
  }
}
