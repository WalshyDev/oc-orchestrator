import { BrowserWindow } from 'electron'
import { realpathSync } from 'node:fs'
import type { TextPartInput, FilePartInput, SessionStatus } from '@opencode-ai/sdk/v2/client'
import type { JobInfo } from '@opencode/client'
import { getChildSessionId, openCodeEventFields, openCodeEventId, type OpenCodeMajor } from '../../shared/opencode'
import type { RuntimeClient, RuntimeRequestOptions, RuntimeSession } from './runtime-client'
import { buildSessionOwnerIndex, collectChildSessionTranscripts, dropSettledToolRequests, groupRequestsByOwner } from './child-session-hydration'
import { runtimeManager, type RuntimeInfo } from './runtime-manager'
import { EventBridge } from './event-bridge'
import { notificationService, type NotifiableEventType } from './notification-service'
import { database } from './database'
import { workspaceManager } from './workspace-manager'
import { leaseRegistry } from './lease-registry'
import { getForkedTitle } from '../../shared/project'
import type { SessionListEntry, SessionListPage } from '../../shared/session-browser'
import { runOpenCodeStep } from './opencode-compat'

export class LaunchRetryableError extends Error {}

class LaunchSessionUnconfirmedError extends Error {
  constructor(detail: string) {
    super(`${detail}. OpenCode may have created the session. Check the Session Browser before launching again.`)
  }
}

async function createLaunchSession(client: RuntimeClient, directory: string, title: string) {
  const result = await runOpenCodeStep('OpenCode agent session creation', 30_000,
    (options) => client.session.create({ directory, title }, { ...options, throwOnError: false })
  ).catch((error) => {
    throw new LaunchSessionUnconfirmedError(error instanceof Error ? error.message : String(error))
  })
  if (result.data) return result.data
  const status = result.response?.status
  if (status === 400) throw new LaunchRetryableError('OpenCode rejected the session creation request (HTTP 400)')
  throw new LaunchSessionUnconfirmedError(`Could not confirm OpenCode session creation${status ? ` (HTTP ${status})` : ''}`)
}

interface Attachment {
  id?: string
  mime: string
  dataUrl: string
  filename?: string
}

const ALLOWED_MIME_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
  'application/pdf'
])
const MAX_ATTACHMENTS = 10
const MAX_TOTAL_PAYLOAD_BYTES = 50 * 1024 * 1024 // 50 MB

function validateAttachments(attachments: Attachment[]): Attachment[] {
  let totalSize = 0
  const valid: Attachment[] = []

  for (const att of attachments.slice(0, MAX_ATTACHMENTS)) {
    if (!ALLOWED_MIME_TYPES.has(att.mime)) continue
    if (!att.dataUrl.startsWith('data:')) continue
    totalSize += att.dataUrl.length
    if (totalSize > MAX_TOTAL_PAYLOAD_BYTES) break
    valid.push(att)
  }

  return valid
}

function buildMessageParts(text: string, attachments?: Attachment[]): Array<TextPartInput | FilePartInput> {
  const parts: Array<TextPartInput | FilePartInput> = [{ type: 'text', text }]
  if (attachments?.length) {
    for (const att of validateAttachments(attachments)) {
      parts.push({
        type: 'file',
        mime: att.mime,
        url: att.dataUrl,
        ...(att.filename ? { filename: att.filename } : {})
      })
    }
  }
  return parts
}

// Bare model IDs (no slash) get an empty providerID so the server resolves the provider.
export function parseModelString(model: string): { providerID: string; modelID: string } {
  const slashIdx = model.indexOf('/')
  if (slashIdx > 0) {
    return { providerID: model.slice(0, slashIdx), modelID: model.slice(slashIdx + 1) }
  }
  return { providerID: '', modelID: model }
}

// Older servers put the variant on the message instead of its model.
function readMessageVariant(info: Record<string, unknown>, model: Record<string, unknown>): string | undefined {
  const variant = model.variant ?? info.variant
  return typeof variant === 'string' ? variant : undefined
}

// The SDK returns fetch failures and HTTP errors as `{ error }` instead of throwing.
function hasRequestError(result: unknown): boolean {
  return typeof result === 'object' && result !== null && (result as { error?: unknown }).error !== undefined
}

function sanitizeSlug(value: string, fallback: string): string {
  const sanitized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50)

  return sanitized || fallback
}

/** Subset of OpenCode's session.messages response used for import seeding. */
interface HistoricalMessageInfo {
  id: string
  sessionID: string
  role: 'user' | 'assistant'
  parentID?: string
  time?: { created?: number }
}

interface HistoricalMessagePart {
  id: string
  type: string
  text?: string
  synthetic?: boolean
  ignored?: boolean
  tool?: string
  state?: {
    input?: unknown
    title?: string
    output?: string
    error?: string
    status?: string
  }
}

interface HistoricalSessionMessage {
  info: HistoricalMessageInfo
  parts: HistoricalMessagePart[]
}

interface AgentSessionStatus {
  agentId: string
  status: SessionStatus
  runtimeId?: string
  activeSessionIds?: string[]
  runningJobs?: JobInfo[]
}

function getRunningJobs(runtime: RuntimeInfo): Promise<JobInfo[] | undefined> | undefined {
  return runtime.client.listRunningJobs?.({ signal: AbortSignal.timeout(5_000) }).catch(() => undefined)
}

const IMPORT_SEED_MAX_BYTES = 50 * 1024
const IMPORT_SEED_MAX_TURNS = 20
const IMPORT_SEED_TOOL_INPUT_PREVIEW = 120

/**
 * Build the synthetic context blob seeded into an imported session.
 *
 * Keep recent top level text and small tool breadcrumbs. Drop raw tool output
 * and sub-agent messages so the seed stays useful without flooding context.
 */
function buildImportContextBlob(input: {
  sourceTitle: string
  sourceDirectory: string
  targetDirectory: string
  messages: HistoricalSessionMessage[]
}): string {
  const { sourceTitle, sourceDirectory, targetDirectory, messages } = input

  // Top level user message IDs are roots of conversation turns.
  const topLevelUserIds = new Set<string>()
  for (const m of messages) {
    if (m.info.role === 'user') topLevelUserIds.add(m.info.id)
  }

  const isTopLevel = (m: HistoricalMessageInfo): boolean => {
    if (m.role === 'user') return true
    return !!m.parentID && topLevelUserIds.has(m.parentID)
  }

  const formatToolInput = (input: unknown): string => {
    if (input == null) return ''
    let s: string
    try {
      s = typeof input === 'string' ? input : JSON.stringify(input)
    } catch {
      return ''
    }
    s = s.replace(/\s+/g, ' ').trim()
    return s.length > IMPORT_SEED_TOOL_INPUT_PREVIEW
      ? s.slice(0, IMPORT_SEED_TOOL_INPUT_PREVIEW) + '...'
      : s
  }

  const renderMessage = (m: HistoricalSessionMessage): string | null => {
    const chunks: string[] = []
    for (const p of m.parts) {
      if (p.type === 'text') {
        if (p.synthetic || p.ignored) continue
        const t = p.text?.trim()
        if (t) chunks.push(t)
      } else if (p.type === 'tool' && m.info.role === 'assistant') {
        // A breadcrumb is enough. Full tool output would drown the seed.
        const status = p.state?.status ?? 'unknown'
        const inputSummary = formatToolInput(p.state?.input)
        const titleSummary = p.state?.title ? ` - ${p.state.title}` : ''
        chunks.push(`[tool: ${p.tool ?? 'unknown'} (${status})${inputSummary ? ` ${inputSummary}` : ''}${titleSummary}]`)
      }
      // Skip reasoning, step-*, snapshot, patch, file, etc.
    }
    if (chunks.length === 0) return null
    const label = m.info.role === 'user' ? '## User' : '## Assistant'
    return `${label}\n\n${chunks.join('\n\n')}`
  }

  // Walk newest first, collect rendered turns until we hit caps, then reverse
  // back into chronological order for the blob.
  const collected: string[] = []
  let bytesUsed = 0
  for (let i = messages.length - 1; i >= 0 && collected.length < IMPORT_SEED_MAX_TURNS; i--) {
    const m = messages[i]
    if (!isTopLevel(m.info)) continue
    const rendered = renderMessage(m)
    if (!rendered) continue
    const size = Buffer.byteLength(rendered, 'utf8') + 2
    if (bytesUsed + size > IMPORT_SEED_MAX_BYTES) break
    bytesUsed += size
    collected.push(rendered)
  }
  collected.reverse()

  const header = [
    '# Imported session context',
    '',
    `You are resuming work from a prior session titled **${sourceTitle}**.`,
    `The conversation below ran in **${sourceDirectory}**.`,
    `This new session runs in **${targetDirectory}**.`,
    '',
    ...(sourceDirectory !== targetDirectory ? [
      'File paths and changes from the prior directory may not exist here.'
    ] : []),
    'Use the prior conversation as context for what the user was trying to',
    'accomplish. Check the current files and rerun any tools you need.',
    ''
  ].join('\n')

  if (collected.length === 0) {
    return header + '\n_(No prior conversation could be recovered.)_\n'
  }

  return header + '\n## Prior conversation\n\n' + collected.join('\n\n') + '\n'
}

export interface AgentHandle {
  id: string
  runtimeId: string
  runtimeMajor?: OpenCodeMajor
  sessionId: string
  directory: string
  projectName: string
  branchName: string
  isWorktree: boolean
  workspaceName: string
  prompt: string
  title: string
  displayName: string
  taskSummary: string
  persistedStatus?: string
  labelIds?: string[]
  /** @deprecated Use labelIds instead. Kept for reading legacy persisted data. */
  labelId?: string
  prUrl?: string
  modelOverride?: { providerID: string; modelID: string }
  variantOverride?: string
  modelUpdatedAt?: number
  /** Unset when the runtime failed to start during restore; ensureRuntimeForAgent sets it. */
  bridge?: EventBridge
}

