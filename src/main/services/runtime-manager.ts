import { createOpencodeClient } from '@opencode-ai/sdk/v2/client'
import { app, BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, createConnection } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { OpenCodeInstallation, OpenCodeMajor } from '../../shared/opencode'
import { preferredOpenCodeMajor, SETTINGS_STORAGE_KEY } from '../../shared/settings'
import { database } from './database'
import { detectOpenCode, opencodeEnvironment, type OpenCodeExecutable } from './opencode-installations'
import { createReleasedOpenCode, waitForV2Migration } from './opencode-v2'
import { configureOpenCodeDatabase } from './opencode-v2-database'
import type { RuntimeClient } from './runtime-client'
import {
  createCompatTransport,
  hasMessagePersistence,
  installMessagePersistenceCompat,
  readRuntimeHealth
} from './opencode-compat'

export interface RuntimeInfo {
  id: string
  directory: string
  serverUrl: string
  port: number
  major: OpenCodeMajor
  client: RuntimeClient
  close: () => void
  readVersion: () => Promise<string>
  startedAt: number
  lastActivityAt: number
  activeSessions: number
  healthy: boolean
  version?: string
  messagePersistenceCompat?: boolean
}

const HEALTH_CHECK_INTERVAL_MS = 30_000
const MAX_CONSECUTIVE_FAILURES = 3
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 5_000
const AUTO_RESTART_COOLDOWN_MS = 10_000
const CONFIG_RELOAD_TIMEOUT_MS = 5_000

interface AiConfigReloadResult {
  skippedBusy: string[]
  failed: string[]
}

interface OpencodeServer {
  url: string
  close: () => void
}

interface OpencodeServerOptions {
  executable: OpenCodeExecutable
  port: number
  timeout: number
  env: NodeJS.ProcessEnv
}

function formatOpencodeSpawnError(error: Error, command: string, env: NodeJS.ProcessEnv): Error {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return error

  return new Error(
    `Unable to start OpenCode server: could not find "${command}". ` +
      'Install opencode, set OPENCODE_PATH, or ensure PATH includes the opencode binary. ' +
      `PATH=${env.PATH ?? ''}`
  )
}

async function createManagedOpencodeServer(options: OpencodeServerOptions): Promise<OpencodeServer> {
  const { command, major } = options.executable
  const { env, port } = options
  const proc = spawn(command, ['serve', '--hostname=127.0.0.1', `--port=${port}`], { env })

  const url = await new Promise<string>((resolve, reject) => {
    let settled = false
    let output = ''
    let stdout = ''

    const done = (callback: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutId)
      callback()
    }

    const timeoutId = setTimeout(() => {
      done(() => reject(new Error(`Timeout waiting for server to start after ${options.timeout}ms`)))
    }, options.timeout)

    proc.stdout?.on('data', (chunk) => {
      if (settled) return
      const text = chunk.toString()
      output = (output + text).slice(-4096)
      const lines = (stdout + text).split('\n')
      stdout = lines.pop()?.slice(-4096) ?? ''
      for (const line of lines) {
        const match = /^(opencode )?server listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line.trim())
        if (!match) continue
        if (Boolean(match[1]) !== (major === 1) || match[2] !== `http://127.0.0.1:${port}`) {
          done(() => reject(new Error(`Unexpected startup banner for OpenCode ${options.executable.version}`)))
        } else done(() => resolve(match[2]))
        return
      }
    })

    proc.stderr?.on('data', (chunk) => {
      if (!settled) output = (output + chunk.toString()).slice(-4096)
    })

    proc.on('exit', (code) => {
      let message = `Server exited with code ${code}`
      if (output.trim()) message += `\nServer output: ${output}`
      done(() => reject(new Error(message)))
    })

    proc.on('error', (error) => {
      done(() => reject(formatOpencodeSpawnError(error, command, env)))
    })

  }).catch((error) => {
    proc.kill()
    throw error
  })

  return {
    url,
    close() {
      proc.kill()
    }
  }
}

/**
 * Manages OpenCode server processes and client connections.
 * Sessions share a server when their directories and OpenCode versions match.
 */
class RuntimeManager {
  private runtimes = new Map<string, RuntimeInfo>()
  private nextId = 1
  private healthCheckTimer: ReturnType<typeof setInterval> | null = null
  private consecutiveFailures = new Map<string, number>()
  private lastAutoRestart = new Map<string, number>()
  private pendingEnsure = new Map<string, Promise<RuntimeInfo>>()
  private pendingV2Startup: Promise<unknown> = Promise.resolve()

  async installations(): Promise<OpenCodeInstallation[]> {
    return (await detectOpenCode()).map(({ major, version }) => ({ major, version }))
  }

  private defaultMajor(): OpenCodeMajor {
    const stored = database.getPreference(SETTINGS_STORAGE_KEY)
    try {
      return preferredOpenCodeMajor(stored && JSON.parse(stored)?.defaultRuntimeMajor)
    } catch (error) {
      console.warn('[RuntimeManager] Could not read the default OpenCode version', { error })
      return 1
    }
  }

  /**
   * Start (or reuse) an OpenCode server for a project directory.
   * Returns a RuntimeInfo with the client ready to use.
   */
  async ensureRuntime(directory: string, major?: OpenCodeMajor): Promise<RuntimeInfo> {
    if (major !== undefined && major !== 1 && major !== 2) throw new Error('Invalid OpenCode version selection')
    const preferred = major ?? this.defaultMajor()
    const running = this.findByDirectory(directory, preferred)
    if (running) return running

    const installed = await detectOpenCode()
    const selected = installed.find((item) => item.major === preferred) ?? (major === undefined ? installed[0] : undefined)
    if (!selected) {
      throw new Error(major === 2 ? 'OpenCode 2 was not found. Install opencode2 or set OPENCODE_V2_PATH.'
        : 'OpenCode was not found. Install opencode or check OPENCODE_PATH.')
    }
    const existing = this.findByDirectory(directory, selected.major)
    if (existing) return existing

    const key = `${selected.major}:${directory}`
    const pending = this.pendingEnsure.get(key)
    if (pending) return pending

    // OpenCode 2 performs history migration in its server process
    const promise = selected.major === 2
      ? this.pendingV2Startup.catch(() => {}).then(() => this.spawnRuntime(directory, selected))
      : this.spawnRuntime(directory, selected, installed.some(({ major }) => major === 2))
    if (selected.major === 2) this.pendingV2Startup = promise
    this.pendingEnsure.set(key, promise)

    try {
      return await promise
    } finally {
      this.pendingEnsure.delete(key)
    }
  }