interface PersistedAgentHandle {
  id: string
  runtimeMajor?: OpenCodeMajor
  sessionId: string
  directory: string
  prompt: string
  title: string
  displayName?: string
  taskSummary?: string
  persistedStatus?: string
  labelIds?: string[]
  /** @deprecated Use labelIds instead. Kept for reading legacy persisted data. */
  labelId?: string
  prUrl?: string
  modelOverride?: { providerID: string; modelID: string }
  variantOverride?: string
  modelUpdatedAt?: number
}

const ACTIVE_AGENTS_PREFERENCE_KEY = 'active_agents'
const IDLE_RUNTIME_CHECK_INTERVAL_MS = 60_000
const DEFAULT_RUNTIME_IDLE_TIMEOUT_MS = 15 * 60_000
const STALL_RECOVERY_TIMEOUT_MS = 10_000
const STALL_RECOVERY_TOTAL_TIMEOUT_MS = 12_000
const MCP_REQUEST_TIMEOUT_MS = 60_000

export type StallRecoveryResult = 'recovered' | 'superseded' | 'blocked' | 'idle' | 'completed' | 'errored' | 'timeout'
type SettledSessionStatus = 'idle' | 'blocked' | 'completed' | 'errored' | 'timeout'
type RecoverySessionStatus = SettledSessionStatus | 'running'

interface StallRecovery {
  cancelled: boolean
  settled: boolean
  operation: Promise<StallRecoveryResult>
  promise: Promise<StallRecoveryResult>
}

/**
 * High-level controller for managing individual agent instances.
 * Each agent = one OpenCode session within a runtime (server).
 */
class AgentController {
  private agents = new Map<string, AgentHandle>()
  private bridges = new Map<string, EventBridge>()
  private pendingBridge = new Map<string, Promise<RuntimeInfo>>()
  private stallRecoveries = new Map<string, StallRecovery>()
  private lastUserActionAt = new Map<string, number>()
  private sessionActivity = new Map<string, { version: number; at: number }>()
  private sessionParents = new Map<string, string>()
  private activeTransientModelTurns = new Map<string, number>()
  private transientTurnsAwaitingIdle = new Map<string, number>()
  private nextTransientTurnToken = 0
  private nextId = 1
  private idleRuntimeTimer: ReturnType<typeof setInterval> | null = null
  private stoppingIdleRuntimes = false
  restored = false

  async restorePersistedAgents(): Promise<void> {
    const persistedAgents = this.loadPersistedAgents()
    if (persistedAgents.length === 0) {
      this.restored = true
      return
    }

    const results = await Promise.allSettled(
      persistedAgents.map(async (agent) => {
        const runtime = await this.ensureBridgeForDirectory(agent.directory, agent.runtimeMajor ?? 1)
        if (runtime.major === 2) await this.getReleasedSession(runtime, agent.sessionId)
        return runtime
      })
    )

    const restoredHandles: Array<{ handle: AgentHandle; runtime: RuntimeInfo }> = []
    for (const [index, result] of results.entries()) {
      const persistedAgent = persistedAgents[index]
      // Keep the agent when its runtime fails to start. Dropping it here would
      // persist a shorter fleet and lose it permanently. ensureRuntimeForAgent
      // starts a runtime the next time the agent is used.
      const runtime = result.status === 'fulfilled' ? result.value : undefined
      if (result.status === 'rejected') {
        console.error(
          `[AgentController] Failed to start runtime for agent ${persistedAgent.id}; will retry on use:`,
          result.reason
        )
      }

      const directoryContext = workspaceManager.getDirectoryContext(persistedAgent.directory)
      const handle: AgentHandle = {
        id: persistedAgent.id,
        runtimeId: runtime?.id ?? '',
        runtimeMajor: runtime?.major ?? persistedAgent.runtimeMajor ?? 1,
        sessionId: persistedAgent.sessionId,
        directory: persistedAgent.directory,
        projectName: directoryContext.repoName,
        branchName: directoryContext.branchName,
        isWorktree: directoryContext.isWorktree,
        workspaceName: directoryContext.workspaceName,
        prompt: persistedAgent.prompt,
        title: persistedAgent.title,
        displayName: persistedAgent.displayName ?? '',
        taskSummary: persistedAgent.taskSummary ?? '',
        persistedStatus: persistedAgent.persistedStatus,
        labelIds: persistedAgent.labelIds ?? (persistedAgent.labelId ? [persistedAgent.labelId] : []),
        prUrl: persistedAgent.prUrl,
        modelOverride: persistedAgent.modelOverride,
        variantOverride: persistedAgent.variantOverride,
        modelUpdatedAt: persistedAgent.modelUpdatedAt,
        bridge: runtime ? this.bridges.get(runtime.id) : undefined
      }

      this.agents.set(handle.id, handle)
      if (runtime) restoredHandles.push({ handle, runtime })
      this.bumpNextId(handle.id)
    }

    await Promise.allSettled(
      restoredHandles.map(({ handle, runtime }) => this.reconcileModelFromSession(handle, runtime))
    )
    this.persistAgents()
    this.restored = true
  }

  /**
   * Launch a new agent in the given project directory.
   * If no prompt is provided, the session is created but left idle —
   * the user can interact from the detail drawer.
   */
  async launchAgent(options: {
    directory: string
    prompt?: string
    title?: string
    model?: string
    modelVariant?: string
    runtimeMajor?: OpenCodeMajor
    attachments?: Attachment[]
    /** Renderer-generated correlation id. Echoed back on `agent:launched` so the
     *  renderer can retire the optimistic placeholder row it created up front. */
    launchId?: string
  }): Promise<AgentHandle & { initialPromptError?: string }> {
    const { directory, prompt, title, model, modelVariant, attachments, launchId } = options

    // Ensure we have a runtime for this directory
    const { runtime, directoryContext } = await this.prepareLaunch(directory, options.runtimeMajor)
    const client = runtime.client

    // Derive a session title
    const projectSlug = directory.split('/').pop() ?? 'project'
    const sessionTitle = title ?? (prompt ? prompt.slice(0, 80) : `${projectSlug}-${this.nextId}`)

    // Create a new session
    const session = await createLaunchSession(client, directory, sessionTitle)

    const agentId = `agent-${this.nextId++}`
    const modelOverride = model && model !== 'auto'
      ? parseModelString(model)
      : undefined
    const variantOverride = modelVariant && modelVariant !== 'auto'
      ? modelVariant
      : undefined

    const handle: AgentHandle = {
      id: agentId,
      runtimeId: runtime.id,
      runtimeMajor: runtime.major,
      sessionId: session.id,
      directory,
      projectName: directoryContext.repoName,
      branchName: directoryContext.branchName,
      isWorktree: directoryContext.isWorktree,
      workspaceName: directoryContext.workspaceName,
      prompt: prompt ?? '',
      title: sessionTitle,
      displayName: '',
      taskSummary: '',
      modelOverride,
      variantOverride,
      modelUpdatedAt: modelOverride || variantOverride ? Date.now() : undefined,
      bridge: this.bridges.get(runtime.id)!
    }

    this.agents.set(agentId, handle)
    this.persistAgents()

    // Notify the renderer before sending the prompt so the agent exists in
    // the store before SSE events arrive — otherwise processEvent() silently
    // drops them because findAgentBySession() returns undefined.
    this.broadcastToRenderer('agent:launched', {
      id: agentId,
      runtimeId: runtime.id,
      runtimeMajor: runtime.major,
      sessionId: session.id,
      directory,
      projectName: handle.projectName,
      branchName: handle.branchName,
      isWorktree: handle.isWorktree,
      workspaceName: handle.workspaceName,
      prompt: prompt ?? '',
      title: sessionTitle,
      modelOverride: handle.modelOverride,
      variantOverride: handle.variantOverride,
      launchId
    })

    if (prompt?.trim() || attachments?.length) {
      // Re-establish the SSE stream in case the server disposed between
      // session.create and now, so response events aren't lost.
      try {
        await handle.bridge?.ensureStreaming()
        await runOpenCodeStep('OpenCode initial prompt submission', 30_000, (options) => client.session.promptAsync({
          sessionID: session.id,
          directory,
          parts: buildMessageParts(prompt ?? '', attachments),
          ...(handle.modelOverride && { model: handle.modelOverride }),
          ...(handle.variantOverride && { variant: handle.variantOverride })
        }, options))
      } catch (error) {
        console.error(`[AgentController] Initial prompt failed for ${session.id}:`, error)
        return { ...handle, initialPromptError: String(error) }
      }
    }

    console.log(`[AgentController] Launched agent ${agentId} (session ${session.id}) in ${directory}`)

    return handle
  }

  /**
   * Reset an agent's session — creates a new OpenCode session on the same
   * runtime/directory, replacing the old sessionId.  The agent keeps its
   * identity in the fleet table but starts with a clean conversation.
   */
  async resetSession(agentId: string, prompt?: string): Promise<AgentHandle> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    await this.beginUserAction(agentId)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    // Reset the working directory to a fresh branch off the default branch
    const projectSlug = sanitizeSlug(handle.projectName, 'project')
    const taskSlug = prompt ? sanitizeSlug(prompt, 'next-feature') : 'next-feature'
    const newBranch = await workspaceManager.resetToDefaultBranch(handle.directory, projectSlug, taskSlug)
    handle.branchName = newBranch

    const sessionTitle = prompt ? prompt.slice(0, 80) : `${projectSlug}-${Date.now()}`

    const sessionResult = await runtime.client.session.create({
      directory: handle.directory,
      title: sessionTitle
    })

    const session = sessionResult.data
    if (!session) throw new Error('Failed to create session')

    const oldSessionId = handle.sessionId
    handle.sessionId = session.id
    handle.title = sessionTitle
    handle.prompt = prompt ?? ''
    handle.taskSummary = ''
    this.persistAgents()

    // Notify the renderer before sending the prompt so the new sessionId is
    // in the store before SSE events arrive (same race as launchAgent).
    this.broadcastToRenderer('agent:session-reset', {
      id: agentId,
      sessionId: session.id,
      oldSessionId,
      branchName: newBranch,
      prompt: prompt ?? '',
      title: sessionTitle
    })

    if (prompt && prompt.trim()) {
      await handle.bridge?.ensureStreaming()
      await runtime.client.session.promptAsync({
        sessionID: session.id,
        directory: handle.directory,
        parts: [{ type: 'text', text: prompt }],
        ...(handle.modelOverride && { model: handle.modelOverride }),
        ...(handle.variantOverride && { variant: handle.variantOverride })
      })
    }