  private async spawnRuntime(directory: string, executable: OpenCodeExecutable, v2Installed = true): Promise<RuntimeInfo> {
    console.log(`[RuntimeManager] Starting server for ${directory}`)

    const scripts = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'scripts')
    const env = opencodeEnvironment(executable.command)
    env.OPENCODE_SESSION_ID = ''
    env.OCO_SESSION_ID = ''
    const major = executable.major
    await configureOpenCodeDatabase(env, major, v2Installed)
    let port = await this.getAvailablePort()
    const password = env.OPENCODE_PASSWORD || env.OPENCODE_SERVER_PASSWORD || randomBytes(32).toString('base64url')
    if (major === 2) {
      env.OPENCODE_PASSWORD = password
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ plugins: [{ package: join(scripts, 'session-identity-v2'),
        options: { server: `http://127.0.0.1:${port}` } }] })
    } else {
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ plugin: [pathToFileURL(join(scripts, 'session-identity.mjs')).href] })
    }
    let server = await createManagedOpencodeServer({ executable, port, timeout: 15000, env })
    const headers = env.OPENCODE_SERVER_PASSWORD ? {
      authorization: 'Basic ' + Buffer.from(`${env.OPENCODE_SERVER_USERNAME || 'opencode'}:${env.OPENCODE_SERVER_PASSWORD}`).toString('base64')
    } : undefined
    let client: RuntimeClient
    let readVersion: () => Promise<string>
    let version: string
    let messagePersistenceCompat = false
    const runtimeId = `runtime-${this.nextId++}`
    try {
      if (major === 2) {
        const released = createReleasedOpenCode(server.url, directory, password)
        client = released.client
        readVersion = released.checkHealth
        version = await readVersion()
        await waitForV2Migration(released.raw)
      } else {
        let legacy = createOpencodeClient({ baseUrl: server.url, directory, headers })
        readVersion = () => readRuntimeHealth(server.url, headers)
        version = await readVersion()
        if (!(await hasMessagePersistence(legacy))) {
          console.warn(`[RuntimeManager] Enabling message persistence compatibility for OpenCode ${version}`)
          const databasePath = await installMessagePersistenceCompat(executable.command, env)
          server.close()
          port = await this.getAvailablePort()
          server = await createManagedOpencodeServer({
            executable,
            port,
            timeout: 15000,
            env: { ...env, OPENCODE_DB: databasePath, OPENCODE_EXPERIMENTAL_WORKSPACES: '1' }
          })
          const transport = createCompatTransport((sessionID, error) => {
            console.error(`[RuntimeManager] Compatibility prompt failed for ${sessionID}`, error)
            this.broadcastToRenderer('opencode:event', {
              runtimeId,
              directory,
              event: {
                type: 'session.error',
                properties: {
                  sessionID,
                  error: { name: 'UnknownError', data: { message: String(error) } }
                }
              }
            })
          })
          const close = server.close
          server.close = () => {
            transport.close()
            close()
          }
          legacy = createOpencodeClient({
            baseUrl: server.url,
            directory,
            headers,
            fetch: transport.fetch
          })
          version = await readVersion()
          if (!(await hasMessagePersistence(legacy))) {
            throw new Error(`OpenCode ${version} still drops message parts with compatibility enabled`)
          }
          messagePersistenceCompat = true
        }
        client = legacy
      }
    } catch (error) {
      server.close()
      throw error
    }

    const runtime: RuntimeInfo = {
      id: runtimeId,
      directory,
      serverUrl: server.url,
      port,
      major,
      client,
      close: server.close,
      readVersion,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      activeSessions: 0,
      healthy: true,
      version,
      messagePersistenceCompat
    }

    this.runtimes.set(runtimeId, runtime)
    this.consecutiveFailures.set(runtimeId, 0)
    console.log(`[RuntimeManager] Server ready at ${server.url} for ${directory}`)

    this.broadcastToRenderer('runtime:started', {
      id: runtimeId,
      directory,
      serverUrl: server.url,
      version,
      major,
      messagePersistenceCompat
    })

    return runtime
  }

  /**
   * Start periodic health checks for all active runtimes.
   * Checks every 30 seconds; after 3 consecutive failures emits runtime:disconnected.
   */
  startHealthChecks(): void {
    if (this.healthCheckTimer) return

    console.log('[RuntimeManager] Starting periodic health checks')
    this.healthCheckTimer = setInterval(() => {
      this.runHealthChecks()
    }, HEALTH_CHECK_INTERVAL_MS)
  }

  /**
   * Stop periodic health checks.
   */
  stopHealthChecks(): void {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer)
      this.healthCheckTimer = null
    }
  }

  private async runHealthChecks(): Promise<void> {
    const entries = Array.from(this.runtimes.entries())

    await Promise.all(
      entries.map(async ([runtimeId, runtime]) => {
        // Skip runtimes that were removed while we were iterating
        if (!this.runtimes.has(runtimeId)) return

        try {
          await this.checkHealth(runtime)

          // Reset failure count on success
          this.consecutiveFailures.set(runtimeId, 0)

          if (!runtime.healthy) {
            runtime.healthy = true
            console.log(`[RuntimeManager] Runtime ${runtimeId} is healthy again`)
            this.broadcastToRenderer('runtime:healthy', { id: runtimeId })
          }
        } catch (error) {
          const failures = (this.consecutiveFailures.get(runtimeId) ?? 0) + 1
          this.consecutiveFailures.set(runtimeId, failures)

          runtime.healthy = false

          // Diagnose whether the port is still open (process alive but slow)
          // or nothing is listening (process dead)
          const portOpen = await this.isPortOpen(runtime.port)
          const uptimeSeconds = Math.round((Date.now() - runtime.startedAt) / 1000)

          console.warn(
            `[RuntimeManager] Health check failed for ${runtimeId} (${failures}/${MAX_CONSECUTIVE_FAILURES}):`,
            `port=${runtime.port} portOpen=${portOpen} uptime=${uptimeSeconds}s dir=${runtime.directory}`,
            error
          )

          this.broadcastToRenderer('runtime:unhealthy', {
            id: runtimeId,
            consecutiveFailures: failures
          })

          if (failures >= MAX_CONSECUTIVE_FAILURES) {
            console.error(
              `[RuntimeManager] Runtime ${runtimeId} disconnected after ${failures} consecutive failures` +
                ` (port=${runtime.port} portOpen=${portOpen})`
            )
            this.broadcastToRenderer('runtime:disconnected', {
              id: runtimeId,
              reason: 'health_check_failures',
              consecutiveFailures: failures
            })

            // Auto-restart if no active sessions and not recently restarted
            await this.tryAutoRestart(runtimeId, runtime, portOpen)
          }
        }
      })
    )
  }

  /**
   * Attempt to auto-restart a runtime that has exceeded the maximum consecutive
   * health check failures. Skips restart if the runtime has active sessions or
   * was recently restarted (within the cooldown period).
   */
  private async tryAutoRestart(
    runtimeId: string,
    runtime: RuntimeInfo,
    portOpen: boolean
  ): Promise<void> {
    const lastRestart = this.lastAutoRestart.get(runtimeId) ?? 0
    const sinceLastRestart = Date.now() - lastRestart

    if (sinceLastRestart < AUTO_RESTART_COOLDOWN_MS) {
      console.warn(
        `[RuntimeManager] Skipping auto-restart for ${runtimeId}: ` +
          `last restart was ${Math.round(sinceLastRestart / 1000)}s ago (cooldown: ${AUTO_RESTART_COOLDOWN_MS / 1000}s)`
      )
      return
    }

    if (runtime.activeSessions > 0) {
      console.warn(
        `[RuntimeManager] Skipping auto-restart for ${runtimeId}: ` +
          `${runtime.activeSessions} active session(s) — requires manual intervention`
      )
      this.broadcastToRenderer('runtime:restart-skipped', {
        id: runtimeId,
        reason: 'active_sessions',
        activeSessions: runtime.activeSessions
      })
      return
    }

    console.log(
      `[RuntimeManager] Auto-restarting ${runtimeId} (portOpen=${portOpen}, dir=${runtime.directory})`
    )
    this.lastAutoRestart.set(runtimeId, Date.now())

    try {
      const newRuntime = await this.restartRuntime(runtimeId)
      if (newRuntime) {
        console.log(
          `[RuntimeManager] Auto-restart succeeded: ${runtimeId} -> ${newRuntime.id} at port ${newRuntime.port}`
        )
        this.broadcastToRenderer('runtime:auto-restarted', {
          oldId: runtimeId,
          newId: newRuntime.id,
          directory: newRuntime.directory
        })
      }
    } catch (error) {
      console.error(`[RuntimeManager] Auto-restart failed for ${runtimeId}:`, error)
      this.broadcastToRenderer('runtime:restart-failed', {
        id: runtimeId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  /**
   * Quick TCP probe to check if anything is listening on the given port.
   * Distinguishes "process dead" (port closed) from "process overloaded" (port open but slow).
   */
  private isPortOpen(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port, timeout: 1_000 })
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('timeout', () => {
        socket.destroy()
        resolve(false)
      })
      socket.once('error', () => {
        socket.destroy()
        resolve(false)
      })
    })
  }

  /**
   * Handle an unexpected runtime crash. Broadcasts the event to the renderer.
   */
  handleCrash(runtimeId: string, exitCode?: number): void {
    const runtime = this.runtimes.get(runtimeId)
    if (!runtime) return

    console.error(`[RuntimeManager] Runtime ${runtimeId} crashed (exit code: ${exitCode ?? 'unknown'})`)

    runtime.healthy = false
    this.broadcastToRenderer('runtime:crashed', {
      id: runtimeId,
      directory: runtime.directory,
      exitCode
    })
  }

  /**
   * Restart a runtime by stopping it gracefully and re-creating it.
   */
  async restartRuntime(runtimeId: string): Promise<RuntimeInfo | undefined> {
    const runtime = this.runtimes.get(runtimeId)
    if (!runtime) return undefined

    const { directory } = runtime
    console.log(`[RuntimeManager] Restarting runtime ${runtimeId} for ${directory}`)

    await this.stopRuntime(runtimeId)
    return this.ensureRuntime(directory, runtime.major)
  }

  /**
   * Increment or decrement the active session count for a runtime.
   */
  updateSessionCount(runtimeId: string, delta: number): void {
    const runtime = this.runtimes.get(runtimeId)
    if (!runtime) return
    runtime.activeSessions = Math.max(0, runtime.activeSessions + delta)
    runtime.lastActivityAt = Date.now()
  }

  touchRuntimeActivity(runtimeId: string): void {
    const runtime = this.runtimes.get(runtimeId)
    if (!runtime) return
    runtime.lastActivityAt = Date.now()
  }

  /**
   * Stop a runtime by ID with graceful shutdown (5s timeout before force-kill).
   */
  async stopRuntime(runtimeId: string): Promise<void> {
    const runtime = this.runtimes.get(runtimeId)
    if (!runtime) return

    console.log(`[RuntimeManager] Stopping runtime ${runtimeId} (graceful shutdown)`)

    // Try graceful shutdown with a timeout
    try {
      await Promise.race([
        this.gracefulShutdown(runtime),
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error('Graceful shutdown timed out')), GRACEFUL_SHUTDOWN_TIMEOUT_MS)
        )
      ])
      console.log(`[RuntimeManager] Runtime ${runtimeId} shut down gracefully`)
    } catch (error) {
      console.warn(`[RuntimeManager] Graceful shutdown failed for ${runtimeId}, force-closing:`, error)
      runtime.close()
    }

    this.runtimes.delete(runtimeId)
    this.consecutiveFailures.delete(runtimeId)
    this.lastAutoRestart.delete(runtimeId)

    this.broadcastToRenderer('runtime:stopped', { id: runtimeId })
  }

  private async gracefulShutdown(runtime: RuntimeInfo): Promise<void> {
    // Verify the server is still reachable before graceful close
    try {
      await this.checkHealth(runtime)
      runtime.close()
    } catch {
      // If health check fails, just force-close
      runtime.close()
    }
  }

  /**
   * Perform a lightweight HTTP health check against the runtime's server URL.
   * Throws if the server is unreachable or returns a non-OK status.
   */
  private async checkHealth(runtime: RuntimeInfo): Promise<void> {
    runtime.version = await runtime.readVersion()
  }

  /**
   * Stop all runtimes (app shutdown).
   */
  stopAll(): void {
    this.stopHealthChecks()
    for (const [runtimeId, runtime] of this.runtimes) {
      console.log(`[RuntimeManager] Stopping runtime ${runtimeId}`)
      runtime.close()
    }
    this.runtimes.clear()
    this.consecutiveFailures.clear()
    this.lastAutoRestart.clear()
  }

  getRuntime(runtimeId: string): RuntimeInfo | undefined {
    return this.runtimes.get(runtimeId)
  }

  findByDirectory(directory: string, major?: OpenCodeMajor): RuntimeInfo | undefined {
    for (const runtime of this.runtimes.values()) {
      if (runtime.directory === directory && (major === undefined || runtime.major === major)) return runtime
    }
    return undefined
  }

  getAllRuntimes(): RuntimeInfo[] {
    return Array.from(this.runtimes.values())
  }

  async reloadAiConfig(): Promise<AiConfigReloadResult> {
    const result: AiConfigReloadResult = { skippedBusy: [], failed: [] }

    await Promise.all(this.getAllRuntimes().map(async (runtime) => {
      try {
        const { data: statuses } = await runtime.client.session.status({}, {
          throwOnError: true,
          signal: AbortSignal.timeout(CONFIG_RELOAD_TIMEOUT_MS)
        })
        // Only dispose runtimes that were idle at the status snapshot.
        const busy = Object.values(statuses ?? {}).some((status) => status.type !== 'idle')
        if (busy) {
          result.skippedBusy.push(runtime.directory)
          return
        }

        await runtime.client.instance.dispose({}, {
          throwOnError: true,
          signal: AbortSignal.timeout(CONFIG_RELOAD_TIMEOUT_MS)
        })
      } catch (error) {
        console.warn(`[RuntimeManager] AI config reload failed for ${runtime.id}:`, error)
        result.failed.push(runtime.directory)
      }
    }))

    console.log('[RuntimeManager] AI config reload', result)
    return result
  }

  private async getAvailablePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const probeServer = createServer()

      probeServer.once('error', (error) => {
        reject(error)
      })

      probeServer.listen(0, '127.0.0.1', () => {
        const address = probeServer.address()
        if (!address || typeof address === 'string') {
          probeServer.close(() => reject(new Error('Failed to resolve an available port')))
          return
        }

        const { port } = address
        probeServer.close((error) => {
          if (error) {
            reject(error)
            return
          }

          resolve(port)
        })
      })
    })
  }

  private broadcastToRenderer(channel: string, data: unknown): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, data)
      }
    }
  }
}

export const runtimeManager = new RuntimeManager()