    console.log(`[AgentController] Reset agent ${agentId} session ${oldSessionId} → ${session.id}`)
    return handle
  }

  /**
   * Update the persisted display name, task summary, and/or status for an agent.
   * When displayName changes, also syncs the title to the OpenCode session.
   */
  updateAgentMeta(agentId: string, meta: { displayName?: string; taskSummary?: string; persistedStatus?: string; labelIds?: string[]; prUrl?: string }): void {
    const handle = this.agents.get(agentId)
    if (!handle) return

    if (meta.displayName !== undefined) handle.displayName = meta.displayName
    if (meta.taskSummary !== undefined) handle.taskSummary = meta.taskSummary
    if (meta.persistedStatus !== undefined) handle.persistedStatus = meta.persistedStatus
    if (meta.labelIds !== undefined) handle.labelIds = meta.labelIds
    if (meta.prUrl !== undefined) handle.prUrl = meta.prUrl
    this.persistAgents()
    if (meta.labelIds !== undefined) {
      this.broadcastToRenderer('agent:labels-updated', {
        id: agentId,
        sessionId: handle.sessionId,
        labelIds: handle.labelIds
      })
    }

    // Sync display name to the OpenCode session title so it's findable
    // when browsing sessions later (e.g. for import/restore).
    if (meta.displayName && handle.sessionId) {
      const runtime = runtimeManager.getRuntime(handle.runtimeId)
      if (runtime) {
        runtime.client.session.update({
          sessionID: handle.sessionId,
          directory: handle.directory,
          title: meta.displayName
        }).catch(() => { /* best-effort */ })
      }
    }
  }

  setAgentPrUrl(agentId: string, prUrl: string): void {
    this.updateAgentMeta(agentId, { prUrl })
    this.broadcastToRenderer('agent:pr-url-updated', { id: agentId, prUrl })
  }

  /**
   * Send a message to an existing agent session.
   * Optionally invoke a specific agent config by name.
   * Optionally include file attachments (images, PDFs, etc.) as additional parts.
   */
  async sendMessage(agentId: string, text: string, agent?: string, attachments?: Attachment[]): Promise<void> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    await this.beginUserAction(agentId)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    await handle.bridge?.ensureStreaming()
    await runOpenCodeStep('OpenCode prompt submission', 30_000, (options) => runtime.client.session.promptAsync({
      sessionID: handle.sessionId,
      directory: handle.directory,
      parts: buildMessageParts(text, attachments),
      ...(agent ? { agent } : {}),
      ...(handle.modelOverride && { model: handle.modelOverride }),
      ...(handle.variantOverride && { variant: handle.variantOverride })
    }, options))
  }

  /**
   * Respond to a permission request (approve/deny).
   */
  async respondToPermission(agentId: string, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<void> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    await this.beginUserAction(agentId)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    await runtime.client.permission.reply({
      requestID: permissionId,
      directory: handle.directory,
      reply: response
    })
  }

  /**
   * Reply to a question request from the agent.
   */
  async replyToQuestion(agentId: string, requestId: string, answers: string[][]): Promise<void> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    await this.beginUserAction(agentId)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    await runtime.client.question.reply({
      requestID: requestId,
      directory: handle.directory,
      answers
    })
  }

  /**
   * Reject a question request from the agent.
   */
  async rejectQuestion(agentId: string, requestId: string): Promise<void> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    await this.beginUserAction(agentId)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    await runtime.client.question.reject({
      requestID: requestId,
      directory: handle.directory
    })
  }

  /**
   * List pending questions for an agent's runtime.
   */
  async listQuestions(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) return []

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runtime.client.question.list({
      directory: handle.directory
    })

    return result.data
  }

  /**
   * Abort a running agent session.
   */
  async abortAgent(agentId: string): Promise<void> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    await this.beginUserAction(agentId)

    const runtime = await this.ensureRuntimeForAgent(handle)
    await this.abortSession(handle, runtime, true)
  }

  async recoverStalledAgent(
    agentId: string,
    resumePrompt: string,
    observedLastActivityAt: number,
    recoverIdleSession = false
  ): Promise<StallRecoveryResult> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    if (this.hasNewerUserAction(agentId, observedLastActivityAt)) return 'superseded'
    const activity = this.sessionActivity.get(handle.sessionId)
    if (activity && activity.at > observedLastActivityAt) return 'superseded'

    const existing = this.stallRecoveries.get(agentId)
    if (existing) return existing.promise

    const recovery: StallRecovery = {
      cancelled: false,
      settled: false,
      operation: Promise.resolve('timeout'),
      promise: Promise.resolve('timeout')
    }
    const activityVersion = activity?.version ?? 0
    recovery.operation = this.performStallRecovery(
      handle,
      resumePrompt,
      observedLastActivityAt,
      activityVersion,
      recovery,
      recoverIdleSession
    ).catch(() => 'timeout' as StallRecoveryResult).finally(() => {
      recovery.settled = true
      if (this.stallRecoveries.get(agentId) === recovery) this.stallRecoveries.delete(agentId)
    })
    recovery.promise = this.limitStallRecovery(
      recovery.operation,
      recovery
    )
    this.stallRecoveries.set(agentId, recovery)
    return recovery.promise
  }

  private async performStallRecovery(
    handle: AgentHandle,
    resumePrompt: string,
    observedLastActivityAt: number,
    activityVersion: number,
    recovery: StallRecovery,
    recoverIdleSession: boolean
  ): Promise<StallRecoveryResult> {
    const sessionId = handle.sessionId
    const runtime = await this.ensureRuntimeForAgent(handle)
    if (this.isStallRecoverySuperseded(handle, sessionId, observedLastActivityAt, activityVersion, recovery)) return 'superseded'

    const initialStatus = await this.getRecoverySessionStatus(handle, runtime, sessionId)
    if (recoverIdleSession) {
      if (initialStatus === 'running') return 'superseded'
      if (initialStatus !== 'idle') return initialStatus
    } else if (initialStatus !== 'running') {
      return initialStatus
    }
    if (this.isStallRecoverySuperseded(handle, sessionId, observedLastActivityAt, activityVersion, recovery)) return 'superseded'

    if (!recoverIdleSession) {
      await this.abortSession(handle, runtime)
      if (recovery.cancelled) return 'superseded'
      const status = await this.waitForSessionToSettle(handle, runtime, sessionId)
      if (status !== 'idle') return status
      if (this.isStallRecoverySuperseded(handle, sessionId, observedLastActivityAt, undefined, recovery)) return 'superseded'
    }

    await handle.bridge?.ensureStreaming()
    if (this.isStallRecoverySuperseded(
      handle,
      sessionId,
      observedLastActivityAt,
      recoverIdleSession ? activityVersion : undefined,
      recovery
    )) return 'superseded'

    await runtime.client.session.promptAsync({
      sessionID: sessionId,
      directory: handle.directory,
      parts: [{ type: 'text', text: resumePrompt }],
      ...(handle.modelOverride && { model: handle.modelOverride }),
      ...(handle.variantOverride && { variant: handle.variantOverride })
    })
    return 'recovered'
  }

  private async waitForSessionToSettle(
    handle: AgentHandle,
    runtime: RuntimeInfo,
    sessionId: string
  ): Promise<SettledSessionStatus> {
    const deadline = Date.now() + STALL_RECOVERY_TIMEOUT_MS
    while (Date.now() < deadline) {
      const status = await this.getRecoverySessionStatus(handle, runtime, sessionId)
      if (status !== 'running') return status
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return 'timeout'
  }

  private async getRecoverySessionStatus(
    handle: AgentHandle,
    runtime: RuntimeInfo,
    sessionId: string
  ): Promise<Exclude<RecoverySessionStatus, 'timeout'>> {
    if (handle.sessionId !== sessionId) return 'completed'
    const result = await runtime.client.session.status({ directory: handle.directory })
    const status = (result.data as Record<string, { type: string }> | undefined)?.[sessionId]?.type ?? 'idle'
    if (status === 'idle') return 'idle'
    if (status === 'waiting') return 'blocked'
    if (status === 'completed') return 'completed'
    if (status === 'error') return 'errored'
    return 'running'
  }

  private isStallRecoverySuperseded(
    handle: AgentHandle,
    sessionId: string,
    observedLastActivityAt: number,
    activityVersion: number | undefined,
    recovery: StallRecovery
  ): boolean {
    return recovery.cancelled ||
      this.agents.get(handle.id) !== handle ||
      handle.sessionId !== sessionId ||
      (activityVersion !== undefined && (this.sessionActivity.get(sessionId)?.version ?? 0) !== activityVersion) ||
      this.hasNewerUserAction(handle.id, observedLastActivityAt)
  }

  private async limitStallRecovery(
    operation: Promise<StallRecoveryResult>,
    recovery: StallRecovery
  ): Promise<StallRecoveryResult> {
    let timeout: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<StallRecoveryResult>((resolve) => {
      timeout = setTimeout(() => {
        recovery.cancelled = true
        resolve('timeout')
      }, STALL_RECOVERY_TOTAL_TIMEOUT_MS)
    })
    try {
      return await Promise.race([operation, timedOut])
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  }

  private async beginUserAction(agentId: string): Promise<void> {
    this.lastUserActionAt.set(agentId, Date.now())
    const recovery = this.stallRecoveries.get(agentId)
    if (!recovery) return
    recovery.cancelled = true
    await recovery.promise.catch(() => undefined)
    if (!recovery.settled) {
      throw new Error('Stall recovery is still stopping the previous request. Retry when the agent leaves the stopping state.')
    }
  }

  private hasNewerUserAction(agentId: string, observedLastActivityAt: number): boolean {
    return (this.lastUserActionAt.get(agentId) ?? 0) > observedLastActivityAt
  }

  private async abortSession(handle: AgentHandle, runtime: RuntimeInfo, cancelJobs = false): Promise<void> {
    runtimeManager.touchRuntimeActivity(runtime.id)

    await runtime.client.session.abort({
      sessionID: handle.sessionId,
      directory: handle.directory,
      ...(cancelJobs && { cancelJobs })
    })
  }

  /**
   * List available slash commands for an agent's runtime.
   */
  async listCommands(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) return []

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runtime.client.command.list({
      directory: handle.directory
    })

    return result.data
  }

  /**
   * Execute a slash command in an agent's session.
   */
  async executeCommand(agentId: string, command: string, args: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    await this.beginUserAction(agentId)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const configResult = await runOpenCodeStep('OpenCode command config read', 15_000,
      (options) => runtime.client.config.get({ directory: handle.directory }, options))
    const commandConfig = configResult.data?.command?.[command]
    let variant = commandConfig?.model || commandConfig?.agent ? undefined : handle.variantOverride
    if (commandConfig && 'variant' in commandConfig && typeof commandConfig.variant === 'string') {
      variant = commandConfig.variant
    }
    const model = handle.modelOverride?.providerID
      ? `${handle.modelOverride.providerID}/${handle.modelOverride.modelID}`
      : handle.modelOverride?.modelID
    const result = await this.withTransientModelTurn(
      handle,
      runtime,
      () => runtime.client.session.command({
        sessionID: handle.sessionId,
        directory: handle.directory,
        command,
        arguments: args,
        ...(model && { model }),
        ...(variant && { variant })
      })
    )

    return result.data
  }

  /**
   * Get the current config for an agent's runtime.
   */
  async getConfig(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runtime.client.config.get({
      directory: handle.directory
    })

    return result.data
  }

  /**
   * Update config for an agent's runtime (e.g. change model).
   */
  async updateConfig(agentId: string, config: Record<string, unknown>): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const nextModelOverride = typeof config.model === 'string'
      ? parseModelString(config.model)
      : handle.modelOverride
    const nextVariantOverride = 'variant' in config
      ? typeof config.variant === 'string' ? config.variant : undefined
      : handle.variantOverride
    const { model: _model, variant: _variant, ...forwardConfig } = config

    let result: unknown
    if (Object.keys(forwardConfig).length > 0) {
      const response = await runtime.client.config.update({
        directory: handle.directory,
        config: forwardConfig as never
      })
      result = response.data
    }

    handle.modelOverride = nextModelOverride
    handle.variantOverride = nextVariantOverride
    if ('model' in config || 'variant' in config) {
      handle.modelUpdatedAt = Date.now()
    }
    this.persistAgents()
    return result
  }

  /**
   * List all providers and their models for an agent's runtime.
   */
  async getProviders(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runtime.client.config.providers({
      directory: handle.directory
    })

    return result.data
  }

  /**
   * List all providers using any available runtime.
   * Useful for settings/launch screens where no specific agent is selected.
   */
  async getProvidersFromAnyRuntime(directory?: string, runtimeMajor?: OpenCodeMajor): Promise<unknown> {
    if (directory) {
      const runtime = await this.ensureBridgeForDirectory(directory, runtimeMajor)
      runtimeManager.touchRuntimeActivity(runtime.id)
      const result = await runtime.client.config.providers({ directory })
      return result.data
    }

    // Try to find any agent with a known runtime
    for (const handle of this.agents.values()) {
      if (runtimeMajor !== undefined && handle.runtimeMajor !== runtimeMajor) continue
      try {
        const runtime = await this.ensureRuntimeForAgent(handle)
        const result = await runtime.client.config.providers({
          directory: handle.directory
        })
        return result.data
      } catch {
        // This runtime failed, try the next one
        continue
      }
    }

    return null
  }

  /**
   * Get config from any available runtime.
   * Useful for inferring the system default model on launch screens.
   */
  async getConfigFromAnyRuntime(directory?: string, runtimeMajor?: OpenCodeMajor): Promise<unknown> {
    if (directory) {
      const runtime = await runtimeManager.ensureRuntime(directory, runtimeMajor)
      runtimeManager.touchRuntimeActivity(runtime.id)
      const result = await runtime.client.config.get({ directory })
      return result.data
    }

    for (const handle of this.agents.values()) {
      if (runtimeMajor !== undefined && handle.runtimeMajor !== runtimeMajor) continue
      try {
        const runtime = await this.ensureRuntimeForAgent(handle)
        const result = await runtime.client.config.get({
          directory: handle.directory
        })
        return result.data
      } catch {
        continue
      }
    }

    return null
  }

  /**
   * List commands from any available runtime.
   * Useful for launch screens where no specific agent is selected.
   */
  async listCommandsFromAnyRuntime(): Promise<unknown> {
    for (const handle of this.agents.values()) {
      try {
        const runtime = await this.ensureRuntimeForAgent(handle)
        const result = await runtime.client.command.list({
          directory: handle.directory
        })
        return result.data
      } catch {
        continue
      }
    }

    return null
  }

  /**
   * List agent configs from any available runtime.
   * Useful for launch screens where no specific agent is selected.
   */
  async listAgentConfigsFromAnyRuntime(): Promise<unknown> {
    for (const handle of this.agents.values()) {
      try {
        const runtime = await this.ensureRuntimeForAgent(handle)
        const result = await runtime.client.app.agents({
          directory: handle.directory
        })
        return result.data
      } catch {
        continue
      }
    }

    return null
  }

  /**
   * Get MCP server status for an agent's runtime.
   */
  async getMcpStatus(agentId: string): Promise<unknown> {
    return this.requestMcp(agentId, (mcp, directory, options) => mcp.status({ directory }, options))
  }

  /**
   * Connect an MCP server by name.
   */
  async connectMcp(agentId: string, name: string): Promise<unknown> {
    return this.requestMcp(agentId, (mcp, directory, options) => mcp.connect({ name, directory }, options))
  }

  /**
   * Disconnect an MCP server by name.
   */
  async disconnectMcp(agentId: string, name: string): Promise<unknown> {
    return this.requestMcp(agentId, (mcp, directory, options) => mcp.disconnect({ name, directory }, options))
  }

  async signInMcp(agentId: string, name: string, signal: AbortSignal, openBrowser: (url: string) => Promise<void>): Promise<void> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const runtime = await this.ensureRuntimeForAgent(handle)
    signal.throwIfAborted()
    const { signIn } = runtime.client.mcp
    if (!signIn) throw new Error('MCP sign-in in OCO requires OpenCode 2.')
    const keepAlive = () => runtimeManager.touchRuntimeActivity(runtime.id)
    keepAlive()
    await signIn({ name, directory: handle.directory }, { signal, openBrowser, keepAlive })
  }

  private async requestMcp(
    agentId: string,
    request: (mcp: RuntimeClient['mcp'], directory: string, options: RuntimeRequestOptions) => Promise<{ data?: unknown }>
  ): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('OpenCode timed out while waiting for an MCP response.')
        controller.abort(error)
        reject(error)
      }, MCP_REQUEST_TIMEOUT_MS)
    })
    const run = async () => {
      const runtime = await this.ensureRuntimeForAgent(handle)
      signal.throwIfAborted()
      runtimeManager.touchRuntimeActivity(runtime.id)
      const result = await request(runtime.client.mcp, handle.directory, { signal, throwOnError: true })
      return result.data
    }

    try {
      return await Promise.race([run(), timedOut])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Compact/summarize a session. Opencode's /session/{id}/summarize endpoint
   * REQUIRES providerID + modelID in the body — without them the request
   * returns 200 but no compaction runs, leaving the UI spinning forever.
   */
  async compactSession(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    await this.beginUserAction(agentId)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const model = await this.resolveCompactionModel(handle, runtime.client)
    if (!model) {
      throw new Error('Cannot compact: no model configured for this agent. Use the Model button to pick one.')
    }

    console.log('[AgentController.compactSession] summarize request', {
      agentId,
      sessionId: handle.sessionId,
      ...model
    })

    const result = await this.withTransientModelTurn(
      handle,
      runtime,
      () => runtime.client.session.summarize({
        sessionID: handle.sessionId,
        directory: handle.directory,
        ...model
      })
    )

    console.log('[AgentController.compactSession] summarize response', {
      agentId,
      sessionId: handle.sessionId,
      data: result.data
    })

    return result.data
  }

  /**
   * Resolve the provider/model pair to use for a compaction. Prefers the
   * agent's explicit override; falls back to the runtime's system default.
   * Returns null when neither is available so the caller can surface an
   * actionable error.
   */
  private async resolveCompactionModel(
    handle: AgentHandle,
    client: RuntimeClient
  ): Promise<{ providerID: string; modelID: string } | null> {
    if (handle.modelOverride?.providerID && handle.modelOverride.modelID) {
      return {
        providerID: handle.modelOverride.providerID,
        modelID: handle.modelOverride.modelID
      }
    }

    try {
      const configResult = await client.config.get({})
      const configModel = (configResult.data as { model?: string })?.model
      if (configModel?.includes('/')) {
        const [providerID, modelID] = configModel.split('/', 2)
        if (providerID && modelID) return { providerID, modelID }
      }
    } catch (err) {
      console.warn('[compactSession] failed to resolve default model from config', err)
    }

    return null
  }

  /**
   * Share a session and return share info.
   */
  async shareSession(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runtime.client.session.share({
      sessionID: handle.sessionId,
      directory: handle.directory
    })

    return result.data
  }

  /**
   * List available agents from config.
   */
  async listAgentConfigs(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runtime.client.app.agents({
      directory: handle.directory
    })

    return result.data
  }

  /**
   * List available tool IDs.
   */
  async listTools(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runtime.client.tool.ids({
      directory: handle.directory
    })

    return result.data
  }

  /**
   * Send a message with a model override.
   */
  async sendMessageWithModel(agentId: string, text: string, providerID: string, modelID: string, attachments?: Attachment[]): Promise<void> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)
    await this.beginUserAction(agentId)

    const modelOverride = { providerID, modelID }
    const variantOverride = handle.variantOverride
    handle.modelOverride = modelOverride
    handle.modelUpdatedAt = Date.now()
    this.persistAgents()
    this.broadcastToRenderer('agent:model-changed', {
      id: handle.id,
      modelOverride,
      variantOverride
    })

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    await handle.bridge?.ensureStreaming()
    await runtime.client.session.promptAsync({
      sessionID: handle.sessionId,
      directory: handle.directory,
      parts: buildMessageParts(text, attachments),
      model: modelOverride,
      ...(variantOverride && { variant: variantOverride })
    })
  }

  /**
   * Fetch messages for an agent's session.
   */
  async getMessages(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const { sessionId, directory } = handle
    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runOpenCodeStep('OpenCode transcript read', 30_000,
      (options) => runtime.client.session.messages({ sessionID: sessionId, directory }, options))

    return result.data
  }

  async getBackgroundShellOutput(agentId: string, shellID: string, cursor: number) {
    const handle = this.agents.get(agentId)
    if (!handle) return

    const runtime = runtimeManager.getRuntime(handle.runtimeId)
    return runtime?.client.getBackgroundShellOutput?.({ sessionID: handle.sessionId, shellID, cursor }, {
      signal: AbortSignal.timeout(5_000)
    })
  }

  async getTodos(agentId: string): Promise<unknown> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runtime.client.session.todo({
      sessionID: handle.sessionId,
      directory: handle.directory
    })

    return result.data
  }

  async getChildSessions(agentId: string): Promise<{ sessions: Array<{ info: unknown; messages: unknown }>; complete: boolean }> {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const runtime = await this.ensureRuntimeForAgent(handle)
    runtimeManager.touchRuntimeActivity(runtime.id)

    return collectChildSessionTranscripts(runtime.client, handle.sessionId, handle.directory)
  }

  /**
   * Fetch session status for all active agents.
   */
  async getSessionStatuses(onlyRuntimeId?: string): Promise<Record<string, AgentSessionStatus>> {
    const statuses: Record<string, AgentSessionStatus> = {}

    // Group agents by runtime
    const byRuntime = new Map<string, AgentHandle[]>()
    for (const handle of this.agents.values()) {
      if (onlyRuntimeId !== undefined && handle.runtimeId !== onlyRuntimeId) continue
      const existing = byRuntime.get(handle.runtimeId) ?? []
      existing.push(handle)
      byRuntime.set(handle.runtimeId, existing)
    }

    for (const [runtimeId, handles] of byRuntime) {
      const runtime = runtimeManager.getRuntime(runtimeId)
      if (!runtime) continue

      try {
        const directory = handles[0].directory
        const awaitingIdleTokens = new Map(this.transientTurnsAwaitingIdle)
        const [result, runningJobs] = await Promise.all([
          runtime.client.session.status({ directory }, { signal: AbortSignal.timeout(5_000) }),
          getRunningJobs(runtime)
        ])

        if (result.data) {
          const sessionStatuses = result.data
          const activeSessionIds = runtime.major === 2 ? Object.keys(sessionStatuses) : undefined
          for (const handle of handles) {
            if (handle.runtimeId !== runtimeId) continue
            this.releaseIdleTransientTurn(handle.sessionId, sessionStatuses, awaitingIdleTokens.get(handle.sessionId))
            statuses[handle.sessionId] = {
              agentId: handle.id,
              status: sessionStatuses[handle.sessionId] ?? { type: 'idle' },
              ...(activeSessionIds && { runtimeId, activeSessionIds, runningJobs })
            }
          }
        }
      } catch (error) {
        console.error(`[AgentController] Failed to get statuses for runtime ${runtimeId}:`, error)
      }
    }

    return statuses
  }

  /**
   * Fetch all pending permissions across all agents.
   */
  async getAllPendingPermissions(): Promise<Array<{ agentId: string; permissions: unknown[]; complete: boolean }>> {
    const result: Array<{ agentId: string; permissions: unknown[]; complete: boolean }> = []

    const byRuntime = new Map<string, AgentHandle[]>()
    for (const handle of this.agents.values()) {
      const existing = byRuntime.get(handle.runtimeId) ?? []
      existing.push(handle)
      byRuntime.set(handle.runtimeId, existing)
    }

    for (const [runtimeId, handles] of byRuntime) {
      const runtime = runtimeManager.getRuntime(runtimeId)
      if (!runtime) continue

      try {
        const directory = handles[0].directory
        const permissionsResult = await runtime.client.permission.list({
          directory
        })

        if (permissionsResult.data && Array.isArray(permissionsResult.data)) {
          const permissions = await dropSettledToolRequests(runtime.client, permissionsResult.data, directory)
          const directOwners = new Map(handles.map((handle) => [handle.sessionId, handle.id]))
          const ownerResult = permissions.some((permission) => !directOwners.has(permission.sessionID))
            ? await buildSessionOwnerIndex(
              runtime.client,
              handles.map((handle) => ({ agentId: handle.id, sessionId: handle.sessionId })),
              directory
            )
            : { owners: directOwners, incompleteAgentIds: new Set<string>() }
          result.push(...groupRequestsByOwner(
            handles.map((handle) => handle.id),
            ownerResult.owners,
            permissions
          ).map((entry) => ({
            agentId: entry.agentId,
            permissions: entry.requests,
            complete: !ownerResult.incompleteAgentIds.has(entry.agentId)
          })))
        }
      } catch (error) {
        console.error(`[AgentController] Failed to get permissions for runtime ${runtimeId}:`, error)
      }
    }

    return result
  }

  /**
   * Fetch all pending questions across all agents.
   */
  async getAllPendingQuestions(): Promise<Array<{ agentId: string; questions: unknown[]; complete: boolean }>> {
    const result: Array<{ agentId: string; questions: unknown[]; complete: boolean }> = []

    const byRuntime = new Map<string, AgentHandle[]>()
    for (const handle of this.agents.values()) {
      const existing = byRuntime.get(handle.runtimeId) ?? []
      existing.push(handle)
      byRuntime.set(handle.runtimeId, existing)
    }

    for (const [runtimeId, handles] of byRuntime) {
      const runtime = runtimeManager.getRuntime(runtimeId)
      if (!runtime) continue

      try {
        const directory = handles[0].directory
        const questionsResult = await runtime.client.question.list({
          directory
        })

        if (questionsResult.data && Array.isArray(questionsResult.data)) {
          const questions = await dropSettledToolRequests(runtime.client, questionsResult.data, directory)
          const directOwners = new Map(handles.map((handle) => [handle.sessionId, handle.id]))
          const ownerResult = questions.some((question) => !directOwners.has(question.sessionID))
            ? await buildSessionOwnerIndex(
              runtime.client,
              handles.map((handle) => ({ agentId: handle.id, sessionId: handle.sessionId })),
              directory
            )
            : { owners: directOwners, incompleteAgentIds: new Set<string>() }
          result.push(...groupRequestsByOwner(
            handles.map((handle) => handle.id),
            ownerResult.owners,
            questions
          ).map((entry) => ({
            agentId: entry.agentId,
            questions: entry.requests,
            complete: !ownerResult.incompleteAgentIds.has(entry.agentId)
          })))
        }
      } catch (error) {
        console.error(`[AgentController] Failed to get questions for runtime ${runtimeId}:`, error)
      }
    }

    return result
  }

  /**
   * List all projects known to a runtime.
   */
  async listProjects(runtimeId: string): Promise<unknown> {
    const runtime = runtimeManager.getRuntime(runtimeId)
    if (!runtime) throw new Error(`Runtime ${runtimeId} not found`)

    const result = await runtime.client.project.list()
    return result.data
  }

  private getActiveSessionIds(): Set<string> {
    return new Set(
      Array.from(this.agents.values()).map((agent) => agent.sessionId)
    )
  }

  /**
   * List existing OpenCode sessions for a directory.
   * Spins up a temporary runtime if needed, then queries the SDK.
   */
  async listSessions(directory: string, limit = 100, runtimeMajor?: OpenCodeMajor): Promise<SessionListPage> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Invalid session limit')
    const runtime = await this.ensureBridgeForDirectory(directory, runtimeMajor)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const result = await runtime.client.session.list({
      directory,
      roots: true,
      limit: limit + 1
    })

    if (!result.data) throw new Error('Failed to list sessions')

    const sessions = result.data

    const tracked = new Map(this.getAllAgents().map((agent) => [agent.sessionId, agent]))

    return {
      hasMore: sessions.length > limit,
      sessions: sessions.slice(0, limit).flatMap((session) => {
        const agent = tracked.get(session.id)
        const upgradeFromV1 = runtime.major === 2 && agent !== undefined && (agent.runtimeMajor ?? 1) === 1
        if (session.parentID || (agent && !upgradeFromV1)) return []
        return [{
          id: session.id,
          runtimeMajor: runtime.major,
          ...(upgradeFromV1 && { upgradeFromV1: true }),
          title: session.title ?? session.id,
          directory: session.directory ?? directory,
          createdAt: session.time?.created ?? 0,
          updatedAt: session.time?.updated ?? 0
        }]
      })
    }
  }

  async getSessionFirstPrompt(directory: string, sessionId: string, runtimeMajor?: OpenCodeMajor): Promise<string> {
    const runtime = await this.ensureBridgeForDirectory(directory, runtimeMajor)
    runtimeManager.touchRuntimeActivity(runtime.id)
    let before: string | undefined
    let firstPrompt = ''
    const seen = new Set<string>()
    const signal = AbortSignal.timeout(15_000)
    for (let page = 0; page < 50; page++) {
      signal.throwIfAborted()
      const result = await runtime.client.session.messages({
        directory, sessionID: sessionId, limit: 100, ...(before ? { before } : {})
      }, { signal })
      if (!result.data) throw new Error('Failed to read session preview')
      const messages = [...result.data].sort((a, b) => a.info.time.created - b.info.time.created || a.info.id.localeCompare(b.info.id))
      for (const message of [...messages].reverse()) {
        if (message.info.role !== 'user') continue
        const text = message.parts
          .filter((part) => part.type === 'text' && !part.synthetic && !part.ignored)
          .map((part) => part.type === 'text' ? part.text : '')
          .join('\n').trim()
        if (text) firstPrompt = text
      }
      if (result.nextCursor === null || (result.nextCursor === undefined && messages.length < 100)) return firstPrompt
      const oldestId = result.nextCursor ?? messages[0].info.id
      if (seen.has(oldestId)) throw new Error('Session preview pagination did not advance')
      seen.add(oldestId)
      before = oldestId
    }
    throw new Error('Session is too long to load its first prompt preview')
  }

  /**
   * List importable root sessions across a Git project's worktrees or from a single folder.
   */
  async listSessionsByProject(projectDirectory: string, runtimeMajor?: OpenCodeMajor): Promise<SessionListEntry[]> {
    const runtime = await this.ensureBridgeForDirectory(projectDirectory, runtimeMajor)
    runtimeManager.touchRuntimeActivity(runtime.id)

    const { session: sessionClient } = runtime.client
    const isGitRepo = workspaceManager.isGitRepo(projectDirectory)
    const directory = isGitRepo ? undefined : realpathSync(projectDirectory)
    const limit = 100
    // OpenCode 1 scopes the list to the runtime's project when the directory is omitted
    const result = isGitRepo && sessionClient.listByProject
      ? await sessionClient.listByProject({ directory: projectDirectory, limit }, { signal: AbortSignal.timeout(10_000) })
      : await sessionClient.list({ directory, roots: true, limit }, { signal: AbortSignal.timeout(10_000) })

    if (!result.data) return []

    const activeSessionIds = this.getActiveSessionIds()

    return result.data
      .filter((session) => !activeSessionIds.has(session.id) && !session.parentID)
      .map((session) => ({
        id: session.id,
        runtimeMajor: runtime.major,
        title: session.title ?? session.id,
        directory: session.directory ?? projectDirectory,
        createdAt: session.time?.created ?? 0,
        updatedAt: session.time?.updated ?? 0
      }))
  }

  /**
   * Import a past OpenCode session into a fresh target directory.
   *
   * OpenCode's `session.fork` pins the new session to the source session's
   * directory because the URL session ID overrides the request directory. That
   * makes a fork into a new worktree run in the old worktree, with events on
   * the old project's stream.
   *
   * Instead we replay: create a fresh session in `targetDirectory`, fetch the
   * source's transcript, and seed the new session with a single synthetic
   * `noReply` text part that summarises the prior conversation. The model picks
   * up the context but actually works in the new worktree. Tool history is
   * compressed to one-line breadcrumbs; large transcripts are clipped to the
   * most recent turns.
   */
  async importSession(options: {
    sourceSessionId: string
    sourceDirectory: string
    targetDirectory: string
    title?: string
    model?: string
    modelVariant?: string
    runtimeMajor?: OpenCodeMajor
    sourceRuntimeMajor?: OpenCodeMajor
    /** Renderer-generated correlation id. See `launchAgent`. */
    launchId?: string
  }): Promise<AgentHandle> {
    const { sourceSessionId, sourceDirectory, targetDirectory, title, model, modelVariant, launchId } = options

    // Target runtime hosts the new session. Source runtime only reads the
    // transcript. It may be the same runtime, but we do not rely on that.
    const { runtime: targetRuntime, directoryContext } = await this.prepareLaunch(targetDirectory, options.runtimeMajor)
    const targetClient = targetRuntime.client

    // Fetch source transcript best effort. If this fails, still create the
    // agent. An empty import is better than stranding a created worktree.
    let sourceTitle: string | undefined
    let sourceMessages: HistoricalSessionMessage[] = []
    try {
      const sourceRuntime = await this.ensureBridgeForDirectory(sourceDirectory, options.sourceRuntimeMajor ?? options.runtimeMajor)
      runtimeManager.touchRuntimeActivity(sourceRuntime.id)
      const sessionInfo = await sourceRuntime.client.session.get({
        sessionID: sourceSessionId,
        directory: sourceDirectory
      })
      sourceTitle = (sessionInfo.data as { title?: string } | undefined)?.title
      const messagesResult = await sourceRuntime.client.session.messages({
        sessionID: sourceSessionId,
        directory: sourceDirectory
      })
      sourceMessages = (messagesResult.data as HistoricalSessionMessage[] | undefined) ?? []
    } catch (error) {
      console.warn(`[AgentController] importSession: failed to fetch source ${sourceSessionId}:`, error)
    }

    const sessionTitle = title?.trim() || getForkedTitle(sourceTitle ?? sourceSessionId)

    // The agent lives in this target session, so events arrive on the target
    // runtime's stream.
    const newSession = await createLaunchSession(targetClient, targetDirectory, sessionTitle)

    const modelOverride = model && model !== 'auto' ? parseModelString(model) : undefined
    const variantOverride = modelVariant && modelVariant !== 'auto' ? modelVariant : undefined

    const agentId = `agent-${this.nextId++}`
    const handle: AgentHandle = {
      id: agentId,
      runtimeId: targetRuntime.id,
      runtimeMajor: targetRuntime.major,
      sessionId: newSession.id,
      directory: targetDirectory,
      projectName: directoryContext.repoName,
      branchName: directoryContext.branchName,
      isWorktree: directoryContext.isWorktree,
      workspaceName: directoryContext.workspaceName,
      prompt: '',
      title: sessionTitle,
      displayName: '',
      taskSummary: '',
      modelOverride,
      variantOverride,
      modelUpdatedAt: modelOverride || variantOverride ? Date.now() : undefined,
      bridge: this.bridges.get(targetRuntime.id)!
    }

    this.agents.set(agentId, handle)
    this.persistAgents()

    // Broadcast before seeding so the renderer can attach SSE events to this
    // agent. This matches `launchAgent`.
    this.broadcastToRenderer('agent:launched', {
      id: agentId,
      runtimeId: targetRuntime.id,
      runtimeMajor: targetRuntime.major,
      sessionId: newSession.id,
      directory: targetDirectory,
      projectName: handle.projectName,
      branchName: handle.branchName,
      isWorktree: handle.isWorktree,
      workspaceName: handle.workspaceName,
      prompt: '',
      title: sessionTitle,
      modelOverride: handle.modelOverride,
      variantOverride: handle.variantOverride,
      launchId
    })

    // Seed the new session with the prior conversation as a single synthetic
    // `noReply` injects context without an assistant response. `synthetic`
    // lets OpenCode and the renderer treat it as hidden context.
    const seedText = buildImportContextBlob({
      sourceTitle: sourceTitle ?? sourceSessionId,
      sourceDirectory,
      targetDirectory,
      messages: sourceMessages
    })

    if (seedText) {
      await handle.bridge?.ensureStreaming()
      try {
        await targetClient.session.prompt({
          sessionID: newSession.id,
          directory: targetDirectory,
          noReply: true,
          parts: [{ type: 'text', text: seedText, synthetic: true }],
          ...(handle.modelOverride && { model: handle.modelOverride }),
          ...(handle.variantOverride && { variant: handle.variantOverride })
        })
      } catch (error) {
        // Seeding is best effort. A fresh session without context still works.
        console.warn(`[AgentController] importSession: seeding context failed for ${agentId}:`, error)
      }
    }

    console.log(`[AgentController] Imported agent ${agentId} (session ${newSession.id}) from ${sourceSessionId} into ${targetDirectory}`)

    return handle
  }

  /**
   * Resume an existing OpenCode session by importing it into orchestration.
   * Unlike launchAgent, this does NOT call session.create — it attaches
   * to an existing sessionId.
   */
  async resumeAgent(options: {
    directory: string
    sessionId: string
    title?: string
    runtimeMajor?: OpenCodeMajor
    expectedAgentId?: string
  }): Promise<AgentHandle> {
    const { directory, sessionId, title, expectedAgentId } = options

    const findExisting = () => this.getAllAgents().find((agent) => agent.sessionId === sessionId)
    const tracked = findExisting()
    if (expectedAgentId !== undefined && tracked?.id !== expectedAgentId) {
      throw new Error('This session is no longer attached to the agent.')
    }
    const runtime = await this.ensureBridgeForDirectory(directory, options.runtimeMajor ?? (tracked ? tracked.runtimeMajor ?? 1 : undefined))
    const session = runtime.major === 2 ? await this.getReleasedSession(runtime, sessionId) : undefined
    const existing = findExisting()
    if (tracked && existing !== tracked) throw new Error('The fleet row changed while restoring this session. Try again.')
    if (existing && existing.directory !== directory &&
      (!session || realpathSync(existing.directory) !== session.directory)) {
      throw new Error('The session is already tracked in a different directory')
    }
    if (existing && runtime.major !== undefined && (existing.runtimeMajor ?? 1) !== runtime.major) {
      if (options.runtimeMajor !== 2 || (existing.runtimeMajor ?? 1) !== 1 || !session) {
        throw new Error(`This session is already tracked on OpenCode ${existing.runtimeMajor ?? 1}`)
      }
      await this.checkV1Upgrade(existing, session)
    }
    const directoryContext = workspaceManager.getDirectoryContext(directory)
    runtimeManager.touchRuntimeActivity(runtime.id)

    if (existing) {
      existing.runtimeId = runtime.id
      existing.runtimeMajor = runtime.major
      existing.bridge = this.bridges.get(runtime.id)!
      if (title !== undefined) existing.title = title
      this.persistAgents()
      this.broadcastToRenderer('agent:launched', {
        id: existing.id,
        runtimeId: existing.runtimeId,
        runtimeMajor: existing.runtimeMajor,
        sessionId,
        directory: existing.directory,
        projectName: existing.projectName,
        branchName: existing.branchName,
        isWorktree: existing.isWorktree,
        workspaceName: existing.workspaceName,
        prompt: existing.prompt,
        title: existing.title,
        modelOverride: existing.modelOverride,
        variantOverride: existing.variantOverride
      })
      return existing
    }

    const sessionTitle = title ?? session?.title ?? `resumed-${this.nextId}`

    const agentId = `agent-${this.nextId++}`
    const handle: AgentHandle = {
      id: agentId,
      runtimeId: runtime.id,
      runtimeMajor: runtime.major,
      sessionId,
      directory,
      projectName: directoryContext.repoName,
      branchName: directoryContext.branchName,
      isWorktree: directoryContext.isWorktree,
      workspaceName: directoryContext.workspaceName,
      prompt: '',
      title: sessionTitle,
      displayName: '',
      taskSummary: '',
      bridge: this.bridges.get(runtime.id)!
    }

    this.agents.set(agentId, handle)
    await this.reconcileModelFromSession(handle, runtime, session)
    this.persistAgents()

    this.broadcastToRenderer('agent:launched', {
      id: agentId,
      runtimeId: runtime.id,
      runtimeMajor: runtime.major,
      sessionId,
      directory,
      projectName: handle.projectName,
      branchName: handle.branchName,
      isWorktree: handle.isWorktree,
      workspaceName: handle.workspaceName,
      prompt: '',
      title: sessionTitle,
      modelOverride: handle.modelOverride,
      variantOverride: handle.variantOverride
    })

    console.log(`[AgentController] Resumed agent ${agentId} (session ${sessionId}) in ${directory}`)

    return handle
  }

  private async checkV1Upgrade(handle: AgentHandle, migrated: RuntimeSession): Promise<void> {
    const { id, directory, sessionId, runtimeId } = handle
    const userAction = this.lastUserActionAt.get(id)
    const source = await runtimeManager.ensureRuntime(directory, 1)
    const request = { signal: AbortSignal.timeout(5_000), throwOnError: true }
    const [statuses, session] = await Promise.all([
      source.client.session.status({ directory }, request),
      source.client.session.get({ directory, sessionID: sessionId }, request)
    ])
    if (!statuses.data || (statuses.data[sessionId]?.type ?? 'idle') !== 'idle') {
      throw new Error('Wait for the OpenCode 1 session to finish before switching')
    }
    const updated = session.data?.time?.updated
    const migratedUpdated = migrated.time?.updated
    if (session.data?.id !== sessionId || updated === undefined || migratedUpdated === undefined) {
      throw new Error('Could not verify the OpenCode 1 session against the migrated copy')
    }
    if (updated !== migratedUpdated) {
      throw new Error(updated > migratedUpdated
        ? 'OpenCode 1 has changes newer than the migrated session'
        : 'The OpenCode 2 session has changed since migration')
    }
    if (leaseRegistry.hasActiveLeaseForDirectory(directory, sessionId) || this.stallRecoveries.has(id) ||
      this.agents.get(id) !== handle || handle.runtimeId !== runtimeId || handle.sessionId !== sessionId ||
      this.lastUserActionAt.get(id) !== userAction) {
      throw new Error('The OpenCode 1 session is in use. Try again when it is idle.')
    }
  }

  getAgent(agentId: string): AgentHandle | undefined {
    return this.agents.get(agentId)
  }

  getAllAgents(): AgentHandle[] {
    return Array.from(this.agents.values())
  }

  /**
   * Remove an agent from orchestration and clean up its resources.
   *
   * Bookkeeping (map removal + persist) is synchronous so the IPC response
   * is fast.  Expensive cleanup (runtime stop, worktree removal) runs in
   * the background and never blocks the caller.
   */
  removeAgent(agentId: string): void {
    const handle = this.agents.get(agentId)
    if (!handle) throw new Error(`Agent ${agentId} not found`)

    const recovery = this.stallRecoveries.get(agentId)
    if (recovery) recovery.cancelled = true
    this.lastUserActionAt.delete(agentId)

    const otherAgents = Array.from(this.agents.values()).filter((agent) => agent.id !== agentId)
    const shouldStopRuntime = !otherAgents.some((agent) => agent.runtimeId === handle.runtimeId)
    const shouldRemoveWorktree = handle.isWorktree && !otherAgents.some((agent) => agent.directory === handle.directory)

    this.agents.delete(agentId)
    this.persistAgents()

    void this.backgroundCleanup(handle, shouldStopRuntime, shouldRemoveWorktree)
  }

  private async backgroundCleanup(
    handle: AgentHandle,
    shouldStopRuntime: boolean,
    shouldRemoveWorktree: boolean
  ): Promise<void> {
    try {
      if (shouldStopRuntime) {
        await this.stopRuntime(handle.runtimeId)
      }
    } catch (error) {
      console.error(`[AgentController] Background runtime cleanup failed for ${handle.id}:`, error)
    }

    try {
      if (shouldRemoveWorktree) {
        const repoRoot = await workspaceManager.getCommonRepoRoot(handle.directory)
        await workspaceManager.removeWorktree(repoRoot, handle.directory)
      }
    } catch (error) {
      console.error(`[AgentController] Background worktree cleanup failed for ${handle.id}:`, error)
    }
  }

  startIdleRuntimeChecks(): void {
    if (this.idleRuntimeTimer) return

    this.idleRuntimeTimer = setInterval(() => {
      void this.stopIdleRuntimes()
    }, IDLE_RUNTIME_CHECK_INTERVAL_MS)
  }

  /**
   * Stop all agents and bridges.
   */
  stopAll(): void {
    if (this.idleRuntimeTimer) {
      clearInterval(this.idleRuntimeTimer)
      this.idleRuntimeTimer = null
    }

    for (const bridge of this.bridges.values()) {
      bridge.stop()
    }
    this.bridges.clear()
    this.agents.clear()
    runtimeManager.stopAll()
  }

  /**
   * Check agent status and send desktop notification if appropriate.
   */
  checkAndNotify(agentId: string, status: NotifiableEventType, agentName: string, projectName?: string, preview?: string): void {
    notificationService.checkAndNotify(agentId, status, agentName, projectName, preview)

    // Update badge count with number of blocked agents (needs_approval + needs_input)
    const blockedStatuses: NotifiableEventType[] = ['needs_approval', 'needs_input']
    if (blockedStatuses.includes(status)) {
      this.updateBadgeFromAgents()
    }
  }

  /**
   * Recalculate and update the dock badge count based on blocked agents.
   */
  private updateBadgeFromAgents(): void {
    // Badge count is managed externally; callers should invoke updateBadgeCount directly
    // when they have accurate blocked-agent counts from session statuses.
  }

  /**
   * Update the app dock badge with the count of blocked agents.
   */
  updateBadgeCount(blockedCount: number): void {
    notificationService.updateBadgeCount(blockedCount)
  }

  private async ensureBridgeForDirectory(directory: string, major?: OpenCodeMajor): Promise<RuntimeInfo> {
    const runtime = await runtimeManager.ensureRuntime(directory, major)

    if (!this.bridges.has(runtime.id)) {
      const bridge = new EventBridge(
        runtime.id,
        directory,
        runtime.client,
        (event) => this.recordSessionActivity(event, runtime.id)
      )
      this.bridges.set(runtime.id, bridge)
      await bridge.start()
    }

    return runtime
  }

  private async prepareLaunch(directory: string, major?: OpenCodeMajor) {
    try {
      const runtime = await this.ensureBridgeForDirectory(directory, major)
      runtimeManager.touchRuntimeActivity(runtime.id)
      return { runtime, directoryContext: workspaceManager.getDirectoryContext(directory) }
    } catch (error) {
      throw Object.assign(new LaunchRetryableError(error instanceof Error ? error.message : String(error)), { cause: error })
    }
  }

  private recordSessionActivity(event: { type: string; properties: unknown }, runtimeId: string): void {
    const properties = openCodeEventFields(event.properties)
    if (!properties) return
    const info = openCodeEventFields(properties.info)
    const nested = openCodeEventFields(properties.part) ?? info
    const sessionId = openCodeEventId(properties.sessionID) ?? openCodeEventId(nested?.sessionID)
    const parentSessionId = event.type.startsWith('session.') ? openCodeEventId(info?.parentID) : undefined
    const infoId = openCodeEventId(info?.id)
    const ownerID = parentSessionId ?? sessionId ?? infoId
    const owner = this.getAllAgents().find((agent) => agent.sessionId === ownerID)
    if (owner?.runtimeId && owner.runtimeId !== runtimeId) return
    if (event.type === 'session.created') {
      if (infoId && parentSessionId) this.sessionParents.set(infoId, parentSessionId)
      return
    }
    if (event.type === 'session.idle' || event.type === 'session.status') {
      const status = openCodeEventFields(properties.status)
      if (sessionId && (event.type === 'session.idle' || status?.type === 'idle')) {
        this.transientTurnsAwaitingIdle.delete(sessionId)
      }
      return
    }
    if (!event.type.startsWith('message.') && event.type !== 'question.asked' && event.type !== 'permission.asked') {
      return
    }
    if (!sessionId) return
    if (event.type === 'message.updated') {
      this.syncModelFromUserMessage(sessionId, nested)
    }
    if (event.type === 'message.part.updated') {
      const childSessionId = getChildSessionId(nested?.state, nested?.tool)
      if (childSessionId) this.sessionParents.set(childSessionId, sessionId)
    }

    const at = Date.now()
    const visited = new Set<string>()
    let currentSessionId: string | undefined = sessionId
    while (currentSessionId && !visited.has(currentSessionId)) {
      visited.add(currentSessionId)
      const current = this.sessionActivity.get(currentSessionId)
      this.sessionActivity.set(currentSessionId, { version: (current?.version ?? 0) + 1, at })
      currentSessionId = this.sessionParents.get(currentSessionId)
    }
  }

  private syncModelFromUserMessage(sessionId: string, info: Record<string, unknown> | undefined): void {
    if (info?.role !== 'user') return
    const model = info.model as Record<string, unknown> | undefined
    if (typeof model?.providerID !== 'string' || typeof model.modelID !== 'string') return

    const handle = Array.from(this.agents.values()).find((agent) => agent.sessionId === sessionId)
    if (!handle) return

    const createdAt = this.getModelMessageCreatedAt(info)
    if (createdAt <= (handle.modelUpdatedAt ?? 0)) return
    handle.modelUpdatedAt = createdAt

    // Commands and compactions use a temporary model for one turn.
    if (this.isTransientModelTurnActive(sessionId)) {
      this.persistAgents()
      return
    }

    const messageVariant = readMessageVariant(info, model)
    const variantOverride = messageVariant ?? handle.variantOverride
    if (
      handle.modelOverride?.providerID === model.providerID &&
      handle.modelOverride.modelID === model.modelID &&
      handle.variantOverride === variantOverride
    ) return

    handle.modelOverride = { providerID: model.providerID, modelID: model.modelID }
    handle.variantOverride = variantOverride
    this.persistAgents()
    this.broadcastToRenderer('agent:model-changed', {
      id: handle.id,
      modelOverride: handle.modelOverride,
      variantOverride: handle.variantOverride
    })
  }

  private async withTransientModelTurn<T>(
    handle: AgentHandle,
    runtime: RuntimeInfo,
    run: () => Promise<T>
  ): Promise<T> {
    const sessionId = handle.sessionId
    const activeTurns = (this.activeTransientModelTurns.get(sessionId) ?? 0) + 1
    this.activeTransientModelTurns.set(sessionId, activeTurns)
    let requestCompleted = false
    try {
      const result = await run()
      requestCompleted = !hasRequestError(result)
      return result
    } finally {
      // A failed request, such as a client timeout on a long command, does not
      // stop the server turn. Keep the guard until the session reports idle.
      const awaitingIdleToken = requestCompleted ? undefined : ++this.nextTransientTurnToken
      if (awaitingIdleToken) this.transientTurnsAwaitingIdle.set(sessionId, awaitingIdleToken)
      const remainingTurns = (this.activeTransientModelTurns.get(sessionId) ?? 1) - 1
      if (remainingTurns > 0) this.activeTransientModelTurns.set(sessionId, remainingTurns)
      else this.activeTransientModelTurns.delete(sessionId)
      if (awaitingIdleToken) void this.releaseTransientTurnIfIdle(handle.directory, runtime, sessionId, awaitingIdleToken)
    }
  }

  private isTransientModelTurnActive(sessionId: string): boolean {
    return this.activeTransientModelTurns.has(sessionId) || this.transientTurnsAwaitingIdle.has(sessionId)
  }

  private async releaseTransientTurnIfIdle(
    directory: string,
    runtime: RuntimeInfo,
    sessionId: string,
    token: number
  ): Promise<void> {
    try {
      const result = await runtime.client.session.status({ directory })
      const statuses = result.data as Record<string, { type: string }> | undefined
      if (statuses) this.releaseIdleTransientTurn(sessionId, statuses, token)
    } catch {
      // Status polling or the next session idle event releases the guard.
    }
  }

  // The token rejects a snapshot taken before a newer failed request replaced the guard.
  private releaseIdleTransientTurn(
    sessionId: string,
    statuses: Record<string, { type: string }>,
    token: number | undefined
  ): void {
    if (token === undefined || this.transientTurnsAwaitingIdle.get(sessionId) !== token) return
    if ((statuses[sessionId]?.type ?? 'idle') === 'idle') this.transientTurnsAwaitingIdle.delete(sessionId)
  }

  private getModelMessageCreatedAt(info: Record<string, unknown>): number {
    const time = info.time as Record<string, unknown> | undefined
    return typeof time?.created === 'number' ? time.created : Date.now()
  }

  private async getReleasedSession(runtime: RuntimeInfo, sessionID: string): Promise<RuntimeSession> {
    const { data } = await runtime.client.session.get({ sessionID, directory: runtime.directory }, {
      signal: AbortSignal.timeout(10_000), throwOnError: true
    })
    if (data?.id !== sessionID) throw new Error(`OpenCode 2 did not find session ${sessionID}`)
    if (data.directory !== realpathSync(runtime.directory)) throw new Error('OpenCode 2 session directory does not match the agent')
    return data
  }

  private async reconcileModelFromSession(handle: AgentHandle, runtime: RuntimeInfo, session?: RuntimeSession): Promise<void> {
    try {
      if (runtime.major === 2) {
        const model = (session ?? await this.getReleasedSession(runtime, handle.sessionId)).model
        if (!handle.modelOverride && !handle.modelUpdatedAt && model) {
          handle.modelOverride = { providerID: model.providerID, modelID: model.modelID }
          handle.variantOverride = model.variant === 'default' ? undefined : model.variant
        }
        return
      }
      const result = await runtime.client.session.messages({
        sessionID: handle.sessionId,
        directory: handle.directory
      }, { signal: AbortSignal.timeout(10_000) })
      let latest: Record<string, unknown> | undefined
      for (const entry of result.data ?? []) {
        const info = { ...entry.info }
        if (info?.role !== 'user' || !info.model) continue
        if (!latest || this.getModelMessageCreatedAt(info) >= this.getModelMessageCreatedAt(latest)) {
          latest = info
        }
      }
      if (latest) this.syncModelFromUserMessage(handle.sessionId, latest)
    } catch {
      // Model reconciliation is best effort; persisted state remains usable.
    }
  }

  private async ensureRuntimeForAgent(handle: AgentHandle): Promise<RuntimeInfo> {
    const existingRuntime = runtimeManager.getRuntime(handle.runtimeId)
    if (existingRuntime && handle.bridge) return existingRuntime

    // Runtime was stopped (idle timeout, crash, etc.) — spin up a fresh one.
    // OpenCode persists sessions to disk, so the existing sessionId remains valid.
    console.log(`[AgentController] Reconnecting agent ${handle.id} to a new runtime`)
    const runtime = await this.ensureBridgeForDirectory(handle.directory, handle.runtimeMajor)
    if (runtime.major === 2) await this.getReleasedSession(runtime, handle.sessionId)
    handle.runtimeId = runtime.id
    handle.runtimeMajor = runtime.major
    handle.bridge = this.bridges.get(runtime.id)!
    this.persistAgents()

    this.broadcastToRenderer('agent:launched', {
      id: handle.id,
      runtimeId: handle.runtimeId,
      runtimeMajor: handle.runtimeMajor,
      sessionId: handle.sessionId,
      directory: handle.directory,
      projectName: handle.projectName,
      branchName: handle.branchName,
      isWorktree: handle.isWorktree,
      workspaceName: handle.workspaceName,
      prompt: handle.prompt,
      title: handle.title,
      modelOverride: handle.modelOverride,
      variantOverride: handle.variantOverride
    })

    return runtime
  }

  private async stopIdleRuntimes(): Promise<void> {
    if (this.stoppingIdleRuntimes) return
    this.stoppingIdleRuntimes = true

    try {
      const idleTimeoutMs = Number.parseInt(
        process.env.OC_ORCHESTRATOR_RUNTIME_IDLE_TIMEOUT_MS ?? `${DEFAULT_RUNTIME_IDLE_TIMEOUT_MS}`,
        10
      )

      if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return

      const now = Date.now()
      const idleRuntimes = runtimeManager
        .getAllRuntimes()
        .filter((runtime) => {
          if (now - runtime.lastActivityAt < idleTimeoutMs) return false
          // Skip runtimes whose directory has an active lease — an external
          // tool (e.g. an attached opencode TUI) is keeping them alive.
          if (leaseRegistry.hasActiveLeaseForDirectory(runtime.directory)) {
            console.log(
              `[AgentController] Keeping runtime ${runtime.id} alive: active lease on ${runtime.directory}`
            )
            return false
          }
          return true
        })

      await Promise.all(
        idleRuntimes.map(async (runtime) => {
          if (runtime.client.listRunningJobs) {
            const jobs = await getRunningJobs(runtime)
            if (!jobs) return
            try {
              const directory = realpathSync(runtime.directory)
              const sessions = await Promise.all([...new Set(jobs.map((job) => job.sessionID))]
                .map((sessionID) => runtime.client.session.get({ sessionID }, {
                  signal: AbortSignal.timeout(10_000), throwOnError: true
                })))
              if (sessions.some(({ data }) => !data?.directory || data.directory === directory)) return
            } catch {
              return
            }
            if (now - runtime.lastActivityAt < idleTimeoutMs
              || leaseRegistry.hasActiveLeaseForDirectory(runtime.directory)) return
          }
          console.log(
            `[AgentController] Stopping idle runtime ${runtime.id} after ${Math.round((now - runtime.lastActivityAt) / 1000)}s of inactivity`
          )
          await this.stopRuntime(runtime.id)
        })
      )
    } finally {
      this.stoppingIdleRuntimes = false
    }
  }

  async stopRuntime(runtimeId: string): Promise<void> {
    const bridge = this.bridges.get(runtimeId)
    if (bridge) {
      bridge.stop()
      this.bridges.delete(runtimeId)
    }

    await runtimeManager.stopRuntime(runtimeId)
  }

  private loadPersistedAgents(): PersistedAgentHandle[] {
    const rawValue = database.getPreference(ACTIVE_AGENTS_PREFERENCE_KEY)
    if (!rawValue) return []

    try {
      const parsedValue = JSON.parse(rawValue) as unknown
      if (!Array.isArray(parsedValue)) return []

      return parsedValue.filter((candidate): candidate is PersistedAgentHandle => {
        if (!candidate || typeof candidate !== 'object') return false

        const agent = candidate as Record<string, unknown>
        return typeof agent.id === 'string'
          && typeof agent.sessionId === 'string'
          && typeof agent.directory === 'string'
          && typeof agent.prompt === 'string'
          && typeof agent.title === 'string'
      })
    } catch (error) {
      console.error('[AgentController] Failed to parse persisted agents:', error)
      return []
    }
  }

  private persistAgents(): void {
    const persistedAgents: PersistedAgentHandle[] = Array.from(this.agents.values()).map((agent) => ({
      id: agent.id,
      runtimeMajor: agent.runtimeMajor,
      sessionId: agent.sessionId,
      directory: agent.directory,
      prompt: agent.prompt,
      title: agent.title,
      displayName: agent.displayName,
      taskSummary: agent.taskSummary,
      persistedStatus: agent.persistedStatus,
      labelIds: agent.labelIds,
      prUrl: agent.prUrl,
      modelOverride: agent.modelOverride,
      variantOverride: agent.variantOverride,
      modelUpdatedAt: agent.modelUpdatedAt
    }))

    database.setPreference(ACTIVE_AGENTS_PREFERENCE_KEY, JSON.stringify(persistedAgents))
  }

  private bumpNextId(agentId: string): void {
    const match = agentId.match(/^agent-(\d+)$/)
    const numericId = match ? Number.parseInt(match[1], 10) : Number.NaN
    if (!Number.isNaN(numericId)) {
      this.nextId = Math.max(this.nextId, numericId + 1)
    }
  }

  private broadcastToRenderer(channel: string, data: unknown): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, data)
      }
    }
  }
}

export const agentController = new AgentController()
