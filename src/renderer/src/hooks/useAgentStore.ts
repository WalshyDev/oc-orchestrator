import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import type { JobInfo } from '@opencode/client'
import { getChildSessionId, openCodeEventFields, openCodeEventId, type OpenCodeMajor } from '../../../shared/opencode'
import type { AgentRetry, AgentStatus } from '../types'
import type {
  OpenCodeEventPayload,
  AgentLaunchedPayload,
  AgentModelChangedPayload,
  AgentPrUrlUpdatedPayload,
  AgentStatusesPayload,
  IpcResult,
  MessageAttachment,
  PermissionRequest as PermissionRequestPayload
} from '../types/api'
import {
  ensureProvidersLoaded,
  invalidateProviderCache,
  lookupContextLimit,
  resolveEffectiveVariant,
  subscribeToContextLimits,
  type ProviderData
} from './useModelOptions'
import {
  AbandonedLaunches,
  applyLaunchFailure,
  buildPlaceholderAgent,
  planArrival,
  PLACEHOLDER_ID_PREFIX,
  UNRESOLVED_MODEL_LABEL,
  advanceLaunchCleanup,
  type LaunchCleanup,
  type LaunchEvent,
  type PlaceholderOptions
} from './placeholderLaunch'
import {
  appendVisibleTextDelta,
  associateChildSessions,
  collectSessionSubtreeIds,
  getActiveAssistantMessage,
  getToolJobId,
  getToolMetadataOutput,
  isSubagentTool,
  mergeLiveMessagePart,
  type ChildSessionDescriptor
} from '../lib/subagent-progress'
import {
  createOptimisticUserMessage,
  OPTIMISTIC_PREFIX,
  replaceNextOptimisticUserFilePart
} from '../lib/optimistic-message'
import { getPendingInterruptStatus } from '../lib/interrupt-status'
import { loadSettings } from '../data/settings'
import { recordRecentModel } from './useRecentModels'
import { deleteAgentSettings, loadAgentAutoRecoverSetting, resolveAutoRecoverStalledResponses } from '../data/agentSettings'

// Deduplication cache for provider error toasts per runtime to avoid flicker.
const toastDedup = new Map<string, { sig: string; expiresAt: number }>()

interface MessageModelInfo {
  role: 'user' | 'assistant'
  modelID?: string
  model?: { modelID?: string }
  providerID?: string
  variant?: string
}

interface HistoricalMessageInfo extends MessageModelInfo {
  id: string
  sessionID: string
  /** Present on AssistantMessage — the ID of the user message that triggered this response */
  parentID?: string
  time?: {
    created?: number
    completed?: number
  }
  cost?: number
  tokens?: {
    total?: number
    input: number
    output: number
    reasoning?: number
    cache?: {
      read?: number
      write?: number
    }
  }
  /** Present on AssistantMessage when the provider rejected or errored on the turn
   *  (e.g. ContextOverflowError, ProviderAuthError). */
  error?: {
    name?: string
    message?: string
    data?: unknown
  }
}

interface HistoricalMessagePart {
  id: string
  type: string
  text?: string
  synthetic?: boolean
  ignored?: boolean
  tool?: string
  state?: {
    status?: string
    output?: string
    error?: string
    title?: string
    raw?: string
    input?: unknown
    metadata?: Record<string, unknown>
  }
  reasoning?: string
  reason?: string
  snapshot?: string
}

interface HistoricalSessionMessage {
  info: HistoricalMessageInfo
  parts: HistoricalMessagePart[]
}

interface HistoryReadOptions {
  limit?: number
  transcriptOnly?: boolean
}

interface HistoryRead extends HistoryReadOptions {
  promise: Promise<boolean | undefined>
}

type ChildSessionInfo = ChildSessionDescriptor

interface HydratedChildSession {
  info: ChildSessionInfo
  messages: unknown
}

interface ChildSessionHydrationResult {
  sessions: HydratedChildSession[]
  complete: boolean
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

export interface AgentTodo {
  content: string
  status: TodoStatus
  priority?: string
}

interface PendingQuestionSnapshot {
  agentId: string
  questions: Array<{ id: string; sessionID: string; questions: LiveQuestionInfo[] }>
  complete?: boolean
}

interface PendingPermissionSnapshot {
  agentId: string
  permissions: PermissionRequestPayload[]
  complete?: boolean
}

// ── Agent State ──

export interface LiveAgent {
  id: string
  runtimeId: string
  runtimeMajor?: OpenCodeMajor
  sessionId: string
  directory: string
  name: string
  projectName: string
  branchName: string
  isWorktree: boolean
  workspaceName: string
  taskSummary: string
  status: AgentStatus
  labelIds: string[]
  model: string
  /** The model set by the user or resolved from the runtime config. */
  configuredModel?: string
  /** Full provider/model value used by model selectors and prompt overrides. */
  configuredModelPath?: string
  /** Explicit per-agent override sent with prompts and commands. */
  modelOverridePath?: string
  /** The effective variant used by the latest top-level assistant turn. */
  variant: string
  /** Variant explicitly configured through OCO, separate from the effective value. */
  configuredVariant?: string
  configuredEffectiveVariant?: string
  lastActivityAt: number
  retry?: AgentRetry
  blockedSince?: number
  prUrl: string | null
  cost: number
  tokens: { input: number; output: number }
  /** Approximate tokens consumed in the current context window — the number
   *  the provider will re-send on the next turn. Opencode reports tokens.total
   *  when available; we fall back to input + cache.read otherwise. Used with
   *  contextLimit to drive the ≥80% usage warning in the UI. */
  contextTokens?: number
  /** Provider-reported context window limit for the agent's current model.
   *  Populated from assistant message metadata; cleared when the model changes. */
  contextLimit?: number
  /** Raw modelID from the latest assistant message (e.g. "claude-sonnet-4-20250514").
   *  Used to look up the context limit from the provider cache. Separate from
   *  `model` (the formatted display name) and `configuredModel` (the setting). */
  rawModelId?: string
  rawProviderId?: string
  rawMessageVariant?: string
  observedModelAt?: number
  /** Whether the name was auto-generated and should be replaced by the first prompt */
  autoNamed?: boolean
  /** Timestamp of last user response (sendMessage/replyToQuestion/respondToPermission).
   *  Used to guard against stale SSE events that would re-block the agent. */
  respondedAt?: number
  /** Most recent session-level error surfaced by the server (e.g. ContextOverflowError).
   *  Presence drives an error banner in the detail drawer; cleared by user dismiss
   *  or by a new successful assistant turn. */
  lastError?: LiveAgentError
  inputReason?: 'question' | 'error'
  /** True while a compactSession RPC is in flight or the server has acknowledged
   *  compaction but session.compacted hasn't arrived yet. Drives the spinner and
   *  disabled states on the Compact buttons so the user can see progress. */
  compacting?: boolean
  /** True for a placeholder row created the instant the user hits Launch, before
   *  main has spawned a runtime and created a session. It has no server-side
   *  counterpart, so callers must not send IPC for it. Retired by
   *  handleAgentLaunched once the real agent arrives, or flipped to 'errored'
   *  in place if the launch fails. */
  pending?: boolean
  launchId?: string
  /** Worktree created for a placeholder before the launch reached main. If the
   *  launch then fails, no agent will ever own this directory, so dismissing the
   *  row has to clean it up. */
}

export interface LiveAgentError {
  /** Error name from the server (e.g. 'ContextOverflowError', 'ProviderAuthError'). */
  name: string
  message?: string
  /** Raw data payload from the server, surfaced for diagnostics. */
  data?: unknown
  sessionId: string
  occurredAt: number
}

export interface LivePermission {
  id: string
  agentId: string
  sessionId: string
  type: string
  title: string
  pattern?: string | string[]
  createdAt: number
}

export interface LiveQuestionOption {
  label: string
  description: string
}

export interface LiveQuestionInfo {
  question: string
  header: string
  options: LiveQuestionOption[]
  multiple?: boolean
  custom?: boolean
}

export interface LiveQuestion {
  id: string
  agentId: string
  sessionId: string
  questions: LiveQuestionInfo[]
  createdAt: number
}

export interface LiveMessage {
  id: string
  role: 'user' | 'assistant'
  sessionId: string
  createdAt: number
  updatedAt?: number
  completedAt?: number
  errored?: boolean
  invoked?: boolean
  modelId?: string
  providerID?: string
  variant?: string
  parts: LiveMessagePart[]
}

export function getAssistantResponseMetadata(info: {
  role?: unknown
  providerID?: unknown
  variant?: unknown
}): Pick<LiveMessage, 'providerID' | 'variant'> {
  if (info.role !== 'assistant') return {}

  return {
    providerID: typeof info.providerID === 'string' ? info.providerID : undefined,
    variant: typeof info.variant === 'string' ? info.variant : undefined
  }
}

export interface LiveMessagePart {
  id: string
  type: 'text' | 'tool' | 'reasoning' | 'step-start' | 'step-finish' | 'file' | 'compaction' | string
  text?: string
  toolName?: string
  toolState?: string
  toolInput?: string
  toolTitle?: string
  jobId?: string
  backgroundShell?: import('../lib/background-jobs').BackgroundShell
  fileMime?: string
  fileUrl?: string
  fileName?: string
  /** For compaction parts — whether the compaction was auto-triggered by the server. */
  compactionAuto?: boolean
  /** For compaction parts — whether the compaction was triggered by a context overflow. */
  compactionOverflow?: boolean
  /** For task-tool parts — sessionId of the sub-agent. The task tool reports
   *  this via ctx.metadata({ metadata: { sessionId } }) when the sub-session
   *  starts; all streaming progress is emitted against this child sessionId
   *  (not the parent), so the UI has to read from that bucket to show live
   *  output while the task runs. */
  childSessionId?: string
  /** OpenCode-internal flag: text injected programmatically (e.g. our session
   *  import seed, or OpenCode's own system reminders). The UI hides these from
   *  the transcript and skips them when deriving the task summary / agent name. */
  synthetic?: boolean
}

export interface FileChangeRecord {
  path: string
  action: 'created' | 'modified' | 'deleted'
  timestamp: number
}

export interface EventLogEntry {
  id: string
  type: string
  summary: string
  timestamp: number
  data: unknown
}

// ── Store ──

interface AgentStoreState {
  agents: Map<string, LiveAgent>
  permissions: Map<string, LivePermission>
  questions: Map<string, LiveQuestion>
  messages: Map<string, LiveMessage[]> // keyed by sessionId
  todos: Map<string, AgentTodo[]> // keyed by sessionId
  fileChanges: Map<string, FileChangeRecord[]> // keyed by sessionId
  eventLog: Map<string, EventLogEntry[]> // keyed by sessionId
  healthy: boolean
  initializing: boolean
}

let state: AgentStoreState = {
  agents: new Map(),
  permissions: new Map(),
  questions: new Map(),
  messages: new Map(),
  todos: new Map(),
  fileChanges: new Map(),
  eventLog: new Map(),
  healthy: true,
  initializing: true
}

let eventCounter = 0

// Per-collection version counters. Incremented only when the corresponding Map
// is actually mutated, allowing downstream useMemo hooks to skip re-derivation
// when an SSE event only touches a different collection (e.g. a message update
// shouldn't re-create the agents array).
let agentsVersion = 0
let permissionsVersion = 0
let questionsVersion = 0
let messagesVersion = 0
let todosVersion = 0
let fileChangesVersion = 0
let eventLogVersion = 0

// Tracks agents whose taskSummary was set via an explicit override (e.g. "Create PR",
// "/review") so the SSE echo of the raw prompt text doesn't clobber the friendly label.
// Cleared when a server-generated session title arrives (which is a better summary).
const taskSummaryLocked = new Set<string>()

// Agents that were just created via an external attachment (e.g. voice-prompt
// hitting POST /sessions).  FleetTable reads this to apply a brief flash
// animation on the row.  Entries clear after RECENTLY_ATTACHED_TTL_MS.
const recentlyAttachedAgents = new Set<string>()
const RECENTLY_ATTACHED_TTL_MS = 4_000
const pendingModelChanges = new Map<string, AgentModelChangedPayload>()
const pendingPrUrlUpdates = new Map<string, string>()

export function isRecentlyAttached(agentId: string): boolean {
  return recentlyAttachedAgents.has(agentId)
}

export function applyAgentPrUrlUpdate(
  agents: Map<string, LiveAgent>,
  pending: Map<string, string>,
  payload: AgentPrUrlUpdatedPayload
): boolean {
  const agent = agents.get(payload.id)
  if (!agent) {
    pending.set(payload.id, payload.prUrl)
    return false
  }
  agent.prUrl = payload.prUrl
  pending.delete(payload.id)
  return true
}

export function consumePendingAgentPrUrl(agent: LiveAgent, pending: Map<string, string>): boolean {
  const prUrl = pending.get(agent.id)
  if (prUrl === undefined) return false
  agent.prUrl = prUrl
  pending.delete(agent.id)
  return true
}

// Tracks agents that should have PR URL extraction enabled.  We only extract
// PR URLs when the user explicitly triggered the "Create PR" flow so that
// URLs the user pastes in their own messages don't get picked up.
const prExtractEnabled = new Set<string>()

// Messages queued while the agent is stopping, dispatched once the abort completes.
interface PendingMessage {
  text: string
  agentConfig?: string
  attachments?: MessageAttachment[]
  taskSummaryOverride?: string
}
const pendingMessages = new Map<string, PendingMessage>()
const stalledRecoveryStates = new Map<string, 'recovering' | 'attempted'>()

// Locally requested compactions stay pending until the server acknowledges them.
const pendingCompactionKickoffs = new Map<string, ReturnType<typeof setTimeout>>()
const COMPACTING_KICKOFF_TIMEOUT_MS = 5 * 60_000

function clearPendingCompactionKickoff(agentId: string): void {
  const timer = pendingCompactionKickoffs.get(agentId)
  if (timer === undefined) return
  clearTimeout(timer)
  pendingCompactionKickoffs.delete(agentId)
}

function startCompacting(agentId: string): void {
  clearPendingCompactionKickoff(agentId)
  const timer = setTimeout(() => {
    pendingCompactionKickoffs.delete(agentId)
    setCompacting(agentId, false)
  }, COMPACTING_KICKOFF_TIMEOUT_MS)
  pendingCompactionKickoffs.set(agentId, timer)
  setCompacting(agentId, true)
}

/**
 * Set or clear the agent's compacting flag. Server events and compaction
 * errors clear the flag.
 */
function setCompacting(agentId: string, compacting: boolean): void {
  const agent = state.agents.get(agentId)
  if (!agent) return
  if (agent.compacting === compacting) return
  agent.compacting = compacting || undefined
  if (!compacting) clearPendingCompactionKickoff(agentId)
  emit({ agents: true })
}

function acknowledgeCompacting(agentId: string): void {
  clearPendingCompactionKickoff(agentId)
  setCompacting(agentId, true)
}

/**
 * Fill in contextLimit for any agent whose rawModelId is now in the provider
 * cache but whose limit wasn't known when its messages were hydrated (typical
 * on cold start, where session messages arrive before the provider fetch).
 * Subscribed in the hook's useEffect to avoid touching useModelOptions during
 * module initialization — the two modules have a circular import via
 * formatModelName.
 */
function backfillContextLimits(): void {
  let changed = false
  for (const agent of state.agents.values()) {
    if (agent.contextLimit !== undefined || !agent.rawModelId) continue
    const limit = lookupContextLimit(agent.rawModelId)
    if (limit !== undefined) {
      agent.contextLimit = limit
      changed = true
    }
  }
  if (changed) emit({ agents: true })
}

const providerDataByAgent = new Map<string, ProviderData>()

type EffectiveVariantAgent = Pick<
  LiveAgent,
  | 'id'
  | 'model'
  | 'configuredModelPath'
  | 'variant'
  | 'configuredVariant'
  | 'configuredEffectiveVariant'
  | 'rawModelId'
  | 'rawProviderId'
  | 'rawMessageVariant'
  | 'observedModelAt'
>

function findProviderModel(
  providers: ProviderData | undefined,
  providerId: string | undefined,
  modelId: string
): ProviderData['providers'][number]['models'][string] | undefined {
  if (!providers) return undefined

  for (const provider of providers.providers) {
    if (providerId && provider.id !== providerId) continue
    const directMatch = provider.models[modelId]
    if (directMatch) return directMatch
    const model = Object.values(provider.models).find((candidate) => candidate.id === modelId)
    if (model) return model
  }

  return undefined
}

function configuredVariantForTurn(
  agent: EffectiveVariantAgent,
  providerId: string | undefined,
  modelId: string
): string | undefined {
  if (!agent.configuredVariant || !agent.configuredModelPath) return undefined

  const slashIndex = agent.configuredModelPath.indexOf('/')
  const configuredProviderId = slashIndex > 0 ? agent.configuredModelPath.slice(0, slashIndex) : undefined
  const configuredModelId = slashIndex > 0 ? agent.configuredModelPath.slice(slashIndex + 1) : agent.configuredModelPath
  if (configuredModelId !== modelId) return undefined
  if (configuredProviderId && providerId && configuredProviderId !== providerId) return undefined
  return agent.configuredVariant
}

export function refreshEffectiveVariant(
  agent: EffectiveVariantAgent,
  providers = providerDataByAgent.get(agent.id)
): void {
  const configuredPath = agent.configuredModelPath
  if (configuredPath) {
    const slashIndex = configuredPath.indexOf('/')
    const providerId = slashIndex > 0 ? configuredPath.slice(0, slashIndex) : undefined
    const modelId = slashIndex > 0 ? configuredPath.slice(slashIndex + 1) : configuredPath
    agent.configuredEffectiveVariant = resolveEffectiveVariant(
      undefined,
      agent.configuredVariant,
      findProviderModel(providers, providerId, modelId)
    )
  } else {
    agent.configuredEffectiveVariant = undefined
  }

  const modelPath = agent.rawModelId ?? agent.configuredModelPath
  if (!modelPath) {
    agent.variant = 'none'
    return
  }

  const slashIndex = modelPath.indexOf('/')
  const providerId = agent.rawProviderId ?? (slashIndex > 0 ? modelPath.slice(0, slashIndex) : undefined)
  const modelId = slashIndex > 0 ? modelPath.slice(slashIndex + 1) : modelPath

  const model = findProviderModel(
    providers,
    providerId,
    modelId
  )
  agent.variant = resolveEffectiveVariant(
    agent.rawMessageVariant,
    configuredVariantForTurn(agent, providerId, modelId),
    model
  )
}

export function applyObservedResponse(
  agent: EffectiveVariantAgent,
  modelId: string,
  providerId: string | undefined,
  messageVariant: string | undefined,
  observedAt: number
): boolean {
  if (observedAt < (agent.observedModelAt ?? 0)) return false

  applyObservedModel(agent, modelId)
  agent.rawProviderId = providerId
  agent.rawMessageVariant = messageVariant
  agent.observedModelAt = observedAt
  refreshEffectiveVariant(agent)
  return true
}

export function resetObservedResponse(agent: EffectiveVariantAgent): void {
  agent.rawModelId = undefined
  agent.rawProviderId = undefined
  agent.rawMessageVariant = undefined
  agent.observedModelAt = undefined
  refreshEffectiveVariant(agent)
}

// Tracks how many step-start parts (invoked sub-agents) are currently active
// per session. When depth > 0, message.updated model changes come from an
// invoked agent and should not overwrite the parent agent's displayed model.
const sessionStepDepth = new Map<string, number>()

// Maps child sessions to the fleet agent that owns their transcript and interrupts
const childSessionToAgent = new Map<string, string>()
const childSessions = new Map<string, ChildSessionInfo>()
interface V2Activity<T> {
  active: Map<string, T>
  eventRevisions: Map<string, number>
  snapshotRevision: number
}
const v2SessionActivity = new Map<string, V2Activity<string>>()
const v2JobActivity = new Map<string, V2Activity<JobInfo>>()
let v2StatusRevision = 0
const childHydrationRetryAgents = new Set<string>()
const todoEventRevisions = new Map<string, number>()
const todoFetchGenerations = new Map<string, number>()
const historyReads = new Map<string, HistoryRead>()

const listeners = new Set<() => void>()

interface EmitFlags {
  agents?: boolean
  permissions?: boolean
  questions?: boolean
  messages?: boolean
  todos?: boolean
}

function emit(changed?: EmitFlags): void {
  if (!changed || changed.agents) agentsVersion++
  if (!changed || changed.permissions) permissionsVersion++
  if (!changed || changed.questions) questionsVersion++
  if (!changed || changed.messages) messagesVersion++
  if (!changed || changed.todos) todosVersion++
  state = { ...state }
  for (const listener of listeners) {
    listener()
  }
}

// Coalesced emit for high-frequency message updates. Mutations happen
// synchronously (so data is never lost), but React is only notified once
// per animation frame to avoid re-rendering the transcript dozens of
// times per second during agent streaming.
let pendingMessageEmit = false
let pendingAgentEmit = false

function emitMessagesThrottled(agentChanged: boolean): void {
  if (agentChanged) pendingAgentEmit = true

  if (!pendingMessageEmit) {
    pendingMessageEmit = true
    requestAnimationFrame(() => {
      pendingMessageEmit = false
      const flags: EmitFlags = { messages: true }
      if (pendingAgentEmit) {
        flags.agents = true
        pendingAgentEmit = false
      }
      emit(flags)
    })
  }
}

function persistAgentMeta(agentId: string, meta: { displayName?: string; taskSummary?: string; persistedStatus?: string; labelIds?: string[]; prUrl?: string }): void {
  window.api?.updateAgentMeta(agentId, meta)
}

/**
 * Derive a short kebab-case agent name from a prompt string.
 * Takes the first few meaningful words (up to 30 chars).
 */
export function deriveNameFromPrompt(prompt: string): string {
  const cleaned = prompt
    .replace(/[^a-zA-Z0-9\s-]/g, '')
    .trim()
    .split(/\s+/)
    .slice(0, 5)
    .join('-')
    .toLowerCase()
    .replace(/-+/g, '-')
    .slice(0, 30)
    .replace(/-$/, '')
  return cleaned || 'agent'
}

function deriveFreshAgentName(projectName: string): string {
  const cleaned = projectName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .join('-')
    .slice(0, 24)
    .replace(/-$/, '')

  return cleaned ? `${cleaned}-fresh` : 'fresh-agent'
}

// ── PR URL Extraction ──

/** Matches GitHub and GitLab PR/MR URLs in message text. */
const PR_URL_REGEX = /https?:\/\/(?:github\.com|gitlab\.com|gitlab\.[a-z0-9.-]+)\S*\/(?:pull|merge_requests)\/\d+\b/gi
const PR_LINK_DIRECTIVE_PREFIX = 'Set OCO PR Link for this session to '

function extractPrUrl(text: string): string | null {
  const matches = text.match(PR_URL_REGEX)
  return matches ? matches[matches.length - 1] : null
}

function extractPrLinkDirective(text: string): string | null {
  const lines = text.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim()
    if (!line.startsWith(PR_LINK_DIRECTIVE_PREFIX)) continue

    const candidate = line.slice(PR_LINK_DIRECTIVE_PREFIX.length)
    if (!candidate || /\s/.test(candidate)) continue

    try {
      const url = new URL(candidate)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && extractPrUrl(candidate) === candidate) {
        return candidate
      }
    } catch {
      continue
    }
  }
  return null
}

export function applyAssistantPrUrlPart(
  agent: Pick<LiveAgent, 'prUrl'>,
  partType: string,
  partText: string | undefined,
  allowAutomaticExtraction: boolean,
  persist: (prUrl: string) => void
): boolean {
  if (!partText) return false

  const explicitPrUrl = partType === 'text' ? extractPrLinkDirective(partText) : null
  const automaticPrUrl = allowAutomaticExtraction && (partType === 'text' || partType === 'tool')
    ? extractPrUrl(partText)
    : null
  const prUrl = explicitPrUrl ?? automaticPrUrl
  if (!prUrl || agent.prUrl === prUrl) return false

  agent.prUrl = prUrl
  persist(prUrl)
  return true
}

export function applyAssistantPrUrlMessage(
  agent: Pick<LiveAgent, 'prUrl'>,
  message: Pick<LiveMessage, 'parts'>,
  persist: (prUrl: string) => void
): boolean {
  for (let index = message.parts.length - 1; index >= 0; index--) {
    const part = message.parts[index]
    if (applyAssistantPrUrlPart(agent, part.type, part.text, false, persist)) return true
  }
  return false
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): AgentStoreState {
  return state
}

// ── Event Logging ──

function generateEventSummary(type: string, props: Record<string, unknown>): string {
  switch (type) {
    case 'session.status': {
      const statusInfo = props.status as Record<string, unknown> | undefined
      if (statusInfo?.type === 'retry') {
        return `Provider retry #${statusInfo.attempt}: ${statusInfo.message}`
      }
      return `Session status changed to ${statusInfo?.type ?? 'unknown'}`
    }
    case 'session.idle':
      return 'Session became idle'
    case 'session.error':
      return 'Session encountered an error'
    case 'session.completed':
      return 'Session completed'
    case 'session.updated':
      return 'Session metadata updated'
    case 'message.updated':
      return `Message updated (role: ${(props.info as Record<string, unknown>)?.role ?? 'unknown'})`
    case 'todo.updated':
      return `Todo list updated (${Array.isArray(props.todos) ? props.todos.length : 0} items)`
    case 'message.part.updated': {
      const part = props.part as Record<string, unknown> | undefined
      const partType = part?.type as string | undefined
      if (partType === 'tool') {
        return `Tool call: ${part?.tool ?? 'unknown'}`
      }
      return `Message part updated (${partType ?? 'unknown'})`
    }
    case 'permission.asked':
      return `Permission requested: ${props.permission ?? props.title ?? props.type ?? 'unknown'}`
    case 'permission.replied':
      return 'Permission resolved'
    case 'question.asked': {
      const questions = props.questions as Array<{ header?: string }> | undefined
      return `Question asked: ${questions?.[0]?.header ?? 'unknown'}`
    }
    case 'question.replied':
      return 'Question answered'
    case 'question.rejected':
      return 'Question dismissed'
    case 'file.edited':
      return `File edited: ${props.file ?? props.path ?? 'unknown'}`
    case 'file.created':
      return `File created: ${props.file ?? props.path ?? 'unknown'}`
    case 'file.deleted':
      return `File deleted: ${props.file ?? props.path ?? 'unknown'}`
    case 'session.compacted':
      return 'Session context compacted'
    case 'message.removed':
      return `Message removed: ${props.messageID ?? 'unknown'}`
    case 'message.part.removed':
      return `Message part removed: ${props.partID ?? 'unknown'}`
    case 'server.instance.disposed':
      return `Server instance disposed: ${props.directory ?? 'unknown'}`
    case 'global.disposed':
      return 'Server process shutting down'
    case 'session.deleted':
      return 'Session deleted'
    case 'workspace.failed':
      return `Workspace failed: ${props.message ?? 'unknown error'}`
    case 'worktree.failed':
      return `Worktree failed: ${props.message ?? 'unknown error'}`
    case 'mcp.browser.open.failed':
      return `MCP auth failed to open browser for ${props.mcpName ?? 'unknown'}`
    case 'server.heartbeat':
      return 'Server heartbeat'
    case 'tui.toast.show': {
      const text = [props.title, props.message]
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .join(': ')
      return `${typeof props.variant === 'string' ? props.variant : 'unknown'} toast: ${text || 'no message'}`
    }
    default:
      return `Event: ${type}`
  }
}

const MAX_EVENT_LOG_ENTRIES = 500

function logEvent(sessionId: string, type: string, props: Record<string, unknown>): void {
  const entries = state.eventLog.get(sessionId) ?? []
  eventCounter += 1
  entries.push({
    id: `evt-${eventCounter}-${Date.now()}`,
    type,
    summary: generateEventSummary(type, props),
    timestamp: Date.now(),
    data: props
  })
  // Cap the log to prevent unbounded memory growth in long sessions
  if (entries.length > MAX_EVENT_LOG_ENTRIES) {
    entries.splice(0, entries.length - MAX_EVENT_LOG_ENTRIES)
  }
  state.eventLog.set(sessionId, entries)
  eventLogVersion++
}

function resolveSessionIdForEvent(
  props: Record<string, unknown>,
  runtimeId: string
): string | undefined {
  // Try to extract sessionId directly from properties
  const sessionId = openCodeEventId(props.sessionID)
  if (sessionId) return sessionId

  // Try nested info object (message events)
  const info = openCodeEventFields(props.info)
  const infoId = openCodeEventId(info?.sessionID) ?? openCodeEventId(info?.id)
  if (infoId) return infoId

  // Try nested part object (message part events)
  const partId = openCodeEventId(openCodeEventFields(props.part)?.sessionID)
  if (partId) return partId

  // Fall back to finding agent by runtime
  const agent = findAgentByRuntime(runtimeId)
  return agent?.sessionId
}

/**
 * Normalize a file path reported by an opencode tool event into a canonical
 * worktree-relative form. Different tools emit the same logical file using
 * different shapes — some absolute (`/Users/.../worktree/src/foo.ts`), some
 * relative (`src/foo.ts`), occasionally with `./` prefixes — so storing the
 * raw value produces duplicate Files Changed rows for the same file.
 *
 * Strategy: if the path starts with the agent's worktree directory, strip
 * the prefix; otherwise leave it alone. Forward slashes always; trim a
 * leading `./` for cosmetic consistency.
 */
function normalizeAgentFilePath(filePath: string, worktreeDirectory: string | undefined): string {
  // Forward slashes only, even on Windows-shaped paths.
  let normalized = filePath.replace(/\\/g, '/')

  if (worktreeDirectory) {
    const root = worktreeDirectory.replace(/\\/g, '/').replace(/\/+$/, '')
    if (normalized === root) return ''
    if (normalized.startsWith(root + '/')) {
      normalized = normalized.slice(root.length + 1)
    }
  }

  // Strip a single leading `./`. Don't recursively unwind — `././foo` is
  // exotic enough that we'd rather see it in the UI as a hint of bug.
  if (normalized.startsWith('./')) normalized = normalized.slice(2)

  return normalized
}

function trackFileChange(sessionId: string, filePath: string, action: FileChangeRecord['action'], timestamp: number = Date.now()): void {
  const agent = findAgentBySession(sessionId)
  const normalized = normalizeAgentFilePath(filePath, agent?.directory)

  const changes = state.fileChanges.get(sessionId) ?? []
  changes.push({
    path: normalized,
    action,
    timestamp
  })
  state.fileChanges.set(sessionId, changes)
  fileChangesVersion++
}

// Tracks agents we've already seeded with git-status-derived file changes, so
// re-opening the Files Changed tab doesn't clobber real session events that
// may have arrived since hydration. Cleared when the agent is removed.
const fileChangesHydrated = new Set<string>()

/** Map a git porcelain status into the three-way action that FileChangeRecord
 *  uses. Git has richer states (renamed, copied, typechange, unmerged) but the
 *  UI only distinguishes created/modified/deleted. */
function gitStatusToFileChangeAction(status: string): FileChangeRecord['action'] {
  switch (status) {
    case 'added':
    case 'untracked':
      return 'created'
    case 'deleted':
      return 'deleted'
    default:
      return 'modified'
  }
}

function getMessageCreatedAt(info: Record<string, unknown> | HistoricalMessageInfo): number {
  const time = info.time as { created?: number } | undefined
  return typeof time?.created === 'number' ? time.created : Date.now()
}

function isTodoStatus(value: unknown): value is TodoStatus {
  return value === 'pending'
    || value === 'in_progress'
    || value === 'completed'
    || value === 'cancelled'
}

export function applyTodoUpdate(
  todosBySession: Map<string, AgentTodo[]>,
  properties: { sessionID?: unknown; todos?: unknown }
): boolean {
  if (typeof properties.sessionID !== 'string' || !Array.isArray(properties.todos)) return false

  const todos = properties.todos.flatMap((todo): AgentTodo[] => {
    if (!todo || typeof todo !== 'object') return []
    const item = todo as Record<string, unknown>
    if (typeof item.content !== 'string' || !item.content.trim()) return []

    return [{
      content: item.content,
      status: isTodoStatus(item.status) ? item.status : 'pending',
      priority: typeof item.priority === 'string' ? item.priority : undefined
    }]
  })
  const current = todosBySession.get(properties.sessionID)
  const unchanged = current?.length === todos.length && current.every((todo, index) => {
    const next = todos[index]
    return todo.content === next.content && todo.status === next.status && todo.priority === next.priority
  })
  if (unchanged) return false

  todosBySession.set(properties.sessionID, todos)
  return true
}

export function isCurrentTodoFetch(
  started: { eventRevision: number; fetchGeneration: number },
  current: { eventRevision: number; fetchGeneration: number }
): boolean {
  return started.eventRevision === current.eventRevision
    && started.fetchGeneration === current.fetchGeneration
}

function getToolState(partState: Record<string, unknown> | undefined): string | undefined {
  const status = partState?.status
  return typeof status === 'string' ? status : undefined
}

function stringifyToolInput(input: unknown): string | undefined {
  if (input === undefined) return undefined
  try {
    return JSON.stringify(input, null, 2)
  } catch {
    return String(input)
  }
}

function getToolOutput(part: Record<string, unknown>, partState: Record<string, unknown> | undefined): string | undefined {
  const text = part.text
  if (typeof text === 'string' && text.trim()) return text

  const output = partState?.output
  if (typeof output === 'string' && output.trim()) return output

  const error = partState?.error
  if (typeof error === 'string' && error.trim()) return error

  const title = partState?.title
  if (typeof title === 'string' && title.trim()) return title

  const raw = partState?.raw
  if (typeof raw === 'string' && raw.trim()) return raw

  const metadataOutput = getToolMetadataOutput(partState)
  if (metadataOutput !== undefined) return metadataOutput

  return undefined
}

function inferFileAction(before: string | undefined, after: string | undefined): FileChangeRecord['action'] {
  if (!before && after) return 'created'
  if (before && !after) return 'deleted'
  return 'modified'
}

// ── Optimistic User Messages ──

const savedPromptPlaceholders = new WeakSet<LiveMessage>()

function injectOptimisticUserMessage(
  sessionId: string,
  text: string,
  modelId?: string,
  attachments?: MessageAttachment[]
): LiveMessage | null {
  const message = createOptimisticUserMessage(sessionId, text, attachments, modelId)
  if (!message) return null

  const messages = state.messages.get(sessionId) ?? []
  messages.push(message)
  state.messages.set(sessionId, messages)
  return message
}

function removeOptimisticUserMessages(
  sessionId: string,
  canRemove: (message: LiveMessage) => boolean = () => true
): void {
  const messages = state.messages.get(sessionId)
  if (!messages) return
  state.messages.set(sessionId, messages.filter((msg) => !msg.id.startsWith(OPTIMISTIC_PREFIX) || !canRemove(msg)))
}

/**
 * Adopt an optimistic user message in place of the server-authoritative one.
 * Keeps the placeholder's text part visible while we wait for the server's
 * own message.part.updated events to arrive — those can lag until the
 * assistant starts responding. Returns true if an optimistic message was
 * adopted, false otherwise.
 */
function adoptOptimisticUserMessage(
  sessionId: string,
  serverMessageId: string,
  createdAt: number,
  modelId?: string
): boolean {
  const messages = state.messages.get(sessionId)
  if (!messages) return false
  // Find the most recent optimistic placeholder for this session. Multiple
  // optimistics shouldn't normally coexist — each launch injects one — but
  // pick the latest by createdAt to be safe.
  let target: LiveMessage | undefined
  for (const msg of messages) {
    if (!msg.id.startsWith(OPTIMISTIC_PREFIX)) continue
    if (!target || msg.createdAt > target.createdAt) target = msg
  }
  if (!target) return false
  target.id = serverMessageId
  target.createdAt = createdAt
  target.updatedAt = Date.now()
  target.modelId = modelId ?? target.modelId
  messages.sort((left, right) => left.createdAt - right.createdAt)
  return true
}

function upsertMessage(message: LiveMessage): LiveMessage {
  const messages = state.messages.get(message.sessionId) ?? []
  const existingMessage = messages.find((candidate) => candidate.id === message.id)

  if (existingMessage) {
    existingMessage.role = message.role
    existingMessage.createdAt = message.createdAt
    existingMessage.providerID = message.providerID
    existingMessage.variant = message.variant
    existingMessage.updatedAt = Math.max(
      existingMessage.updatedAt ?? existingMessage.createdAt,
      message.updatedAt ?? message.createdAt
    )
    if (message.completedAt !== undefined) {
      existingMessage.completedAt = Math.max(existingMessage.completedAt ?? 0, message.completedAt)
    }
    existingMessage.errored = existingMessage.errored || message.errored || undefined
    existingMessage.invoked = existingMessage.invoked || message.invoked || undefined
    existingMessage.modelId = message.modelId ?? existingMessage.modelId
    messages.sort((left, right) => left.createdAt - right.createdAt)
    return existingMessage
  }

  messages.push(message)
  messages.sort((left, right) => left.createdAt - right.createdAt)
  state.messages.set(message.sessionId, messages)
  return message
}

export function getMessageModelId(info: MessageModelInfo): string | undefined {
  return info.role === 'assistant' ? info.modelID : info.model?.modelID
}

export function getPendingTurnModel(
  configuredModelPath?: string,
  commandModel?: string,
  modelOverridePath?: string
): string | undefined {
  return modelOverridePath ?? commandModel ?? configuredModelPath
}

function upsertMessagePart(message: LiveMessage, nextPart: LiveMessagePart): void {
  const existingPart = message.parts.find((candidate) => candidate.id === nextPart.id)
  if (existingPart) {
    mergeLiveMessagePart(existingPart, nextPart)
    return
  }

  if (message.role === 'user' && nextPart.type === 'text' && nextPart.text) {
    const optimisticIndex = message.parts.findIndex((part) => part.type === 'text' && part.id.startsWith(OPTIMISTIC_PREFIX))
    if (optimisticIndex >= 0) {
      message.parts[optimisticIndex] = nextPart
      return
    }
  }
  if (!replaceNextOptimisticUserFilePart(message, nextPart)) message.parts.push(nextPart)
}

function mapHistoricalPart(part: HistoricalMessagePart): LiveMessagePart {
  const nextPart: LiveMessagePart = {
    id: part.id,
    type: part.type,
    text: part.text ?? part.reasoning ?? part.reason ?? part.snapshot
  }

  if (part.type === 'text' && (part as { synthetic?: boolean }).synthetic) {
    nextPart.synthetic = true
  }

  if (part.type === 'tool') {
    nextPart.toolName = part.tool
    nextPart.toolState = part.state?.status
    nextPart.toolInput = stringifyToolInput(part.state?.input)
    nextPart.jobId = getToolJobId(part.state, part.tool)
    nextPart.text = part.text
      ?? part.state?.output
      ?? part.state?.error
      ?? part.state?.title
      ?? part.state?.raw
      ?? getToolMetadataOutput(part.state as Record<string, unknown> | undefined)
    nextPart.childSessionId = getChildSessionId(part.state, part.tool)
  }

  if (part.type === 'file') {
    const filePart = part as unknown as Record<string, unknown>
    nextPart.fileMime = filePart.mime as string | undefined
    nextPart.fileUrl = filePart.url as string | undefined
    nextPart.fileName = filePart.filename as string | undefined
  }

  return nextPart
}

/** Identify assistant messages that belong to invoked sub-agents so their
 *  modelIDs can be excluded when determining the parent agent's displayed model.
 *
 *  A top-level assistant message contains step-start/step-finish parts, and its
 *  parentID points to a top-level user message. Any assistant whose parentID
 *  references a user message NOT in the top-level set is a sub-agent response. */
export function identifySubAgentMessages(entries: HistoricalSessionMessage[]): Set<string> {
  const topLevelParentUserIds = new Set<string>()
  const allUserMessageIds = new Set<string>()
  const assistantParentIds = new Map<string, string>() // assistantId → parentID

  for (const entry of entries) {
    if (!entry?.info?.id) continue
    if (entry.info.role === 'user') {
      allUserMessageIds.add(entry.info.id)
    } else if (entry.info.role === 'assistant' && entry.info.parentID) {
      assistantParentIds.set(entry.info.id, entry.info.parentID)
      const hasStepPart = Array.isArray(entry.parts) &&
        entry.parts.some(p => p.type === 'step-start' || p.type === 'step-finish')
      if (hasStepPart) {
        topLevelParentUserIds.add(entry.info.parentID)
      }
    }
  }

  const subAgentIds = new Set<string>()
  if (topLevelParentUserIds.size > 0) {
    for (const [assistantId, parentId] of assistantParentIds) {
      if (allUserMessageIds.has(parentId) && !topLevelParentUserIds.has(parentId)) {
        subAgentIds.add(assistantId)
      }
    }
  }
  return subAgentIds
}

/**
 * Compute the number of tokens currently in the context window for a turn.
 * Prefers tokens.total when the provider reports it; otherwise approximates
 * with input + cache.read (what gets re-sent on the next request). Returns
 * undefined when we don't have enough data to estimate.
 */
function computeContextTokens(tokens: {
  total?: number
  input?: number
  cache?: { read?: number }
} | undefined): number | undefined {
  if (!tokens) return undefined
  if (typeof tokens.total === 'number') return tokens.total
  const input = tokens.input ?? 0
  const cacheRead = tokens.cache?.read ?? 0
  const sum = input + cacheRead
  return sum > 0 ? sum : undefined
}

function hydrateHistoricalMessages(entries: unknown, { limit, transcriptOnly }: HistoryReadOptions = {}): void {
  if (!Array.isArray(entries)) return

  const history = entries as HistoricalSessionMessage[]
  const subAgentAssistantIds = identifySubAgentMessages(history)
  const typed = limit ? history.slice(-limit) : history
  const latestUserAt = new Map<string, number>()

  // Track the last assistant entry per session so we can lift a persisted
  // error (e.g. ContextOverflowError) onto the agent after hydration. This
  // makes the error banner survive across app restarts — without it, the
  // user has to send another message to re-trigger the overflow just to see
  // the warning.
  const lastAssistantBySession = new Map<string, HistoricalMessageInfo>()

  for (const entry of typed) {
    if (!entry?.info?.id || !entry.info.sessionID || !Array.isArray(entry.parts)) continue

    if (entry.info.role === 'user') {
      const sessionId = entry.info.sessionID
      latestUserAt.set(sessionId, Math.max(latestUserAt.get(sessionId) ?? -Infinity, entry.info.time?.created ?? -Infinity))
    }

    const createdAt = getMessageCreatedAt(entry.info)
    const modelId = getMessageModelId(entry.info)
    const message = upsertMessage({
      id: entry.info.id,
      role: entry.info.role,
      sessionId: entry.info.sessionID,
      createdAt,
      updatedAt: entry.info.time?.completed ?? createdAt,
      completedAt: entry.info.time?.completed,
      errored: !!entry.info.error?.name,
      invoked: subAgentAssistantIds.has(entry.info.id),
      modelId,
      ...getAssistantResponseMetadata(entry.info),
      parts: []
    })

    for (const part of entry.parts) {
      if (!part?.id || !part.type) continue
      upsertMessagePart(message, mapHistoricalPart(part))
    }

    const agent = findAgentBySession(entry.info.sessionID)
    const owner = agent ?? findAgentByChildSession(entry.info.sessionID)

    if (owner) {
      for (const part of message.parts) {
        if (part.childSessionId) registerChildSession(part.childSessionId, owner.id, entry.info.sessionID)
      }
    }

    associateKnownChildren(entry.info.sessionID)

    if (!agent || transcriptOnly) continue

    agent.lastActivityAt = Math.max(agent.lastActivityAt, createdAt)

    if (entry.info.role === 'assistant') {
      if (typeof entry.info.cost === 'number') {
        agent.cost = entry.info.cost
      }

      if (entry.info.tokens) {
        agent.tokens = {
          input: entry.info.tokens.input,
          output: entry.info.tokens.output
        }
        const ctx = computeContextTokens(entry.info.tokens)
        if (ctx !== undefined) agent.contextTokens = ctx
      }

      // Skip model updates from sub-agent messages (see identifySubAgentMessages)
      if (entry.info.modelID && !subAgentAssistantIds.has(entry.info.id)) {
        if (!message.invoked && entry.info.providerID && typeof entry.info.time?.created === 'number') {
          recordRecentModel(`${entry.info.providerID}/${entry.info.modelID}`, entry.info.time.created)
        }
        const modelUpdated = applyObservedResponse(
          agent,
          entry.info.modelID,
          entry.info.providerID,
          entry.info.variant,
          createdAt
        )
        if (modelUpdated) {
          const limit = lookupContextLimit(entry.info.modelID)
          if (limit !== undefined) {
            agent.contextLimit = limit
          } else {
            console.debug('[hydrate] no context limit found in cache', {
              agentId: agent.id,
              modelId: entry.info.modelID,
              hasTokens: !!entry.info.tokens,
              contextTokens: agent.contextTokens
            })
          }
        }
      }

      // PR URLs are only extracted during the live "Create PR" flow and
      // persisted to preferences, so historical messages are not scanned.
      // This avoids picking up URLs the user pasted in their own prompts.

      // Track latest assistant message per session for post-hydration error
      // surfacing (see loop below).
      const prev = lastAssistantBySession.get(entry.info.sessionID)
      if (!prev || getMessageCreatedAt(entry.info) > getMessageCreatedAt(prev)) {
        lastAssistantBySession.set(entry.info.sessionID, entry.info)
      }
    }
  }

  for (const [sessionId, createdAt] of latestUserAt) {
    removeOptimisticUserMessages(sessionId, (msg) => savedPromptPlaceholders.has(msg) || msg.createdAt <= createdAt)
  }

  // Surface persisted errors on the most recent assistant message as the
  // agent's lastError. Only when the user hasn't already seen/dismissed it
  // (agent.lastError empty) and when there's no later successful user
  // message that would supersede it.
  for (const [sessionId, info] of lastAssistantBySession) {
    if (!info.error?.name) continue
    const agent = findAgentBySession(sessionId)
    if (!agent || agent.lastError) continue
    console.log('[hydrateHistoricalMessages] surfacing persisted error on agent', {
      agentId: agent.id,
      errorName: info.error.name,
      errorMessage: info.error.message
    })
    agent.lastError = {
      name: info.error.name,
      message: info.error.message,
      data: info.error.data,
      sessionId,
      occurredAt: info.time?.completed ?? info.time?.created ?? Date.now()
    }
  }
}

function hydrateChildSessions(entries: unknown, parentAgentId: string): void {
  if (!Array.isArray(entries)) return

  for (const entry of entries as HydratedChildSession[]) {
    if (!entry?.info?.id || !entry.info.parentID) continue
    const rawInfo = entry.info as ChildSessionInfo & { time?: { updated?: number } }
    const existing = childSessions.get(rawInfo.id)
    const hydratedUpdatedAt = rawInfo.updatedAt ?? rawInfo.time?.updated
    childSessions.set(rawInfo.id, {
      id: rawInfo.id,
      parentID: rawInfo.parentID,
      title: rawInfo.title ?? existing?.title,
      updatedAt: Math.max(existing?.updatedAt ?? 0, hydratedUpdatedAt ?? 0) || undefined
    })
  }

  for (const info of childSessions.values()) {
    if (info.updatedAt !== undefined) setChildSessionActivity(info.id, info.updatedAt)
  }

  for (const entry of entries as HydratedChildSession[]) {
    if (!entry?.info?.id || !entry.info.parentID) continue
    const owner = findAgentBySession(entry.info.parentID)
      ?? findAgentByChildSession(entry.info.parentID)
      ?? state.agents.get(parentAgentId)
    if (owner) registerChildSession(entry.info.id, owner.id, entry.info.parentID)
  }

  for (const entry of entries as HydratedChildSession[]) {
    if (!entry?.info?.id) continue
    hydrateHistoricalMessages(entry.messages)
    associateKnownChildren(entry.info.parentID)
  }
}

function applyChildSessionHydration(result: unknown, parentAgentId: string): void {
  const hydration = result as ChildSessionHydrationResult | undefined
  if (!hydration || !Array.isArray(hydration.sessions)) return
  hydrateChildSessions(hydration.sessions, parentAgentId)
  if (hydration.complete) childHydrationRetryAgents.delete(parentAgentId)
  else childHydrationRetryAgents.add(parentAgentId)
}

async function refetchChildSessions(agentId: string): Promise<void> {
  const agent = state.agents.get(agentId)
  if (!agent || !window.api) return
  const { sessionId, runtimeId } = agent
  const result = await window.api.getChildSessions(agentId)
  const current = state.agents.get(agentId)
  if (current?.sessionId !== sessionId || current.runtimeId !== runtimeId || !result.ok || !result.data) return
  applyChildSessionHydration(result.data, agentId)
}

async function refetchTodos(agentId: string): Promise<boolean> {
  if (!window.api) return false
  const agent = state.agents.get(agentId)
  if (!agent) return false
  const sessionId = agent.sessionId
  const eventRevision = todoEventRevisions.get(sessionId) ?? 0
  const fetchGeneration = (todoFetchGenerations.get(sessionId) ?? 0) + 1
  todoFetchGenerations.set(sessionId, fetchGeneration)
  const result = await window.api.getTodos(agentId)
  const currentAgent = state.agents.get(agentId)
  if (!result.ok || !Array.isArray(result.data) || currentAgent?.sessionId !== sessionId) return false
  if (!isCurrentTodoFetch(
    { eventRevision, fetchGeneration },
    {
      eventRevision: todoEventRevisions.get(sessionId) ?? 0,
      fetchGeneration: todoFetchGenerations.get(sessionId) ?? 0
    }
  )) return false

  return applyTodoUpdate(state.todos, { sessionID: sessionId, todos: result.data })
}

// ── Viewed Agent Suppression ──

let viewedAgentId: string | null = null

export function setViewedAgentId(agentId: string | null): void {
  viewedAgentId = agentId
}

// ── Event Processing ──

const NOTIFIABLE_STATUSES = new Set(['needs_approval', 'needs_input', 'errored', 'completed', 'disconnected', 'idle'])

const MAX_PREVIEW_LENGTH = 200

function getLastAssistantPreview(sessionId: string): string | undefined {
  const messages = state.messages.get(sessionId)
  if (!messages) return undefined

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== 'assistant') continue

    const fullText = msg.parts
      .filter((p) => p.type === 'text' && p.text)
      .map((p) => p.text!)
      .join(' ')
      .trim()

    if (fullText.length === 0) continue
    return fullText.length > MAX_PREVIEW_LENGTH
      ? fullText.slice(0, MAX_PREVIEW_LENGTH) + '…'
      : fullText
  }
  return undefined
}

function notifyIfNeeded(agent: LiveAgent, newStatus: string): void {
  if (agent.status === newStatus) return
  if (!NOTIFIABLE_STATUSES.has(newStatus)) return

  // Don't notify for the agent whose transcript is currently open
  if (agent.id === viewedAgentId) return

  // Treat running→idle as "completed" for notification purposes
  const notifyStatus = (newStatus === 'idle' && agent.status === 'running') ? 'completed' : newStatus
  if (notifyStatus === 'idle') return // only notify idle when coming from running

  const preview = getLastAssistantPreview(agent.sessionId)
  window.api?.notifyAgentStatus(agent.id, notifyStatus, agent.name, agent.projectName, preview)
}

function processEvent(payload: OpenCodeEventPayload): void {
  const { runtimeId, event } = payload
  const { type, properties } = event
  const props = openCodeEventFields(properties)
  if (!props) return

  // Log every event to the event log
  const resolvedSessionId = resolveSessionIdForEvent(props, runtimeId)
  const parentSessionId = type.startsWith('session.') ? openCodeEventId(openCodeEventFields(props.info)?.parentID) : undefined
  const ownerSessionId = parentSessionId ?? resolvedSessionId
  const owner = ownerSessionId ? findAgentBySession(ownerSessionId) ?? findAgentByChildSession(ownerSessionId) : undefined
  if (owner?.runtimeId && owner.runtimeId !== runtimeId) return
  const statusSessionId = openCodeEventId(props.sessionID)
  if (statusSessionId && (type === 'session.status' || type === 'session.idle')) {
    const status = openCodeEventFields(props.status)?.type
    if ((owner ?? findAgentByRuntime(runtimeId))?.runtimeMajor === 2) {
      const running = type === 'session.status' && status !== 'idle'
      updateV2SessionActivity(runtimeId, statusSessionId, running)
    }
  }
  if (resolvedSessionId && type !== 'server.heartbeat') {
    logEvent(resolvedSessionId, type, props)
  }

  switch (type) {
    case 'experimental.job.updated': {
      const job = props.info
      if (!isJobInfo(job)) break
      if (job.kind === 'subagent' && owner) {
        registerChildSession(job.childSessionID, owner.id, job.sessionID)
      }
      if (updateV2Activity(v2JobActivity, runtimeId, job.id, job.status === 'running' ? job : undefined)) {
        if (owner) owner.lastActivityAt = Date.now()
        emit({ agents: true, messages: true })
      }
      break
    }
    case 'model.updated':
      invalidateProviderCache()
      break
    case 'todo.updated': {
      const sessionId = props.sessionID
      if (typeof sessionId !== 'string' || !Array.isArray(props.todos)) break
      todoEventRevisions.set(sessionId, (todoEventRevisions.get(sessionId) ?? 0) + 1)
      if (applyTodoUpdate(state.todos, props)) emit({ todos: true })
      break
    }

    case 'session.created': {
      const info = props.info as Record<string, unknown> | undefined
      const childSessionId = (info?.id ?? props.sessionID) as string | undefined
      const parentSessionId = info?.parentID as string | undefined
      if (!childSessionId || !parentSessionId) break

      childSessions.set(childSessionId, {
        id: childSessionId,
        parentID: parentSessionId,
        title: info?.title as string | undefined
      })
      const owner = findAgentBySession(parentSessionId) ?? findAgentByChildSession(parentSessionId)
      if (owner) registerChildSession(childSessionId, owner.id, parentSessionId)
      associateKnownChildren(parentSessionId)
      emit({ messages: true })
      break
    }

    case 'session.status': {
      const sessionId = props.sessionID as string
      const statusInfo = props.status as AgentStatusesPayload[string]['status']
      const agent = findAgentBySession(sessionId)
      if (agent) {
        if (applySessionRetry(agent, statusInfo)) emit({ agents: true })
        const newStatus = resolveServerStatus(agent, mapSessionStatus(statusInfo.type))
        if (newStatus === 'idle' || newStatus === 'completed' || newStatus === 'errored') {
          clearStalledRecoveryAttempt(agent.id)
        }
        // While stopping, only allow transitions to terminal states (idle/completed/errored).
        // Ignore 'running' or 'needs_input' events that may arrive after abort was sent.
        if (agent.status === 'stopping' && newStatus !== 'idle' && newStatus !== 'completed' && newStatus !== 'errored') {
          break
        }
        // After the user responds, ignore stale 'waiting' status events that were
        // in-flight before the server processed the reply. Without this guard the
        // agent flips back to needs_input/needs_approval and the banner stays blocked.
        if ((newStatus === 'needs_input' || newStatus === 'needs_approval') && isWithinOptimisticGuard(agent)) {
          break
        }
        // Don't let a 'busy' status clobber needs_input/needs_approval when there are
        // still pending questions or permissions. The server can send session.status 'busy'
        // after question.asked due to event ordering; without this guard the agent appears
        // to go back to 'running' and the user never sees the question card.
        if (
          (agent.status === 'needs_input' || agent.status === 'needs_approval') &&
          newStatus === 'running' &&
          agentHasPendingInterrupts(agent.id)
        ) {
          break
        }
        if (agent.status !== newStatus) {
          const wasStopping = agent.status === 'stopping'
          notifyIfNeeded(agent, newStatus)
          agent.status = newStatus
          agent.lastActivityAt = Date.now()
          if (newStatus === 'needs_input' || newStatus === 'needs_approval') {
            agent.blockedSince = agent.blockedSince ?? Date.now()
            agent.inputReason = newStatus === 'needs_input' ? 'question' : undefined
          } else {
            agent.blockedSince = undefined
            agent.respondedAt = undefined
            agent.inputReason = undefined
          }
          if (newStatus === 'completed') {
            persistAgentMeta(agent.id, { persistedStatus: 'completed' })
          }
          emit({ agents: true })

          if (wasStopping && newStatus === 'idle') {
            dispatchPendingMessage(agent.id)
          }
        }
      }
      break
    }

    case 'session.idle': {
      const sessionId = props.sessionID as string
      const agent = findAgentBySession(sessionId)
      if (agent) {
        agent.retry = undefined
        clearStalledRecoveryAttempt(agent.id)
        const newStatus = resolveServerStatus(agent, 'idle')
        notifyIfNeeded(agent, newStatus)
        agent.status = newStatus
        agent.lastActivityAt = Date.now()
        agent.respondedAt = undefined
        if (newStatus !== 'needs_input') {
          agent.blockedSince = undefined
          agent.inputReason = undefined
        }
        prExtractEnabled.delete(agent.id)
        sessionStepDepth.delete(sessionId)

        // Deliberately DO NOT clear lastError or lastDispatchedMessage here.
        // The opencode server emits session.error immediately followed by
        // session.idle, and if we wiped the recovery state on idle the error
        // banner would flash and disappear before the user could act on it.
        // These are cleared on successful assistant output or explicit user
        // action (dismiss, new send, compact-and-retry).

        persistAgentMeta(agent.id, { persistedStatus: newStatus === 'needs_input' ? 'errored' : newStatus })
        emit({ agents: true })
        dispatchPendingMessage(agent.id)
      }
      break
    }

    case 'session.error': {
      const sessionId = props.sessionID as string
      const errorProp = props.error as { name?: string; message?: string; data?: unknown } | undefined
      console.error('[session.error]', { sessionId, error: errorProp, fullProps: props })
      const agent = findAgentBySession(sessionId)
      if (agent) {
        agent.retry = undefined
        clearStalledRecoveryAttempt(agent.id)
        notifyIfNeeded(agent, 'errored')
        agent.status = 'errored'
        agent.lastActivityAt = Date.now()
        agent.respondedAt = undefined
        prExtractEnabled.delete(agent.id)
        sessionStepDepth.delete(sessionId)

        // Surface the error so the UI can render a banner.
        if (errorProp?.name) {
          agent.lastError = {
            name: errorProp.name,
            message: errorProp.message,
            data: errorProp.data,
            sessionId,
            occurredAt: Date.now()
          }
        }

        persistAgentMeta(agent.id, { persistedStatus: 'errored' })
        emit({ agents: true })
      }
      break
    }

    case 'session.completed': {
      const sessionId = props.sessionID as string
      const agent = findAgentBySession(sessionId)
      if (agent) {
        agent.retry = undefined
        clearStalledRecoveryAttempt(agent.id)
        notifyIfNeeded(agent, 'completed')
        agent.status = 'completed'
        agent.lastActivityAt = Date.now()
        agent.blockedSince = undefined
        agent.respondedAt = undefined
        prExtractEnabled.delete(agent.id)
        sessionStepDepth.delete(sessionId)

        persistAgentMeta(agent.id, { persistedStatus: 'completed' })
        emit({ agents: true })
        dispatchPendingMessage(agent.id)
      }
      break
    }

  case 'tui.toast.show': {
    // Opencode's TUI toasts are the canonical channel for provider and
    // compactor errors. Surface error-variant toasts on the best-guess
    // agent for the runtime (toasts don't carry a sessionID).
    const toast = props as { title?: string; message?: string; variant?: string }
    console.log('[tui.toast.show]', { runtimeId, variant: toast.variant, title: toast.title, message: toast.message })

      if (toast.variant !== 'error' && toast.variant !== 'warning') break

      // Deduplicate identical error toasts for a short window to avoid UI flicker
      // while the server is retrying (e.g. repeated 502/overloaded errors).
      const ERROR_TOAST_DEDUP_MS = 30_000
      const toastSig = `${toast.variant}|${toast.title ?? ''}|${toast.message ?? ''}`
      const key = `runtime:${runtimeId}`
      const nowTs = Date.now()
      if (!toastDedup.has(key)) {
        toastDedup.set(key, { sig: '', expiresAt: 0 })
      }
      const prev = toastDedup.get(key)!
      if (toast.variant === 'error' && prev.sig === toastSig && prev.expiresAt > nowTs) {
        // Within dedup window — ignore to avoid bouncing the banner repeatedly
        break
      }

    const target = pickToastTargetAgent(runtimeId)
    if (!target) {
      console.warn('[tui.toast.show] no agent for runtime', { runtimeId })
      break
    }

      if (toast.variant === 'error' && !target.compacting && target.status !== 'running') {
        // Runtime toasts have no session ID; idle agents can't own their errors
        console.warn('[tui.toast.show error] no active agent for runtime', { runtimeId, targetAgent: target.id, toast })
        emit()
      } else if (toast.variant === 'error') {
        toastDedup.set(key, { sig: toastSig, expiresAt: nowTs + ERROR_TOAST_DEDUP_MS })
        console.error('[tui.toast.show error]', {
          runtimeId,
          targetAgent: target.id,
          wasCompacting: !!target.compacting,
          toast
        })
        target.lastError = {
          name: toast.title || 'Server error',
          message: toast.message,
          sessionId: target.sessionId,
          occurredAt: Date.now()
        }
        // Treat provider errors as a blocked state so users see them in the
        // InterruptBanner. This mirrors the TUI behavior which surfaces
        // transient gateway/overload failures prominently.
        if (target.status !== 'needs_input' && target.status !== 'needs_approval') {
          notifyIfNeeded(target, 'needs_input')
          target.status = 'needs_input'
          target.blockedSince = target.blockedSince ?? Date.now()
        }
        target.inputReason = 'error'
        target.lastActivityAt = Date.now()
        // Compactor errors (e.g. "prompt is too long") arrive here. Stop the
        // spinner so the banner flips from "Compacting…" to the error state.
        if (target.compacting) setCompacting(target.id, false)
        emit({ agents: true })
      } else {
        // Warnings: log only — we don't want to hijack the banner for a warning.
        console.warn('[tui.toast.show warning]', { runtimeId, targetAgent: target.id, toast })
      }
      break
    }

    case 'session.updated': {
      const info = props.info as Record<string, unknown> | undefined
      const sessionId = info?.id as string | undefined
      if (!sessionId) break
      const time = info?.time as { updated?: number; compacting?: number } | undefined
      const parentSessionId = info?.parentID as string | undefined
      if (parentSessionId) {
        const existing = childSessions.get(sessionId)
        childSessions.set(sessionId, {
          id: sessionId,
          parentID: parentSessionId,
          title: (info?.title as string | undefined) ?? existing?.title,
          updatedAt: Math.max(existing?.updatedAt ?? 0, time?.updated ?? 0) || undefined
        })
        if (time?.updated !== undefined) setChildSessionActivity(sessionId, time.updated)
        const owner = findAgentBySession(parentSessionId) ?? findAgentByChildSession(parentSessionId)
        if (owner) registerChildSession(sessionId, owner.id, parentSessionId)
        associateKnownChildren(parentSessionId)
      }
      const agent = findAgentBySession(sessionId)
      if (agent) {
        agent.lastActivityAt = typeof time?.updated === 'number' ? time.updated : Date.now()

        // The server owns the compacting flag after it sets this timestamp.
        const serverIsCompacting = typeof time?.compacting === 'number'
        if (serverIsCompacting) {
          if (!agent.compacting) {
            console.log('[session.updated] server started compacting', { agentId: agent.id, at: time?.compacting })
          }
          acknowledgeCompacting(agent.id)
        } else if (agent.compacting && !pendingCompactionKickoffs.has(agent.id)) {
          // The server cleared its compacting timestamp without sending the
          // dedicated completion event, so match the server state.
          console.log('[session.updated] server cleared compacting without session.compacted event', { agentId: agent.id })
          setCompacting(agent.id, false)
        }

        const title = info?.title as string | undefined
        // Only use the server-generated session title for the initial summary
        // (when taskSummary is still a placeholder). Once the user has sent a
        // message, their latest prompt is more relevant than the session title
        // which tends to reflect only the first message.
        const isPlaceholder = agent.taskSummary.endsWith('waiting for prompt...')
        if (title && !title.match(/^agent-\d+(-\d+)?$/) && isPlaceholder && !taskSummaryLocked.has(agent.id)) {
          agent.taskSummary = title.slice(0, 120)
          persistAgentMeta(agent.id, { taskSummary: agent.taskSummary })
        }
        emit({ agents: true })
      } else if (parentSessionId) {
        emit({ messages: true })
      }
      break
    }

    case 'message.updated': {
      const info = props.info as Record<string, unknown>
      const sessionId = info.sessionID as string
      const messageId = info.id as string
      const role = info.role as 'user' | 'assistant'
      const createdAt = getMessageCreatedAt(info)
      const time = info.time as { completed?: number } | undefined
      const completedAt = typeof time?.completed === 'number' ? time.completed : undefined
      const msgError = info.error as { name?: string; message?: string; data?: unknown } | undefined
      const modelId = getMessageModelId({
        role,
        modelID: info.modelID as string | undefined,
        model: info.model as { modelID?: string } | undefined
      })
      const depth = sessionStepDepth.get(sessionId) ?? 0
      const invoked = role === 'assistant' && (depth > 0 ||
        state.messages.get(sessionId)?.some((message) => message.id === messageId && message.invoked) === true)

      let agentChanged = false
      const agent = findAgentBySession(sessionId)
      if (agent) {
        // lastActivityAt is intentionally not tracked via agentChanged — it feeds
        // the "Xs ago" display which already refreshes on a 30s timer. Tracking it
        // here would bump agentsVersion on every message event, defeating the
        // optimization for typing responsiveness.
        agent.lastActivityAt = Date.now()

        // Update cost/tokens from assistant messages
        if (role === 'assistant') {
          const cost = info.cost as number | undefined
          const tokens = info.tokens as {
            total?: number
            input: number
            output: number
            cache?: { read?: number; write?: number }
          } | undefined
          if (cost !== undefined) { agent.cost = cost; agentChanged = true }
          if (tokens) {
            agent.tokens = { input: tokens.input, output: tokens.output }
            const ctx = computeContextTokens(tokens)
            if (ctx !== undefined) agent.contextTokens = ctx
            agentChanged = true
          }

          // Only update model from top-level (non-invoked) assistant messages
          if (modelId && depth === 0) {
            const providerId = info.providerID as string | undefined
            const messageTime = info.time as { created?: number } | undefined
            if (!invoked && providerId && typeof messageTime?.created === 'number') {
              recordRecentModel(`${providerId}/${modelId}`, messageTime.created)
            }
            const modelUpdated = applyObservedResponse(
              agent,
              modelId,
              info.providerID as string | undefined,
              info.variant as string | undefined,
              createdAt
            )
            if (modelUpdated) {
              const limit = lookupContextLimit(modelId)
              if (limit !== undefined) agent.contextLimit = limit
              agentChanged = true
            }
          }

          // Opencode reports provider errors on the assistant message itself via
          // the `error` field. Capture that here — it's the canonical place for
          // ContextOverflowError and similar — since the separate session.error
          // event doesn't always fire reliably.
          if (msgError?.name) {
            console.error('[message.updated] assistant message carries error', {
              agentId: agent.id,
              sessionId,
              messageId,
              errorName: msgError.name,
              errorMessage: msgError.message,
              errorData: msgError.data
            })
            agent.lastError = {
              name: msgError.name,
              message: msgError.message,
              data: msgError.data,
              sessionId,
              occurredAt: Date.now()
            }
            notifyIfNeeded(agent, 'errored')
            agent.status = 'errored'
            agentChanged = true
          }

          // Only clear a sticky error when we see a truly completed assistant
          // message with no error attached. `message.updated` also fires for the
          // placeholder shell before the provider responds, which is when the
          // overflow error lands — clearing on every update would erase the
          // banner before the user sees it.
          const messageComplete = completedAt !== undefined && !msgError
          if (messageComplete && agent.lastError) {
            agent.lastError = undefined
            agentChanged = true
          }
        }
      } else {
        // Heartbeat the parent if this is a sub-agent's child session so the
        // watchdog doesn't fire while a task tool is running.
        bumpParentActivityForChildSession(sessionId)
      }

      // When the server-authoritative user message arrives, adopt the
      // optimistic placeholder we injected earlier — rename its id to the
      // server id and preserve its text part. The server's own
      // message.part.updated for the user text can lag until the assistant
      // starts responding; without adoption the bubble would empty in between.
      let adopted = false
      if (role === 'user' && info.synthetic !== true) {
        adopted = adoptOptimisticUserMessage(sessionId, messageId, createdAt, modelId)
      }

      let updatedMessage: LiveMessage | undefined
      if (!adopted) {
        updatedMessage = upsertMessage({
          id: messageId,
          role,
          sessionId,
          createdAt,
          updatedAt: Date.now(),
          completedAt,
          errored: !!msgError?.name,
          invoked,
          modelId,
          ...getAssistantResponseMetadata(info),
          parts: []
        })
      }

      if (
        agent &&
        role === 'assistant' &&
        completedAt !== undefined &&
        updatedMessage &&
        applyAssistantPrUrlMessage(
          agent,
          updatedMessage,
          (prUrl) => persistAgentMeta(agent.id, { prUrl })
        )
      ) {
        agentChanged = true
      }

      emit({ messages: true, agents: agentChanged })
      break
    }

    case 'message.part.updated': {
      const part = props.part as Record<string, unknown>
      const sessionId = part.sessionID as string
      const messageId = part.messageID as string
      const partId = part.id as string
      const partType = part.type as string

      // A compaction part confirms that the compactor is running.
      if (partType === 'compaction') {
        const agent = findAgentBySession(sessionId)
        if (agent) {
          console.log('[compaction part] server acknowledged compaction', { agentId: agent.id, auto: part.auto })
          acknowledgeCompacting(agent.id)
        }
      }

      // Track invoked-agent nesting depth so model updates from sub-agents
      // don't overwrite the parent agent's displayed model.
      if (partType === 'step-start') {
        sessionStepDepth.set(sessionId, (sessionStepDepth.get(sessionId) ?? 0) + 1)
      } else if (partType === 'step-finish') {
        const current = sessionStepDepth.get(sessionId) ?? 0
        if (current > 1) {
          sessionStepDepth.set(sessionId, current - 1)
        } else if (current === 1) {
          sessionStepDepth.delete(sessionId)
        }
        // current === 0: no matching step-start, ignore
      }

      const messages = state.messages.get(sessionId) ?? []
      const message = messages.find((msg) => msg.id === messageId)

      if (message) {
        message.updatedAt = Date.now()
        const existingPart = message.parts.find((partItem) => partItem.id === partId)
        const toolState = part.state as Record<string, unknown> | undefined

        // Extract text content — for reasoning parts, also check 'reasoning' and 'content' fields
        const extractText = (): string | undefined => {
          if (partType === 'reasoning') {
            const text = part.text ?? part.reasoning ?? part.content
            return typeof text === 'string' ? text : undefined
          }
          return getToolOutput(part, toolState) ?? part.text as string | undefined
        }

        const partText = extractText()

        const isSyntheticText = partType === 'text' && (part as { synthetic?: boolean }).synthetic === true

        // If the server's user-text part lands on a message we adopted from
        // an optimistic placeholder, replace the placeholder part instead of
        // appending — otherwise the bubble would show the prompt twice.
        if (!existingPart && partType === 'text' && message.role === 'user') {
          const optimisticIdx = message.parts.findIndex((p) => p.id.startsWith(OPTIMISTIC_PREFIX))
          if (optimisticIdx >= 0) {
            message.parts[optimisticIdx] = {
              id: partId,
              type: partType,
              text: partText,
              ...(isSyntheticText && { synthetic: true })
            }
            // Skip the normal upsert path below — we've already placed the part.
            let agentChanged = false
            const agent = findAgentBySession(sessionId)
            if (agent) {
              agent.lastActivityAt = Date.now()
              if (agent.status !== 'needs_input' && agent.status !== 'needs_approval' && agent.status !== 'stopping' && agent.status !== 'completed' && agent.status !== 'idle') {
                agent.status = 'running'
                agent.blockedSince = undefined
              }
              // Synthetic text (e.g. import seed) must not seed the task summary
              // or auto-name — it's a system-injected context dump, not a user
              // prompt. The next real user prompt should win those slots.
              if (partText && partText.length > 0 && !isSyntheticText) {
                if (!taskSummaryLocked.has(agent.id)) {
                  agent.taskSummary = partText.slice(0, 120)
                }
                if (agent.autoNamed) {
                  agent.name = deriveNameFromPrompt(partText)
                  agent.autoNamed = false
                }
                persistAgentMeta(agent.id, { displayName: agent.name, taskSummary: agent.taskSummary })
                agentChanged = true
              }
            }
            emitMessagesThrottled(agentChanged)
            break
          }
        }

        if (existingPart) {
          existingPart.text = partText
          if (isSyntheticText) existingPart.synthetic = true
          if (partType === 'tool') {
            existingPart.toolState = getToolState(toolState)
            existingPart.toolInput = stringifyToolInput(toolState?.input)
            existingPart.jobId = getToolJobId(toolState, part.tool) ?? existingPart.jobId
            existingPart.childSessionId = getChildSessionId(toolState, part.tool) ?? existingPart.childSessionId
          }
          if (partType === 'file') {
            existingPart.fileMime = part.mime as string | undefined
            existingPart.fileUrl = part.url as string | undefined
            existingPart.fileName = part.filename as string | undefined
          }
        } else {
          const newPart: LiveMessagePart = {
            id: partId,
            type: partType,
            text: partText
          }
          if (isSyntheticText) newPart.synthetic = true
          if (partType === 'tool') {
            newPart.toolName = part.tool as string | undefined
            newPart.toolState = getToolState(toolState)
            newPart.toolInput = stringifyToolInput(toolState?.input)
            newPart.jobId = getToolJobId(toolState, part.tool)
            newPart.childSessionId = getChildSessionId(toolState, part.tool)
          }
          if (partType === 'file') {
            newPart.fileMime = part.mime as string | undefined
            newPart.fileUrl = part.url as string | undefined
            newPart.fileName = part.filename as string | undefined
          }
          if (partType === 'compaction') {
            newPart.compactionAuto = part.auto as boolean | undefined
            newPart.compactionOverflow = part.overflow as boolean | undefined
          }
          if (!replaceNextOptimisticUserFilePart(message, newPart)) {
            message.parts.push(newPart)
          }
        }

        // Update agent activity (but don't clobber blocked/stopping/terminal states)
        let agentChanged = false
        const agent = findAgentBySession(sessionId)
        const owner = agent ?? findAgentByChildSession(sessionId)
        if (partType === 'tool') {
          const childId = getChildSessionId(toolState, part.tool)
          if (childId && owner) registerChildSession(childId, owner.id, sessionId)
          associateKnownChildren(sessionId)
        }
        if (agent) {
          if (
            message.role === 'assistant' &&
            prExtractEnabled.has(agent.id) &&
            applyAssistantPrUrlPart(
              agent,
              partType,
              partText,
              true,
              (prUrl) => persistAgentMeta(agent.id, { prUrl })
            )
          ) {
            agentChanged = true
          }
          agent.lastActivityAt = Date.now()
          if (agent.status !== 'needs_input' && agent.status !== 'needs_approval' && agent.status !== 'stopping' && agent.status !== 'completed' && agent.status !== 'idle') {
            agent.status = 'running'
            agent.blockedSince = undefined
          }

          // Update task summary from first user text part, unless an override
          // label is active (e.g. "Create PR" or a slash command). Synthetic
          // text (import seed, system reminders) doesn't count — it isn't a
          // user-authored prompt.
          if (message.role === 'user' && partType === 'text' && part.text && !isSyntheticText) {
            const text = part.text as string
            if (text.length > 0) {
              if (!taskSummaryLocked.has(agent.id)) {
                agent.taskSummary = text.slice(0, 120)
              }

              // Auto-name the agent from the first prompt if no explicit name was given
              if (agent.autoNamed) {
                agent.name = deriveNameFromPrompt(text)
                agent.autoNamed = false
              }

              persistAgentMeta(agent.id, { displayName: agent.name, taskSummary: agent.taskSummary })
              agentChanged = true
            }
          }
        } else {
          // Heartbeat the parent if this is a sub-agent's child session so the
          // watchdog doesn't fire while a task tool is running.
          bumpParentActivityForChildSession(sessionId)
        }

        emitMessagesThrottled(agentChanged)
      }
      break
    }

    case 'message.part.delta': {
      if (props.field !== 'text' || typeof props.delta !== 'string') break
      const sessionId = props.sessionID as string
      const messageId = props.messageID as string
      const partId = props.partID as string
      const messages = state.messages.get(sessionId) ?? []
      if (!appendVisibleTextDelta(messages, messageId, partId, props.delta)) break
      const agent = findAgentBySession(sessionId)
      if (agent) agent.lastActivityAt = Date.now()
      else bumpParentActivityForChildSession(sessionId)
      emitMessagesThrottled(false)
      break
    }

    case 'permission.asked': {
      const permissionId = props.id as string
      const sessionId = props.sessionID as string
      // v2 SDK sends 'permission' (e.g. "read", "write", "bash"), fall back to legacy 'type'
      const permType = (props.permission ?? props.type) as string
      const patterns = props.patterns as string[] | undefined
      const metadata = props.metadata as Record<string, unknown> | undefined

      // Derive a human-readable title from the permission type + patterns
      const title = (metadata?.title as string | undefined)
        ?? (patterns?.length ? `${permType}: ${patterns.join(', ')}` : permType)

      // Try session-based lookup first, fall back to runtime-based lookup
      // in case the sessionID doesn't match (e.g. event ordering race)
      const agent = findAgentBySession(sessionId) ?? findAgentByChildSession(sessionId) ?? findAgentByRuntime(runtimeId)
      if (agent) {
        state.permissions.set(permissionId, {
          id: permissionId,
          agentId: agent.id,
          sessionId,
          type: permType,
          title,
          pattern: patterns,
          createdAt: Date.now()
        })
        updateAgentAfterInterruptChange(agent, true, false)
        agent.lastActivityAt = Date.now()

        emit({ agents: true, permissions: true })
      }
      break
    }

    case 'permission.replied': {
      const permissionId = (props.requestID ?? props.permissionID) as string
      state.permissions.delete(permissionId)

      const sessionId = props.sessionID as string
      const agent = findAgentBySession(sessionId) ?? findAgentByChildSession(sessionId)
      if (agent) {
        updateAgentAfterInterruptChange(agent)
        agent.lastActivityAt = Date.now()
      }

      emit({ agents: true, permissions: true })
      break
    }

    case 'question.asked': {
      const requestId = props.id as string
      const sessionId = props.sessionID as string
      const questions = props.questions as LiveQuestionInfo[] | undefined

      // Try session-based lookup first, fall back to runtime-based lookup
      // in case the sessionID doesn't match (e.g. event ordering race)
      const agent = findAgentBySession(sessionId) ?? findAgentByChildSession(sessionId) ?? findAgentByRuntime(runtimeId)

      if (!agent) {
        // No agent matched — log so we can diagnose. The 30s reconciliation
        // poll will pick it up if the agent registers later.
        console.warn('[question.asked] dropped — no matching agent', {
          requestId, sessionId, runtimeId
        })
        break
      }

      // Always flip status to needs_input and request a server reconciliation,
      // even if the SSE payload was missing or had an empty `questions` array.
      // Without this the agent stays "running" in the UI while the server is
      // actually blocked waiting for an answer, and the user has no way to
      // know a question is pending.
      const hasUsableQuestions = Array.isArray(questions) && questions.length > 0
      if (hasUsableQuestions) {
        state.questions.set(requestId, {
          id: requestId,
          agentId: agent.id,
          sessionId: sessionId ?? agent.sessionId,
          questions,
          createdAt: Date.now()
        })
        updateAgentAfterInterruptChange(agent, true, false)
      } else {
        notifyIfNeeded(agent, 'needs_input')
        agent.status = 'needs_input'
        agent.blockedSince = agent.blockedSince ?? Date.now()
        agent.respondedAt = undefined
        agent.inputReason = 'question'
        // Malformed payload: agent went into needs_input but we don't have the
        // structured question content. Schedule a fast reconciliation so the
        // user isn't stuck looking at a bare placeholder. The next periodic
        // reconcile will fill in the question via /question listing.
        console.warn('[question.asked] payload missing questions array — scheduling reconcile', {
          requestId, sessionId, agentId: agent.id, rawQuestions: questions
        })
        scheduleQuestionReconcile()
      }
      agent.lastActivityAt = Date.now()

      emit({ agents: true, questions: true })
      break
    }

    case 'question.replied': {
      const requestId = props.requestID as string
      state.questions.delete(requestId)

      const sessionId = props.sessionID as string
      const agent = findAgentBySession(sessionId) ?? findAgentByChildSession(sessionId)
      if (agent) {
        updateAgentAfterInterruptChange(agent)
        agent.lastActivityAt = Date.now()
      }

      emit({ agents: true, questions: true })
      break
    }

    case 'question.rejected': {
      const requestId = props.requestID as string
      state.questions.delete(requestId)

      const sessionId = props.sessionID as string
      const agent = findAgentBySession(sessionId) ?? findAgentByChildSession(sessionId)
      if (agent) {
        updateAgentAfterInterruptChange(agent)
        agent.lastActivityAt = Date.now()
      }

      emit({ agents: true, questions: true })
      break
    }

    case 'session.diff': {
      const sessionId = props.sessionID as string
      const diffs = props.diff as Array<Record<string, unknown>> | undefined
      const agent = findAgentBySession(sessionId)
      if (agent && Array.isArray(diffs)) {
        agent.lastActivityAt = Date.now()
        for (const diff of diffs) {
          const filePath = diff.file as string | undefined
          if (!filePath) continue
          trackFileChange(
            sessionId,
            filePath,
            inferFileAction(diff.before as string | undefined, diff.after as string | undefined)
          )
        }
        emit({ agents: true })
      }
      break
    }

    case 'file.edited': {
      // Track file activity and record the change
      const agent = findAgentByRuntime(runtimeId)
      if (agent) {
        agent.lastActivityAt = Date.now()
        const filePath = (props.file ?? props.path ?? 'unknown') as string
        trackFileChange(agent.sessionId, filePath, 'modified')
        emit({ agents: true })
      }
      break
    }

    case 'file.watcher.updated': {
      const agent = findAgentByRuntime(runtimeId)
      if (agent) {
        agent.lastActivityAt = Date.now()
        const filePath = props.file as string | undefined
        const eventName = props.event as string | undefined
        if (filePath) {
          const action = eventName === 'add'
            ? 'created'
            : eventName === 'unlink'
              ? 'deleted'
              : 'modified'
          trackFileChange(agent.sessionId, filePath, action)
        }
        emit({ agents: true })
      }
      break
    }

    case 'vcs.branch.updated': {
      const branch = props.branch as string | undefined
      if (!branch) break
      for (const agent of state.agents.values()) {
        if (agent.runtimeId === runtimeId) {
          agent.branchName = branch
          agent.lastActivityAt = Date.now()
        }
      }
      emit({ agents: true })
      break
    }

    case 'file.created': {
      const agent = findAgentByRuntime(runtimeId)
      if (agent) {
        agent.lastActivityAt = Date.now()
        const filePath = (props.file ?? props.path ?? 'unknown') as string
        trackFileChange(agent.sessionId, filePath, 'created')
        emit({ agents: true })
      }
      break
    }

    case 'file.deleted': {
      const agent = findAgentByRuntime(runtimeId)
      if (agent) {
        agent.lastActivityAt = Date.now()
        const filePath = (props.file ?? props.path ?? 'unknown') as string
        trackFileChange(agent.sessionId, filePath, 'deleted')
        emit({ agents: true })
      }
      break
    }

    case 'session.compacted': {
      const sessionId = props.sessionID as string
      const agent = findAgentBySession(sessionId)
      console.log('[session.compacted] received', { sessionId, agentId: agent?.id })
      if (agent) {
        historyReads.delete(sessionId)
        // OpenCode 2 compacts the model context and keeps the saved transcript
        if (agent.runtimeMajor !== 2) state.messages.delete(sessionId)
        agent.lastActivityAt = Date.now()
        // Compaction resolves ContextOverflowError — the context window now
        // has room for the replayed transcript, so clear the banner.
        if (agent.lastError?.name === 'ContextOverflowError') {
          agent.lastError = undefined
        }
        setCompacting(agent.id, false)
        emit({ agents: true, messages: true })
        void refetchSessionMessages(agent.id)
      }
      break
    }

    case 'message.removed': {
      // A message was deleted from the session (compaction, revert, undo).
      // Remove it from local state so the UI stays in sync.
      const sessionId = props.sessionID as string
      const messageId = props.messageID as string
      historyReads.delete(sessionId)
      const messages = state.messages.get(sessionId)
      if (messages) {
        const index = messages.findIndex((msg) => msg.id === messageId)
        if (index !== -1) {
          messages.splice(index, 1)
          emit({ messages: true })
        }
      }
      break
    }

    case 'message.part.removed': {
      // A specific part (tool call, text block, etc.) was removed from a message.
      // Remove it from local state so reverted/deleted parts disappear from the UI.
      const sessionId = props.sessionID as string
      const messageId = props.messageID as string
      const partId = props.partID as string
      historyReads.delete(sessionId)
      const messages = state.messages.get(sessionId)
      if (messages) {
        const message = messages.find((msg) => msg.id === messageId)
        if (message) {
          const partIndex = message.parts.findIndex((part) => part.id === partId)
          if (partIndex !== -1) {
            message.parts.splice(partIndex, 1)
            emit({ messages: true })
          }
        }
      }
      break
    }

    case 'server.instance.disposed': {
      // The OpenCode server disposed the per-directory instance. This fires
      // during normal lifecycle between prompts and the EventBridge
      // reconnects automatically — flipping every agent to 'disconnected'
      // here caused new launches to flash Disconnected until the assistant
      // responded. Trust the EventBridge to surface a real outage via
      // event:reconnect_failed, handled by onEventReconnectFailed below.
      console.log('[server.instance.disposed] noting disposal (no status change)', { runtimeId })
      break
    }

    case 'global.disposed': {
      // The entire OpenCode process is shutting down — all agents on this
      // runtime should transition to disconnected.
      for (const agent of state.agents.values()) {
        if (agent.runtimeId === runtimeId) {
          if (agent.status === 'completed' || agent.status === 'errored') continue
          agent.status = 'disconnected'
          agent.lastActivityAt = Date.now()
          agent.blockedSince = undefined
          agent.respondedAt = undefined
        }
      }
      state.healthy = false
      emit({ agents: true })
      break
    }

    case 'session.deleted': {
      // A session was deleted (from another client, or server cleanup).
      // Transition the bound agent to errored so the user knows the session
      // is gone and any further interaction would fail.
      const info = props.info as Record<string, unknown> | undefined
      const sessionId = (props.sessionID ?? info?.id) as string
      const agent = findAgentBySession(sessionId)
      if (agent) {
        agent.status = 'errored'
        agent.taskSummary = 'Session deleted externally'
        agent.lastActivityAt = Date.now()
        agent.blockedSince = undefined
        agent.respondedAt = undefined

        // Clean up any pending questions/permissions for this session
        for (const [questionId, question] of state.questions) {
          if (question.agentId === agent.id || question.sessionId === sessionId) state.questions.delete(questionId)
        }
        for (const [permissionId, permission] of state.permissions) {
          if (permission.agentId === agent.id || permission.sessionId === sessionId) state.permissions.delete(permissionId)
        }

        historyReads.delete(sessionId)
        state.messages.delete(sessionId)
        state.todos.delete(sessionId)
        todoEventRevisions.delete(sessionId)
        todoFetchGenerations.set(sessionId, (todoFetchGenerations.get(sessionId) ?? 0) + 1)
        clearChildSessionsForAgent(agent.id)
        childHydrationRetryAgents.delete(agent.id)
        persistAgentMeta(agent.id, { persistedStatus: 'errored' })
        emit({ agents: true, messages: true, todos: true, questions: true, permissions: true })
      } else if (findAgentByChildSession(sessionId) || childSessions.has(sessionId)) {
        removeChildSessionTree(sessionId)
      }
      break
    }

    case 'workspace.failed': {
      // A workspace (sandbox) failed to initialize. Any agent that was being
      // launched into this runtime and is still in 'starting' should show an
      // error so the user doesn't see a perpetually-starting agent.
      const errorMessage = props.message as string | undefined
      for (const agent of state.agents.values()) {
        if (agent.runtimeId === runtimeId && agent.status === 'starting') {
          notifyIfNeeded(agent, 'errored')
          agent.status = 'errored'
          agent.taskSummary = `Workspace failed: ${errorMessage ?? 'unknown error'}`
          agent.lastActivityAt = Date.now()
          persistAgentMeta(agent.id, { persistedStatus: 'errored' })
        }
      }
      emit({ agents: true })
      break
    }

    case 'worktree.failed': {
      // Git worktree creation failed. Same treatment as workspace.failed —
      // agents still in 'starting' on this runtime should show an error.
      const errorMessage = props.message as string | undefined
      for (const agent of state.agents.values()) {
        if (agent.runtimeId === runtimeId && agent.status === 'starting') {
          notifyIfNeeded(agent, 'errored')
          agent.status = 'errored'
          agent.taskSummary = `Worktree failed: ${errorMessage ?? 'unknown error'}`
          agent.lastActivityAt = Date.now()
          persistAgentMeta(agent.id, { persistedStatus: 'errored' })
        }
      }
      emit({ agents: true })
      break
    }

    case 'mcp.browser.open.failed': {
      // MCP OAuth flow couldn't open the browser — surface this to the user
      // so they know why MCP tools are stalling. Log it to the event log of
      // any agent on this runtime.
      const mcpName = props.mcpName as string | undefined
      const url = props.url as string | undefined
      console.warn(`[AgentStore] MCP browser open failed for "${mcpName}": ${url}`)

      // Notify via desktop notification so the user can act on it
      for (const agent of state.agents.values()) {
        if (agent.runtimeId === runtimeId && (agent.status === 'running' || agent.status === 'starting')) {
          agent.lastActivityAt = Date.now()
        }
      }
      emit({ agents: true })
      break
    }

    case 'server.heartbeat': {
      if (!state.healthy) {
        state.healthy = true
        emit({ agents: true })
      }
      break
    }

    default:
      // Ignore unhandled event types
      break
  }
}

/** Number of recent messages to pre-load when a session is resumed. */
const RESUME_MESSAGE_LIMIT = 10

/**
 * Inserts an optimistic row so the fleet table shows the launch immediately.
 * Cold launches spend seconds spawning `opencode serve` and creating a worktree
 * before main can broadcast `agent:launched`; without this the dashboard looks
 * like nothing happened.
 */
function createPlaceholderAgent(options: PlaceholderOptions): string {
  const launchId = `${PLACEHOLDER_ID_PREFIX}${crypto.randomUUID()}`
  launchCleanups.set(launchId, { phase: 'live' })
  state.agents.set(launchId, buildPlaceholderAgent(launchId, options, deriveNameFromPrompt))
  emit({ agents: true })
  return launchId
}

/**
 * Looks up an agent that is safe to mutate and persist. A placeholder's
 * `pending-N` id means nothing to the main process, so mutators resolve through
 * this rather than `state.agents.get` — the guard then can't be bypassed by a UI
 * control that forgot to check `pending`.
 *
 * Reach for this in any new mutator that persists or sends IPC. It doesn't fit
 * everywhere: the session operations (sendMessage, abortAgent, resetSession) need
 * their own early return because they key off the id rather than the record, and
 * the event handlers that mutate on incoming SSE must accept any agent.
 */
function getMutableAgent(agentId: string): LiveAgent | undefined {
  const agent = state.agents.get(agentId)
  if (!agent || agent.pending) return undefined
  return agent
}

const abandonedLaunches = new AbandonedLaunches()

/**
 * Worktree ownership per launch. Keyed by launchId rather than held on the agent
 * because a dismissal removes the row while the launch is still running, and the
 * record has to outlive it. See `advanceLaunchCleanup` for the rule.
 */
const launchCleanups = new Map<string, LaunchCleanup>()

function advanceLaunch(launchId: string, event: LaunchEvent): void {
  const current = launchCleanups.get(launchId)
  if (!current) return

  const { state: next, effect } = advanceLaunchCleanup(current, event)
  if (next.phase === 'settled') launchCleanups.delete(launchId)
  else launchCleanups.set(launchId, next)

  if (effect?.type === 'remove-worktree') {
    void window.api?.removeWorktree(effect.worktree).then((result) => {
      if (!result?.ok) console.error('[useAgentStore] failed to remove abandoned launch worktree:', result?.error)
    })
  }
}

/** Drops a placeholder row and everything keyed off its synthetic session. */
function discardPlaceholderAgent(launchId: string): void {
  const agent = state.agents.get(launchId)
  if (!agent?.pending) return

  abandonedLaunches.abandon(launchId)
  advanceLaunch(launchId, { type: 'dismissed' })

  removeAgentState(launchId)
  emit({ agents: true, messages: true })
}

/**
 * Records a worktree created for a launch, so no outcome strands the directory.
 * Deliberately not gated on the row still existing — a dismissal during
 * `git worktree add` is exactly when the path needs remembering.
 */
function notePlaceholderWorktree(launchId: string, repoRoot: string, worktreePath: string): void {
  advanceLaunch(launchId, { type: 'worktree-created', worktree: { repoRoot, worktreePath } })
}

/**
 * Keeps a failed placeholder on screen as an errored row so the user sees why
 * the launch never produced an agent, rather than the row silently vanishing.
 */
function failPlaceholderAgent(launchId: string, message: string, unconfirmed?: boolean): boolean {
  advanceLaunch(launchId, { type: unconfirmed ? 'unconfirmed' : 'failed' })

  const agent = state.agents.get(launchId)
  if (!agent?.pending) return false
  applyLaunchFailure(agent, message)
  emit({ agents: true })
  return true
}

function handleAgentLaunched(payload: AgentLaunchedPayload): void {
  const plan = planArrival(payload, abandonedLaunches, (id) => state.agents.get(id)?.pending === true)

  if (plan.action === 'drop') {
    // Removing the agent is main's job — it owns the worktree. The renderer just
    // declines to show a row for a launch the user threw away.
    if (plan.teardown) {
      // The launch succeeded, so main owns the worktree and removeAgent takes it
      // down with the agent. Release this side's claim to avoid a second removal.
      if (payload.launchId) advanceLaunch(payload.launchId, { type: 'succeeded' })
      void window.api?.removeAgent(payload.id).then((result) => {
        // The one failure here that matters: main keeps the worktree on disk and
        // nothing in the UI refers to it any more.
        if (!result?.ok) console.error('[handleAgentLaunched] failed to remove dismissed agent:', result?.error)
      })
    }
    return
  }

  // Retire the optimistic row before inserting the real one so the table never
  // shows both.
  if (plan.retirePlaceholderId) {
    // The real agent takes over the placeholder's worktree along with its row.
    advanceLaunch(plan.retirePlaceholderId, { type: 'succeeded' })
    removeAgentState(plan.retirePlaceholderId)
  }

  const existingMsgs = state.messages.get(payload.sessionId)
  console.debug(`[handleAgentLaunched] id=${payload.id} session=${payload.sessionId.slice(-8)} existingMsgs=${existingMsgs?.length ?? 'none'} agentExists=${state.agents.has(payload.id)}`)
  const existing = state.agents.get(payload.id)
  const changedMajor = existing && payload.runtimeMajor !== undefined && (existing.runtimeMajor ?? 1) !== payload.runtimeMajor
  if (changedMajor) {
    historyReads.delete(payload.sessionId)
    clearChildSessionsForAgent(payload.id)
    state.messages.delete(payload.sessionId)
    state.todos.delete(payload.sessionId)
    state.eventLog.delete(payload.sessionId)
    eventLogVersion++
    state.fileChanges.delete(payload.sessionId)
    providerDataByAgent.delete(payload.id)
  }
  upsertAgent(payload, changedMajor ? 'idle' : undefined)
  // Emit messages alongside agents so any SSE events that arrived before the
  // agent was registered (race between IPC broadcast and SSE delivery) are
  // picked up by the selectedMessages memo in the same render pass.
  emit({ agents: true, messages: true, todos: !!changedMajor })

  // A launch means a runtime is now attached. If the initial provider fetch
  // raced with restoration and came back empty (no runtimes yet), retry now
  // that a runtime exists. No-op if providers were already loaded.
  void ensureProvidersLoaded()

  if (window.api) {
    if (payload.runtimeMajor === 2 && payload.runtimeId) void refetchV2Activity(payload.runtimeId)
    // Fetch historical messages so resumed sessions aren't blank.
    // Fire-and-forget — the initial upsert already emitted.
    void hydrateSessionMessages(payload.id, { limit: RESUME_MESSAGE_LIMIT })
    void refetchTodos(payload.id).then((changed) => {
      if (changed) emit({ todos: true })
    })
    void refetchChildSessions(payload.id).then(() => emit({ messages: true }))
    void window.api.getProviders(payload.id).then((result) => {
      if (!result.ok || !result.data) return
      const agent = state.agents.get(payload.id)
      if (!agent || agent.runtimeId !== payload.runtimeId) return
      providerDataByAgent.set(payload.id, result.data as ProviderData)
      refreshEffectiveVariant(agent)
      emit({ agents: true })
    })

    // Use runtime config only until a response identifies the model actually used.
    void window.api.getConfig(payload.id).then((result) => {
      if (!result.ok || !result.data) return
      const config = result.data as { model?: string }
      if (!config.model) return
      const agent = state.agents.get(payload.id)
      if (!agent || agent.runtimeId !== payload.runtimeId) return
      if (agent.configuredModelPath) return
      applyConfiguredModel(agent, config.model)
      refreshEffectiveVariant(agent)
      emit({ agents: true })
    })
  }
}

function handleSessionReset(payload: { id: string; sessionId: string; oldSessionId: string; branchName: string; prompt: string; title: string }): void {
  const agent = state.agents.get(payload.id)
  if (!agent) return

  // Clear old session data
  historyReads.delete(agent.sessionId)
  state.messages.delete(agent.sessionId)
  state.todos.delete(agent.sessionId)
  todoEventRevisions.delete(agent.sessionId)
  todoFetchGenerations.delete(agent.sessionId)
  state.fileChanges.delete(agent.sessionId)
  state.eventLog.delete(agent.sessionId)

  for (const [permissionId, permission] of state.permissions.entries()) {
    if (permission.agentId === payload.id || permission.sessionId === agent.sessionId) {
      state.permissions.delete(permissionId)
    }
  }

  for (const [questionId, question] of state.questions.entries()) {
    if (question.agentId === payload.id || question.sessionId === agent.sessionId) {
      state.questions.delete(questionId)
    }
  }

  // Update agent with new session
  sessionStepDepth.delete(agent.sessionId)
  clearChildSessionsForAgent(payload.id)
  pendingMessages.delete(payload.id)
  childHydrationRetryAgents.delete(payload.id)
  stalledRecoveryStates.delete(payload.id)
  agent.sessionId = payload.sessionId
  agent.branchName = payload.branchName
  agent.prUrl = null
  agent.cost = 0
  agent.tokens = { input: 0, output: 0 }
  agent.contextTokens = undefined
  resetObservedResponse(agent)
  // contextLimit stays cached — the model doesn't change on reset.
  agent.lastActivityAt = Date.now()
  agent.lastError = undefined
  agent.retry = undefined
  taskSummaryLocked.delete(payload.id)
  prExtractEnabled.delete(payload.id)

  const hasPrompt = payload.prompt && payload.prompt.trim().length > 0
  if (hasPrompt) {
    agent.taskSummary = payload.prompt.slice(0, 120)
    agent.status = 'running'
    injectOptimisticUserMessage(payload.sessionId, payload.prompt, agent.configuredModelPath)
  } else {
    agent.taskSummary = 'Waiting for prompt...'
    agent.status = 'idle'
  }

  // Session reset touches everything
  emit({ agents: true, messages: true, todos: true, permissions: true, questions: true })
}

function removeAgentState(agentId: string): void {
  const agent = state.agents.get(agentId)
  if (!agent) return

  taskSummaryLocked.delete(agentId)
  prExtractEnabled.delete(agentId)
  pendingMessages.delete(agentId)
  pendingModelChanges.delete(agentId)
  pendingPrUrlUpdates.delete(agentId)
  childHydrationRetryAgents.delete(agentId)
  stalledRecoveryStates.delete(agentId)
  deleteAgentSettings(agentId)
  clearPendingCompactionKickoff(agentId)
  sessionStepDepth.delete(agent.sessionId)
  clearChildSessionsForAgent(agentId)
  providerDataByAgent.delete(agentId)
  state.agents.delete(agentId)
  historyReads.delete(agent.sessionId)
  state.messages.delete(agent.sessionId)
  state.todos.delete(agent.sessionId)
  todoEventRevisions.delete(agent.sessionId)
  todoFetchGenerations.delete(agent.sessionId)
  state.fileChanges.delete(agent.sessionId)
  state.eventLog.delete(agent.sessionId)

  for (const [permissionId, permission] of state.permissions.entries()) {
    if (permission.agentId === agentId || permission.sessionId === agent.sessionId) {
      state.permissions.delete(permissionId)
    }
  }

  for (const [questionId, question] of state.questions.entries()) {
    if (question.agentId === agentId || question.sessionId === agent.sessionId) {
      state.questions.delete(questionId)
    }
  }
}

export function getReconnectedInputReason(
  existingAgent: Pick<LiveAgent, 'status' | 'inputReason'> | undefined,
  nextStatus: AgentStatus
): LiveAgent['inputReason'] {
  return nextStatus === 'needs_input' && existingAgent?.status === 'needs_input'
    ? existingAgent.inputReason
    : undefined
}

function upsertAgent(payload: AgentLaunchedPayload, initialStatus?: AgentStatus): void {
  const hasPrompt = payload.prompt && payload.prompt.trim().length > 0
  const existingAgent = state.agents.get(payload.id)

  // Detect auto-generated titles: the backend produces "projectSlug-N" when no
  // title and no prompt are provided, or echoes the prompt's first 80 chars.
  const projectSlug = payload.directory.split('/').pop() ?? 'project'
  const isAutoTitle = payload.title === payload.prompt?.slice(0, 80)
    || new RegExp(`^${projectSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+$`).test(payload.title)
  const agentName = hasPrompt
    ? deriveNameFromPrompt(payload.prompt)
    : payload.title.slice(0, 30)

  // On reconnection upsertAgent runs again — preserve the user's rename.
  const autoNamed = existingAgent !== undefined
    ? existingAgent.autoNamed
    : isAutoTitle

  const payloadModelOverridePath = payload.modelOverride
    ? payload.modelOverride.providerID
      ? `${payload.modelOverride.providerID}/${payload.modelOverride.modelID}`
      : payload.modelOverride.modelID
    : undefined
  const modelOverridePath = payloadModelOverridePath ?? existingAgent?.modelOverridePath
  const configuredModelPath = payloadModelOverridePath ?? existingAgent?.configuredModelPath
  const configuredModel = configuredModelPath
    ? formatModelName(configuredModelPath)
    : existingAgent?.configuredModel
  const modelState = getAgentModelState(existingAgent, configuredModel)
  const status = initialStatus ?? existingAgent?.status ?? (hasPrompt ? 'running' : 'idle')
  const reconnected = existingAgent?.status === 'disconnected' && payload.runtimeId

  const agent: LiveAgent = {
    id: payload.id,
    launchId: payload.launchId ?? existingAgent?.launchId,
    runtimeId: payload.runtimeId,
    runtimeMajor: payload.runtimeMajor ?? existingAgent?.runtimeMajor,
    sessionId: payload.sessionId,
    directory: payload.directory,
    name: payload.displayName || existingAgent?.name || (isAutoTitle ? agentName : payload.title.slice(0, 30)),
    projectName: payload.projectName || existingAgent?.projectName || payload.directory.split('/').pop() || payload.directory,
    branchName: existingAgent?.branchName ?? payload.branchName ?? '',
    isWorktree: payload.isWorktree ?? existingAgent?.isWorktree ?? false,
    workspaceName: payload.workspaceName ?? existingAgent?.workspaceName ?? payload.directory.split('/').pop() ?? payload.directory,
    taskSummary: payload.taskSummary || existingAgent?.taskSummary || (hasPrompt ? payload.prompt.slice(0, 120) : 'Waiting for prompt...'),
    status: reconnected && !initialStatus ? 'idle' : status,
    inputReason: getReconnectedInputReason(existingAgent, status),
    labelIds: existingAgent?.labelIds ?? [],
    ...modelState,
    configuredModel,
    configuredModelPath,
    modelOverridePath,
    variant: existingAgent?.variant ?? payload.variantOverride ?? 'none',
    configuredVariant: payload.variantOverride ?? existingAgent?.configuredVariant,
    rawProviderId: existingAgent?.rawProviderId,
    rawMessageVariant: existingAgent?.rawMessageVariant,
    observedModelAt: existingAgent?.observedModelAt,
    prUrl: existingAgent?.prUrl ?? payload.prUrl ?? null,
    lastActivityAt: existingAgent?.lastActivityAt ?? Date.now(),
    cost: existingAgent?.cost ?? 0,
    tokens: existingAgent?.tokens ?? { input: 0, output: 0 },
    autoNamed
  }

  refreshEffectiveVariant(agent)
  state.agents.set(payload.id, agent)
  consumePendingAgentPrUrl(agent, pendingPrUrlUpdates)
  const pendingModelChange = pendingModelChanges.get(payload.id)
  if (pendingModelChange) {
    applyAgentModelChange(agent, pendingModelChange)
    pendingModelChanges.delete(payload.id)
  }
  if (!state.messages.has(payload.sessionId)) state.messages.set(payload.sessionId, [])
  if (!state.fileChanges.has(payload.sessionId)) state.fileChanges.set(payload.sessionId, [])
  if (!state.eventLog.has(payload.sessionId)) state.eventLog.set(payload.sessionId, [])

  if (hasPrompt && !existingAgent) {
    const placeholder = injectOptimisticUserMessage(payload.sessionId, payload.prompt, agent.configuredModelPath)
    if (placeholder) savedPromptPlaceholders.add(placeholder)
  }
}

function getAgentForStatusSnapshot(
  sessionId: string, { agentId, runtimeId }: AgentStatusesPayload[string], revision: number
): LiveAgent | undefined {
  const agent = state.agents.get(agentId)
  if (agent?.sessionId !== sessionId) return
  if (!runtimeId) return agent
  if (agent.runtimeId !== runtimeId) return

  const activity = v2SessionActivity.get(runtimeId)
  if (activity && (activity.snapshotRevision > revision
    || (activity.eventRevisions.get(sessionId) ?? 0) > revision)) return

  return agent
}

function applyStatuses(statuses: AgentStatusesPayload, revision: number): void {
  for (const [sessionId, statusEntry] of Object.entries(statuses)) {
    const agent = getAgentForStatusSnapshot(sessionId, statusEntry, revision)
    if (!agent) continue

    applySessionRetry(agent, statusEntry.status)
    const nextStatus = resolveServerStatus(agent, mapSessionStatus(statusEntry.status.type))
    // Don't let the server override a derived completed status with idle.
    // The server reports idle for finished sessions, but we track completion separately.
    if (nextStatus === 'idle' && agent.status === 'completed') {
      continue
    }
    agent.status = nextStatus
    if (nextStatus === 'needs_input' || nextStatus === 'needs_approval') {

      agent.blockedSince = agent.blockedSince ?? Date.now()
      agent.inputReason = nextStatus === 'needs_input' ? 'question' : undefined
    } else {
      agent.blockedSince = undefined
      agent.inputReason = undefined

    }
  }
}

export function applySessionRetry(
  agent: Pick<LiveAgent, 'retry'>,
  status: AgentStatusesPayload[string]['status']
): boolean {
  const retry = status.type === 'retry'
    && typeof status.attempt === 'number'
    && typeof status.message === 'string'
    && typeof status.next === 'number'
    ? { attempt: status.attempt, message: status.message, next: status.next }
    : undefined
  if (agent.retry?.attempt === retry?.attempt
    && agent.retry?.message === retry?.message
    && agent.retry?.next === retry?.next) return false
  agent.retry = retry
  return true
}

export function applyReconciledStatus(
  agent: Pick<LiveAgent, 'status' | 'blockedSince' | 'respondedAt' | 'inputReason'>,
  serverStatus: AgentStatus
): void {
  agent.status = serverStatus
  if (serverStatus === 'needs_input' || serverStatus === 'needs_approval') {
    agent.blockedSince = agent.blockedSince ?? Date.now()
    agent.inputReason = serverStatus === 'needs_input' ? 'question' : undefined
  } else {
    agent.blockedSince = undefined
    agent.respondedAt = undefined
    agent.inputReason = undefined
  }
}

export function resolveServerStatus(
  agent: Pick<LiveAgent, 'status' | 'lastError' | 'inputReason'>,
  serverStatus: AgentStatus
): AgentStatus {
  if (
    agent.status === 'needs_input'
    && agent.inputReason === 'error'
    && agent.lastError
    && (serverStatus === 'running' || serverStatus === 'idle')
  ) return 'needs_input'
  if (serverStatus !== 'idle' || !agent.lastError) return serverStatus
  return agent.status === 'needs_input' ? 'needs_input' : 'errored'
}

/**
 * Periodic reconciliation: compare local agent statuses against the server's
 * actual session statuses and correct any drift. This catches agents stuck
 * in 'running' due to missed SSE events (reconnection gaps, dropped terminal
 * events, runtime crashes after optimistic updates, etc.).
 *
 * Unlike `applyStatuses` (used at init), this is more conservative:
 * - Only corrects agents whose local status disagrees with the server
 * - Respects completed/completed_manual/stopping as immutable from reconciliation
 * - Logs corrections for debugging
 */
function reconcileStatuses(statuses: AgentStatusesPayload, revision: number): void {
  const activityChanged = applyV2ActivitySnapshots(statuses, revision)
  let changed = activityChanged

  for (const [sessionId, statusEntry] of Object.entries(statuses)) {
    const agent = getAgentForStatusSnapshot(sessionId, statusEntry, revision)
    if (!agent) continue

    if (applySessionRetry(agent, statusEntry.status)) changed = true
    const serverStatus = resolveServerStatus(agent, mapSessionStatus(statusEntry.status.type))

    // Never override user-driven states
    if (agent.status === 'stopping') continue

    // Don't let the server override completed with idle (same as applyStatuses)
    if (serverStatus === 'idle' && agent.status === 'completed') continue

    // Don't override blocked states when there are pending interrupts
    // (the question reconciliation that follows will correct if needed)
    if (
      (agent.status === 'needs_input' || agent.status === 'needs_approval') &&
      serverStatus === 'running' &&
      agentHasPendingInterrupts(agent.id)
    ) continue

    // If statuses already match, nothing to do
    if (agent.status === serverStatus) continue

    // Don't re-block an agent the user just responded to — the server may
    // still report 'waiting' until it finishes processing the reply.
    if ((serverStatus === 'needs_input' || serverStatus === 'needs_approval') && isWithinOptimisticGuard(agent)) {
      continue
    }

    console.warn(
      `[AgentStore] Reconciliation: agent ${agent.id} status ${agent.status} → ${serverStatus} (server says ${statusEntry.status.type})`
    )
    applyReconciledStatus(agent, serverStatus)
    changed = true
  }

  if (changed) emit({ agents: true, messages: activityChanged })
}

/**
 * Trigger a one-off poll of pending questions from the server. Used when a
 * `question.asked` SSE event arrives malformed (missing or empty `questions`
 * array) — the server still has the structured question, we just need to pull
 * it ourselves rather than wait up to 30s for the next periodic reconcile.
 *
 * Debounced so a burst of malformed events only triggers one fetch.
 */
let questionReconcileTimer: ReturnType<typeof setTimeout> | null = null
function scheduleQuestionReconcile(): void {
  if (questionReconcileTimer) return
  questionReconcileTimer = setTimeout(async () => {
    questionReconcileTimer = null
    if (!window.api) return
    try {
      const result = await window.api.listQuestions()
      if (result.ok && result.data) {
        reconcileQuestions(
          result.data as Array<{
            agentId: string
            questions: Array<{ id: string; sessionID: string; questions: LiveQuestionInfo[] }>
          }>
        )
      }
    } catch (error) {
      console.warn('[scheduleQuestionReconcile] poll failed', error)
    }
  }, 500)
}

/**
 * Reconcile pending questions from the server with local state.
 * - Adds any questions we missed (SSE gap for question.asked)
 * - Removes stale local questions the server no longer reports (SSE gap for question.replied)
 * - Ensures agents with pending questions are in 'needs_input' status
 */
function reconcileQuestions(
  serverQuestions: PendingQuestionSnapshot[]
): void {
  let changed = false

  // Build a set of all server-reported question IDs and which agents were queried
  const serverQuestionIds = new Set<string>()
  const reconciledAgentIds = new Set<string>()
  const snapshotAgentIds = new Set<string>()
  for (const entry of serverQuestions) {
    snapshotAgentIds.add(entry.agentId)
    if (entry.complete !== false) reconciledAgentIds.add(entry.agentId)
    for (const q of entry.questions) {
      serverQuestionIds.add(q.id)
    }
  }

  // Add questions the server has that we missed
  for (const entry of serverQuestions) {
    for (const q of entry.questions) {
      if (!state.questions.has(q.id)) {
        console.warn(
          `[AgentStore] Reconciliation: recovered missed question ${q.id} for agent ${entry.agentId}`
        )
        state.questions.set(q.id, {
          id: q.id,
          agentId: entry.agentId,
          sessionId: q.sessionID,
          questions: q.questions,
          createdAt: Date.now()
        })
        changed = true
      }
    }

  }

  // Remove stale local questions that the server no longer reports.
  // Only prune for agents that appeared in the server response — if an agent
  // is absent entirely it means we didn't query that runtime, not that its
  // questions were answered.
  for (const [localId, localQ] of state.questions) {
    if (reconciledAgentIds.has(localQ.agentId) && !serverQuestionIds.has(localId)) {
      console.warn(
        `[AgentStore] Reconciliation: removing stale question ${localId} for agent ${localQ.agentId}`
      )
      state.questions.delete(localId)
      changed = true
    }
  }

  for (const agentId of snapshotAgentIds) {
    const agent = state.agents.get(agentId)
    if (!agent) continue
    const previousStatus = agent.status
    updateAgentAfterInterruptChange(agent, false, false)
    if (agent.status !== previousStatus) changed = true
  }

  if (changed) emit({ agents: true, questions: true })
}

/**
 * Reconcile pending permissions from the server with local state.
 * - Adds any permissions we missed (SSE gap for permission.asked)
 * - Removes stale local permissions the server no longer reports (SSE gap for permission.replied)
 * - Ensures agents with pending permissions are in 'needs_approval' status
 */
function reconcilePermissions(
  serverPermissions: PendingPermissionSnapshot[]
): void {
  let changed = false

  // Build a set of all server-reported permission IDs and which agents were queried
  const serverPermissionIds = new Set<string>()
  const reconciledAgentIds = new Set<string>()
  const snapshotAgentIds = new Set<string>()
  for (const entry of serverPermissions) {
    snapshotAgentIds.add(entry.agentId)
    if (entry.complete !== false) reconciledAgentIds.add(entry.agentId)
    for (const perm of entry.permissions) {
      serverPermissionIds.add(perm.id)
    }
  }

  // Add permissions the server has that we missed
  for (const entry of serverPermissions) {
    for (const perm of entry.permissions) {
      if (!state.permissions.has(perm.id)) {
        console.warn(
          `[AgentStore] Reconciliation: recovered missed permission ${perm.id} for agent ${entry.agentId}`
        )
        const permType = perm.permission ?? 'unknown'
        const title = perm.patterns?.length
          ? `${permType}: ${perm.patterns.join(', ')}`
          : permType

        state.permissions.set(perm.id, {
          id: perm.id,
          agentId: entry.agentId,
          sessionId: perm.sessionID,
          type: permType,
          title,
          pattern: perm.patterns,
          createdAt: Date.now()
        })
        changed = true
      }
    }

  }

  // Remove stale local permissions that the server no longer reports.
  // Only prune for agents that appeared in the server response.
  for (const [localId, localPerm] of state.permissions) {
    if (reconciledAgentIds.has(localPerm.agentId) && !serverPermissionIds.has(localId)) {
      console.warn(
        `[AgentStore] Reconciliation: removing stale permission ${localId} for agent ${localPerm.agentId}`
      )
      state.permissions.delete(localId)
      changed = true
    }
  }

  for (const agentId of snapshotAgentIds) {
    const agent = state.agents.get(agentId)
    if (!agent) continue
    const previousStatus = agent.status
    updateAgentAfterInterruptChange(agent, false, false)
    if (agent.status !== previousStatus) changed = true
  }

  if (changed) emit({ agents: true, permissions: true })
}

// ── Helpers ──

/** How long (ms) after a user response we ignore stale blocked-status events.
 *  This prevents SSE events that were in-flight before the server processed
 *  the reply from flipping the agent back to needs_input / needs_approval. */
const OPTIMISTIC_GUARD_MS = 5_000

function isWithinOptimisticGuard(agent: LiveAgent): boolean {
  return agent.respondedAt !== undefined && Date.now() - agent.respondedAt < OPTIMISTIC_GUARD_MS
}

function findAgentBySession(sessionId: string): LiveAgent | undefined {
  for (const agent of state.agents.values()) {
    if (agent.sessionId === sessionId) return agent
  }
  return undefined
}

function findAgentByRuntime(runtimeId: string): LiveAgent | undefined {
  for (const agent of state.agents.values()) {
    if (agent.runtimeId === runtimeId) return agent
  }
  return undefined
}

/** Tool states that mean the tool has finished and will emit no further
 *  activity. Anything else (including unset) is treated as still running. */
const TERMINAL_TOOL_STATES = new Set(['completed', 'error', 'failed'])
const STALLED_RESPONSE_TIMEOUT_MS = 5 * 60_000
const STALLED_APPLY_PATCH_TIMEOUT_MS = 60_000
const STALLED_RESPONSE_RESUME_PROMPT = 'Your previous response stalled without producing output. Continue from the exact point where you stopped, preserving the existing work and context.'
const RETRYABLE_API_ERROR_RESUME_PROMPT = 'Your previous response ended after a retryable API error. Continue from the exact point where you stopped, preserving the existing work and context.'

/** Find the parent agent for a sub-agent's child sessionId, or undefined if
 *  no mapping is known. */
function findAgentByChildSession(sessionId: string): LiveAgent | undefined {
  const agentId = childSessionToAgent.get(sessionId)
  if (!agentId) return undefined
  return state.agents.get(agentId)
}

function associateKnownChildren(parentSessionId: string): void {
  const taskParts = (state.messages.get(parentSessionId) ?? [])
    .flatMap((message) => message.parts)
    .filter((part) => part.type === 'tool' && isSubagentTool(part.toolName))
  if (taskParts.length === 0) return
  associateChildSessions(taskParts, [...childSessions.values()], parentSessionId)
}

function isJobInfo(value: unknown): value is JobInfo {
  const job = openCodeEventFields(value)
  const time = openCodeEventFields(job?.time)
  if (!job || !openCodeEventId(job.id) || !openCodeEventId(job.sessionID)
    || typeof job.status !== 'string' || !['running', 'completed', 'error', 'cancelled'].includes(job.status)
    || (job.title !== undefined && typeof job.title !== 'string')
    || typeof time?.started !== 'number'
    || (time.completed !== undefined && typeof time.completed !== 'number')) return false
  switch (job.kind) {
    case 'shell':
      return !!openCodeEventId(job.shellID) && typeof job.command === 'string'
    case 'subagent':
      return !!openCodeEventId(job.childSessionID) && typeof job.agent === 'string' && typeof job.description === 'string'
    case 'image':
      return typeof job.path === 'string' && typeof job.model === 'string'
    case 'video':
      return typeof job.path === 'string'
    case 'codemode':
      return true
    default:
      return false
  }
}

function sameV2Activity(left: unknown, right: unknown): boolean {
  return left === right || (typeof left === 'object' && typeof right === 'object'
    && JSON.stringify(left) === JSON.stringify(right))
}

function updateV2Activity<T>(
  runtimes: Map<string, V2Activity<T>>, runtimeId: string, id: string, item: T | undefined
): boolean {
  const activity = runtimes.get(runtimeId) ?? {
    active: new Map<string, T>(),
    eventRevisions: new Map<string, number>(),
    snapshotRevision: 0
  }
  const changed = !sameV2Activity(activity.active.get(id), item)
  if (item === undefined) activity.active.delete(id)
  else activity.active.set(id, item)
  activity.eventRevisions.set(id, ++v2StatusRevision)
  runtimes.set(runtimeId, activity)
  return changed
}

function updateV2SessionActivity(runtimeId: string, sessionId: string, running: boolean): void {
  const changed = updateV2Activity(v2SessionActivity, runtimeId, sessionId, running ? sessionId : undefined)
  if (changed && findAgentByChildSession(sessionId)) {
    bumpParentActivityForChildSession(sessionId)
    emit({ agents: true, messages: true })
  }
}

function applyV2ActivitySnapshot<T>(
  runtimes: Map<string, V2Activity<T>>, runtimeId: string, items: T[], getId: (item: T) => string, revision: number
): boolean {
  const previous = runtimes.get(runtimeId)
  if (previous && previous.snapshotRevision >= revision) return false

  const active = new Map(items.map((item) => [getId(item), item]))
  const eventRevisions = previous?.eventRevisions ?? new Map<string, number>()
  // Keep events received while the snapshot request was in flight
  for (const [id, eventRevision] of eventRevisions) {
    if (eventRevision < revision) {
      eventRevisions.delete(id)
    } else {
      const item = previous?.active.get(id)
      if (item === undefined) active.delete(id)
      else active.set(id, item)
    }
  }
  runtimes.set(runtimeId, { active, eventRevisions, snapshotRevision: revision })
  return active.size !== (previous?.active.size ?? 0)
    || [...active].some(([id, item]) => !sameV2Activity(previous?.active.get(id), item))
}

function applyV2ActivitySnapshots(statuses: AgentStatusesPayload, revision: number): boolean {
  let changed = false
  for (const { agentId, runtimeId, activeSessionIds, runningJobs } of Object.values(statuses)) {
    if (!runtimeId || state.agents.get(agentId)?.runtimeId !== runtimeId) continue
    if (activeSessionIds && applyV2ActivitySnapshot(v2SessionActivity, runtimeId, activeSessionIds, (id) => id, revision)) {
      changed = true
    }
    if (runningJobs && applyV2ActivitySnapshot(v2JobActivity, runtimeId, runningJobs, ({ id }) => id, revision)) {
      changed = true
    }
  }
  return changed
}

async function refetchV2Activity(runtimeId: string): Promise<void> {
  const revision = ++v2StatusRevision
  const result = await window.api.getStatuses(runtimeId).catch(() => undefined)
  if (result?.ok && result.data && applyV2ActivitySnapshots(result.data, revision)) {
    emit({ agents: true, messages: true })
  }
}

function collectV2Activity(): {
  runningSubagentSessions: ReadonlySet<string>
  backgroundJobsByAgent: ReadonlyMap<string, JobInfo[]>
} {
  const runningSubagentSessions = new Set<string>()
  const backgroundJobsByAgent = new Map<string, JobInfo[]>()
  const markChildActivity = (sessionId: string, rootSessionId: string) => {
    runningSubagentSessions.add(rootSessionId)
    let id: string | undefined = sessionId
    while (id && !runningSubagentSessions.has(id)) {
      runningSubagentSessions.add(id)
      id = childSessions.get(id)?.parentID
    }
  }
  for (const [runtimeId, { active }] of v2SessionActivity) {
    for (const childId of active.keys()) {
      const owner = findAgentByChildSession(childId)
      if (owner?.runtimeId !== runtimeId || owner.runtimeMajor !== 2 || owner.status === 'disconnected') continue
      markChildActivity(childId, owner.sessionId)
    }
  }
  for (const [runtimeId, { active }] of v2JobActivity) {
    const activeSessions = v2SessionActivity.get(runtimeId)?.active
    for (const job of active.values()) {
      if (job.kind === 'subagent' && !activeSessions?.has(job.childSessionID)) continue
      const owner = findAgentBySession(job.sessionID) ?? findAgentByChildSession(job.sessionID)
      if (owner?.runtimeId !== runtimeId || owner.runtimeMajor !== 2 || owner.status === 'disconnected') continue
      const jobs = backgroundJobsByAgent.get(owner.id) ?? []
      jobs.push(job)
      backgroundJobsByAgent.set(owner.id, jobs)
      if (job.sessionID !== owner.sessionId) markChildActivity(job.sessionID, owner.sessionId)
      if (job.kind === 'subagent') runningSubagentSessions.add(job.childSessionID)
    }
  }
  return { runningSubagentSessions, backgroundJobsByAgent }
}

/** Bump lastActivityAt on the parent agent of a sub-agent's child session.
 *  No-op when `sessionId` doesn't belong to a known sub-agent. Used as a
 *  heartbeat so the stalled-watchdog doesn't fire while a task tool runs. */
function bumpParentActivityForChildSession(sessionId: string): void {
  const parent = findAgentByChildSession(sessionId)
  if (!parent) return
  const now = Date.now()
  parent.lastActivityAt = now
  setChildSessionActivity(sessionId, now)
}

function setChildSessionActivity(sessionId: string, updatedAt: number): void {
  const visited = new Set<string>()
  let currentId: string | undefined = sessionId
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId)
    const info = childSessions.get(currentId)
    if (!info) return
    info.updatedAt = Math.max(info.updatedAt ?? 0, updatedAt)
    currentId = info.parentID
  }
}

/** Returns true when any tool part in the agent's transcript has not reached a
 *  terminal state — i.e. a tool call is still running.
 *
 *  This covers two cases the stalled-watchdog must not flag:
 *   1. A `task` sub-agent (high-reasoning runs go silent for minutes, and the
 *      child sessionId metadata can lag, so a childSessionId-only check misses
 *      the early window).
 *   2. Any other long-running tool (e.g. a slow bash command) where the parent
 *      session is legitimately waiting and emits no activity.
 *
 *  When a tool is in flight the model isn't hanging — it's blocked on the tool —
 *  so the "provider overloaded" watchdog does not apply. */
function getStalledResponseTimeout(
  messages: readonly LiveMessage[] | undefined,
  now: number,
  getChildActivityAt?: (sessionId: string) => number | undefined
): number | undefined {
  const latestMessage = getActiveAssistantMessage(messages)
  if (!latestMessage) return STALLED_RESPONSE_TIMEOUT_MS
  let timeout = STALLED_RESPONSE_TIMEOUT_MS
  for (const part of latestMessage.parts) {
    if (part.type !== 'tool') continue
    if (TERMINAL_TOOL_STATES.has(part.toolState ?? '')) continue
    if (part.toolName === 'apply_patch') {
      timeout = STALLED_APPLY_PATCH_TIMEOUT_MS
      continue
    }
    if (isSubagentTool(part.toolName) && part.childSessionId) {
      const childActivityAt = getChildActivityAt?.(part.childSessionId)
      if (childActivityAt !== undefined && now - childActivityAt >= STALLED_RESPONSE_TIMEOUT_MS) continue
    }
    return undefined
  }
  return timeout
}

export function isStalledResponse(
  agent: Pick<LiveAgent, 'status' | 'lastActivityAt' | 'retry'>,
  messages: readonly LiveMessage[] | undefined,
  now: number,
  getChildActivityAt?: (sessionId: string) => number | undefined
): boolean {
  const timeout = getStalledResponseTimeout(messages, now, getChildActivityAt)
  return agent.status === 'running'
    && agent.lastActivityAt > 0
    && timeout !== undefined
    && now - Math.max(agent.lastActivityAt, agent.retry?.next ?? 0) >= timeout
}

export function isRetryableApiError(
  agent: Pick<LiveAgent, 'status' | 'lastError'>
): boolean {
  return (agent.status === 'idle' || agent.status === 'errored')
    && isRetryableApiErrorData(agent.lastError)
}

function isRetryableApiErrorData(error: LiveAgentError | undefined): boolean {
  const data = error?.data
  return error?.name === 'APIError'
    && typeof data === 'object'
    && data !== null
    && (data as Record<string, unknown>).isRetryable === true
}

export function shouldAutoRecoverStalledResponse(
  autoRecoverEnabled: boolean,
  recoveryStarted: boolean,
  lastPromptWasRecovery = false
): boolean {
  return autoRecoverEnabled && !recoveryStarted && !lastPromptWasRecovery
}

export function wasStallRecoveryLastPrompt(messages: readonly LiveMessage[] | undefined): boolean {
  let latestUserMessage: LiveMessage | undefined
  for (const message of messages ?? []) {
    if (message.role !== 'user') continue
    if (!latestUserMessage || message.createdAt > latestUserMessage.createdAt) latestUserMessage = message
  }
  return latestUserMessage?.parts.some(
    (part) => part.type === 'text' && (
      part.text === STALLED_RESPONSE_RESUME_PROMPT || part.text === RETRYABLE_API_ERROR_RESUME_PROMPT
    )
  ) ?? false
}

function clearStalledRecoveryAttempt(agentId: string): void {
  if (
    stalledRecoveryStates.get(agentId) === 'attempted'
    && !isRetryableApiErrorData(state.agents.get(agentId)?.lastError)
  ) stalledRecoveryStates.delete(agentId)
}

function markStalledResponse(
  agent: LiveAgent,
  now: number,
  recovery: 'disabled' | 'attempted' | 'failed'
): void {
  const messages = {
    disabled: 'The agent stopped producing updates. Automatic recovery is off; try again or switch models.',
    attempted: 'The agent stopped producing updates after automatic recovery; try again or switch models.',
    failed: 'Automatic recovery failed after the agent stopped producing updates. Try again or switch models.'
  }
  agent.lastError ??= {
    name: 'StalledResponse',
    message: messages[recovery],
    sessionId: agent.sessionId,
    occurredAt: now
  }
  notifyIfNeeded(agent, 'needs_input')
  agent.status = 'needs_input'
  agent.blockedSince = agent.blockedSince ?? now
  agent.inputReason = 'error'
}

async function autoRecoverStalledAgent(agentId: string, recoverIdleSession = false): Promise<boolean> {
  const agent = state.agents.get(agentId)
  const recoverableStatus = recoverIdleSession
    ? agent?.status === 'idle' || agent?.status === 'errored'
    : agent?.status === 'running'
  if (!window.api || !agent || !recoverableStatus) return false
  const sessionId = agent.sessionId
  const observedLastActivityAt = agent.lastActivityAt

  agent.status = 'stopping'
  agent.lastActivityAt = Date.now()
  emit({ agents: true })

  const result = await window.api.recoverStalledAgent(
    agentId,
    recoverIdleSession ? RETRYABLE_API_ERROR_RESUME_PROMPT : STALLED_RESPONSE_RESUME_PROMPT,
    observedLastActivityAt,
    recoverIdleSession
  )
  const current = state.agents.get(agentId)
  if (current?.sessionId !== sessionId) return true
  if (!result.ok || result.data === 'timeout') return false

  if ((result.data === 'recovered' || result.data === 'superseded') && current.status === 'stopping') {
    current.status = 'running'
    current.lastActivityAt = Date.now()
    updateAgentAfterInterruptChange(current, false, false)
    emit({ agents: true })
  }

  if (result.data === 'blocked') {
    current.status = 'running'
    const [questions, permissions] = await Promise.all([
      window.api.listQuestions(),
      window.api.listPermissions()
    ])
    if (questions.ok && questions.data) reconcileQuestions(questions.data as PendingQuestionSnapshot[])
    if (permissions.ok && permissions.data) reconcilePermissions(permissions.data as PendingPermissionSnapshot[])
    if (current.status === 'running') {
      current.status = 'needs_input'
      current.blockedSince = Date.now()
      current.inputReason = 'question'
      emit({ agents: true })
    }
  }

  if (result.data === 'idle' || result.data === 'completed' || result.data === 'errored') {
    notifyIfNeeded(current, result.data)
    current.status = result.data
    current.lastActivityAt = Date.now()
    current.blockedSince = undefined
    current.respondedAt = undefined
    current.inputReason = undefined
    emit({ agents: true })
  }

  return result.data !== undefined
}

function registerChildSession(childSessionId: string, ownerId: string, parentSessionId: string): void {
  childSessionToAgent.set(childSessionId, ownerId)
  if (!childSessions.has(childSessionId)) childSessions.set(childSessionId, { id: childSessionId, parentID: parentSessionId })
}

/** Remove all child sessions registered to `agentId`. Called on agent removal
 *  and on session reset. */
function clearChildSessionsForAgent(agentId: string): void {
  for (const [childSessionId, parentId] of childSessionToAgent.entries()) {
    if (parentId !== agentId) continue
    childSessionToAgent.delete(childSessionId)
    childSessions.delete(childSessionId)
    state.messages.delete(childSessionId)
    state.todos.delete(childSessionId)
    todoEventRevisions.delete(childSessionId)
    todoFetchGenerations.delete(childSessionId)
    state.eventLog.delete(childSessionId)
  }
}

/**
 * Pick the most likely target agent for a runtime-scoped event (e.g. a TUI
 * toast) when multiple agents share the runtime. Prefers agents that look
 * actively engaged: compacting, then running, then any. Returns undefined
 * only when the runtime has no agents attached.
 */
function pickToastTargetAgent(runtimeId: string): LiveAgent | undefined {
  let compacting: LiveAgent | undefined
  let busy: LiveAgent | undefined
  let fallback: LiveAgent | undefined
  for (const agent of state.agents.values()) {
    if (agent.runtimeId !== runtimeId) continue
    if (agent.compacting) { compacting = compacting ?? agent; continue }
    if (agent.status === 'running') { busy = busy ?? agent; continue }
    fallback = fallback ?? agent
  }
  return compacting ?? busy ?? fallback
}

/**
 * Check whether an agent has pending questions or permissions in the store.
 * Used to prevent session.status events from clobbering blocked states
 * when the server sends a 'busy' status while questions/permissions are still pending.
 */
function agentHasPendingInterrupts(agentId: string): boolean {
  for (const question of state.questions.values()) {
    if (question.agentId === agentId) return true
  }
  for (const permission of state.permissions.values()) {
    if (permission.agentId === agentId) return true
  }
  return false
}

function updateAgentAfterInterruptChange(
  agent: LiveAgent,
  notify = false,
  markResponded = true
): void {
  if (agent.status === 'stopping') return
  const pendingStatus = getPendingInterruptStatus(agent.id, state.permissions.values(), state.questions.values())
  if (pendingStatus) {
    if (notify) notifyIfNeeded(agent, pendingStatus)
    agent.status = pendingStatus
    agent.blockedSince = agent.blockedSince ?? Date.now()
    agent.respondedAt = undefined
    agent.inputReason = pendingStatus === 'needs_input' ? 'question' : undefined
    return
  }
  if (!markResponded && agent.status === 'needs_input' && agent.inputReason === 'error') return
  if (!markResponded && agent.status !== 'needs_input' && agent.status !== 'needs_approval') return
  agent.status = 'running'
  agent.blockedSince = undefined
  agent.respondedAt = markResponded ? Date.now() : undefined
  agent.inputReason = undefined
}

function removeChildSessionTree(sessionId: string): void {
  const owner = findAgentByChildSession(sessionId)
  const removedIds = collectSessionSubtreeIds(childSessions.values(), sessionId)

  for (const removedId of removedIds) {
    childSessionToAgent.delete(removedId)
    childSessions.delete(removedId)
    state.messages.delete(removedId)
    state.todos.delete(removedId)
    todoEventRevisions.delete(removedId)
    todoFetchGenerations.delete(removedId)
    state.eventLog.delete(removedId)
    for (const [questionId, question] of state.questions) {
      if (question.sessionId === removedId) state.questions.delete(questionId)
    }
    for (const [permissionId, permission] of state.permissions) {
      if (permission.sessionId === removedId) state.permissions.delete(permissionId)
    }
  }

  for (const messages of state.messages.values()) {
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.childSessionId && removedIds.has(part.childSessionId)) {
          part.childSessionId = undefined
        }
      }
    }
  }

  if (owner && (owner.status === 'needs_input' || owner.status === 'needs_approval')) {
    updateAgentAfterInterruptChange(owner, false, false)
    owner.lastActivityAt = Date.now()
  }
  emit({ agents: true, messages: true, todos: true, questions: true, permissions: true })
}

/**
 * Optimistically mark the agent as running and update its task summary.
 * Shared by sendMessage and dispatchPendingMessage to avoid duplication.
 */
function applyOptimisticSendState(
  agentId: string,
  agent: LiveAgent,
  text: string,
  taskSummaryOverride?: string,
  attachments?: MessageAttachment[]
): void {
  const trimmedText = text.trim()
  if (!trimmedText && !attachments?.length) return

  if (taskSummaryOverride) {
    agent.taskSummary = taskSummaryOverride.slice(0, 120)
    taskSummaryLocked.add(agentId)
    if (taskSummaryOverride === 'Create PR') {
      prExtractEnabled.add(agentId)
    }
  } else if (trimmedText) {
    agent.taskSummary = trimmedText.slice(0, 120)
    taskSummaryLocked.delete(agentId)
  }
  agent.status = 'running'
  agent.lastActivityAt = Date.now()
  agent.blockedSince = undefined
  agent.respondedAt = Date.now()
  agent.inputReason = undefined

  injectOptimisticUserMessage(
    agent.sessionId,
    text,
    getPendingTurnModel(agent.configuredModelPath, undefined, agent.modelOverridePath),
    attachments
  )
  persistAgentMeta(agentId, { taskSummary: agent.taskSummary, persistedStatus: 'running' })
}

/**
 * Dispatch a message that was queued while the agent was stopping.
 * Called when an agent transitions out of 'stopping' (idle/completed).
 */
function dispatchPendingMessage(agentId: string): void {
  const pending = pendingMessages.get(agentId)
  if (!pending) return
  pendingMessages.delete(agentId)

  const agent = state.agents.get(agentId)
  if (!agent || !window.api) return

  const { text, agentConfig, attachments, taskSummaryOverride } = pending

  applyOptimisticSendState(agentId, agent, text, taskSummaryOverride, attachments)

  for (const [qId, q] of state.questions) {
    if (q.agentId === agentId) {
      state.questions.delete(qId)
    }
  }

  emit({ agents: true, messages: true, questions: true })

  void window.api.sendMessage(agentId, text, agentConfig, attachments).then((result) => {
    if (result && !result.ok) {
      prExtractEnabled.delete(agentId)
      const agentAfter = state.agents.get(agentId)
      if (agentAfter && agentAfter.status === 'running') {
        agentAfter.status = 'idle'
        agentAfter.blockedSince = undefined
        agentAfter.respondedAt = undefined
        agentAfter.lastActivityAt = Date.now()
      }
      emit({ agents: true })
    }
  })
}

/**
 * Resolve once an agent transitions to a non-busy status (idle, errored,
 * completed) or the timeout elapses. Polls the in-memory store rather than
 * subscribing to events so callers don't have to deal with subscription
 * lifecycles. The store state is updated synchronously by processEvent, so
 * a short poll interval is sufficient.
 */
function waitForAgentSettled(agentId: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now()
    const poll = () => {
      const agent = state.agents.get(agentId)
      if (!agent) return resolve()
      const isSettled = agent.status === 'idle' || agent.status === 'errored' || agent.status === 'completed'
      if (isSettled) return resolve()
      if (Date.now() - start >= timeoutMs) {
        console.warn('[waitForAgentSettled] timed out', { agentId, lastStatus: agent.status })
        return resolve()
      }
      setTimeout(poll, 100)
    }
    poll()
  })
}

function restoreTaskSummaryFromHistory(agent: LiveAgent, history: HistoricalSessionMessage[]): boolean {
  if (taskSummaryLocked.has(agent.id) ||
    (agent.taskSummary !== 'Waiting for prompt...' && agent.taskSummary !== 'Fresh session - waiting for prompt...')) return false

  for (let index = history.length - 1; index >= 0; index--) {
    const entry = history[index]
    if (entry?.info?.role !== 'user' || entry.info.sessionID !== agent.sessionId || !Array.isArray(entry.parts)) continue
    const text = entry.parts.find((part) => part?.type === 'text' && !part.synthetic && !part.ignored && part.text?.trim())?.text?.trim()
    if (!text) continue
    agent.taskSummary = text.slice(0, 120)
    persistAgentMeta(agent.id, { taskSummary: agent.taskSummary })
    return true
  }
  return false
}

function hydrateSessionMessages(agentId: string, options: HistoryReadOptions = {}): Promise<boolean | undefined> {
  const agent = getMutableAgent(agentId)
  if (!agent || !window.api) return Promise.resolve(undefined)
  const { sessionId, runtimeMajor } = agent

  const pending = historyReads.get(sessionId)
  if (pending) {
    if (options.limit === undefined) pending.limit = undefined
    if (!options.transcriptOnly) pending.transcriptOnly = false
    return pending.promise
  }

  const read: HistoryRead = {
    ...options,
    promise: Promise.resolve().then(async () => {
      const result = await window.api.getMessages(agentId).catch(() => undefined)
      const current = state.agents.get(agentId)
      if (historyReads.get(sessionId) !== read || current?.sessionId !== sessionId) return
      if ((current.runtimeMajor ?? 1) !== (runtimeMajor ?? 1)) return
      if (!result?.ok || !Array.isArray(result.data)) return false
      if (result.data.length > 0) {
        const summaryRestored = restoreTaskSummaryFromHistory(current, result.data)
        hydrateHistoricalMessages(result.data, read)
        emit({ agents: !read.transcriptOnly || summaryRestored, messages: true })
      }
      return true
    }).finally(() => {
      if (historyReads.get(sessionId) === read) historyReads.delete(sessionId)
    })
  }
  historyReads.set(sessionId, read)
  return read.promise
}

async function refetchSessionMessages(agentId: string): Promise<void> {
  if (await hydrateSessionMessages(agentId) === undefined) return
  await refetchChildSessions(agentId)
  emit({ messages: true })
}

function mapSessionStatus(statusType: string): AgentStatus {
  switch (statusType) {
    case 'busy': return 'running'
    case 'idle': return 'idle'
    case 'retry': return 'running'
    case 'completed': return 'completed'
    case 'error': return 'errored'
    case 'waiting': return 'needs_input'
    default: return 'running'
  }
}

export function formatModelName(modelId: string): string {
  // Claude models: "claude-sonnet-4-20250514" -> "sonnet-4", "claude-opus-4-5-20250630" -> "opus-4.5"
  const claudeMatch = modelId.match(/(sonnet|opus|haiku)-(\d+)(?:-(\d+))?/)
  if (claudeMatch) {
    const [, family, major, minor] = claudeMatch
    // Skip date-like minor segments (6+ digits = date suffix, not a version)
    if (minor && minor.length < 6) {
      return `${family}-${major}.${minor}`
    }
    return `${family}-${major}`
  }

  // GPT models: "gpt-4-turbo", "gpt-4o" -> "gpt-4-turbo", "gpt-4o"
  const gptMatch = modelId.match(/gpt-[\w.-]+/)
  if (gptMatch) return gptMatch[0]

  // OpenAI o-series: "o1-preview", "o1-mini", "o3" -> "o1-preview", etc.
  const oSeriesMatch = modelId.match(/\bo\d[\w-]*/)
  if (oSeriesMatch) return oSeriesMatch[0]

  // Gemini models: "gemini-1.5-pro" -> "gemini-1.5-pro"
  const geminiMatch = modelId.match(/gemini-[\w.-]+/)
  if (geminiMatch) return geminiMatch[0]

  // Truncate long names
  return modelId.length > 16 ? modelId.slice(0, 16) : modelId
}

export function applyConfiguredModel(
  agent: Pick<LiveAgent, 'model' | 'configuredModel' | 'configuredModelPath' | 'rawModelId'>,
  modelPath: string
): void {
  const formatted = formatModelName(modelPath)
  agent.configuredModel = formatted
  agent.configuredModelPath = modelPath
  if (!agent.rawModelId) agent.model = formatted
}

export function getAgentModelState(
  existingAgent: Pick<LiveAgent, 'model' | 'rawModelId'> | undefined,
  configuredModel?: string
): Pick<LiveAgent, 'model' | 'rawModelId'> {
  return {
    model: existingAgent?.model ?? configuredModel ?? UNRESOLVED_MODEL_LABEL,
    rawModelId: existingAgent?.rawModelId
  }
}

export function applyObservedModel(
  agent: Pick<LiveAgent, 'model' | 'rawModelId'>,
  modelId: string
): void {
  agent.model = formatModelName(modelId)
  agent.rawModelId = modelId
}

function applyAgentModelChange(agent: LiveAgent, payload: AgentModelChangedPayload): void {
  const { modelOverride } = payload
  const modelPath = modelOverride.providerID
    ? `${modelOverride.providerID}/${modelOverride.modelID}`
    : modelOverride.modelID
  applyConfiguredModel(agent, modelPath)
  agent.modelOverridePath = modelPath
  agent.configuredVariant = payload.variantOverride
  refreshEffectiveVariant(agent)
}

// ── Tool Call Extraction ──

interface ToolCallInfo {
  partId: string
  toolName: string
  toolState?: string
  text?: string
}

function extractToolCallsFromMessages(messages: LiveMessage[]): ToolCallInfo[] {
  const toolCalls: ToolCallInfo[] = []
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'tool' && part.toolName) {
        toolCalls.push({
          partId: part.id,
          toolName: part.toolName,
          toolState: part.toolState,
          text: part.text
        })
      }
    }
  }
  return toolCalls
}

// ── Public Hook ──

export function useAgentStore(selectedAgentId: string | null = null) {
  const storeState = useSyncExternalStore(subscribe, getSnapshot)

  // Set up event listeners on mount.
  // No ref guard — React StrictMode unmounts+remounts in dev, so the
  // cleanup from the first mount removes the listeners. We must
  // re-register on the second mount.
  useEffect(() => {
    if (!window.api) return

    let cancelled = false

    const initializeAgents = async (): Promise<void> => {
      const revision = ++v2StatusRevision
      const [agentsResult, statusesResult] = await Promise.all([
        window.api.listAgents(),
        window.api.getStatuses()
      ])

      if (cancelled) return

      let shouldEmit = false

      if (agentsResult.ok && agentsResult.data) {
        // Legacy: old versions stored label values in persistedStatus.
        // Map them to labelIds for backward compatibility during migration.
        const LEGACY_PERSISTED_TO_LABEL: Record<string, string> = {
          in_review: 'in_review', blocked: 'blocked', done: 'done', draft: 'draft',
          completed_manual: 'done', blocked_manual: 'blocked'
        }
        // Don't trust 'running' across restarts — the session was interrupted,
        // so default to idle until the server confirms otherwise.
        const PERSISTED_TO_STATUS: Record<string, AgentStatus> = {
          idle: 'idle',
          running: 'idle',
          completed: 'completed',
          errored: 'errored'
        }

        for (const agent of agentsResult.data) {
          let restoredStatus: AgentStatus = (agent.persistedStatus && PERSISTED_TO_STATUS[agent.persistedStatus]) || 'idle'
          if (!agent.runtimeId && restoredStatus !== 'completed' && restoredStatus !== 'errored') {
            restoredStatus = 'disconnected'
          }
          const current = state.agents.get(agent.id)
          const sameV2Session = agent.runtimeMajor === 2
            && current?.sessionId === agent.sessionId && current.runtimeId === agent.runtimeId
          upsertAgent(agent, sameV2Session ? undefined : restoredStatus)
          const liveAgent = state.agents.get(agent.id)
          if (liveAgent) {
            // Prefer labelIds; fall back to legacy labelId; fall back to legacy persistedStatus mapping
            if (agent.labelIds) {
              liveAgent.labelIds = agent.labelIds
            } else if (agent.labelId) {
              liveAgent.labelIds = [agent.labelId]
            } else {
              const legacyLabel = agent.persistedStatus && LEGACY_PERSISTED_TO_LABEL[agent.persistedStatus]
              liveAgent.labelIds = legacyLabel ? [legacyLabel] : []
            }
          }
          shouldEmit = true
        }

        const hydrationResults = await Promise.all(
          agentsResult.data.map(async (agent) => {
            const [, todosChanged, children, config, providers] = await Promise.all([
              hydrateSessionMessages(agent.id),
              refetchTodos(agent.id),
              window.api.getChildSessions(agent.id),
              window.api.getConfig(agent.id),
              window.api.getProviders(agent.id)
            ])
            return { agentId: agent.id, todosChanged, children, config, providers }
          })
        )

        if (cancelled) return

        for (const { agentId, todosChanged, children, config, providers } of hydrationResults) {
          if (providers.ok && providers.data) {
            providerDataByAgent.set(agentId, providers.data as ProviderData)
          }
          if (todosChanged) shouldEmit = true
          if (children.ok) {
            applyChildSessionHydration(children.data, agentId)
            shouldEmit = true
          }
          const liveAgent = state.agents.get(agentId)
          const configModel = config.ok && config.data
            ? (config.data as { model?: string }).model
            : undefined
          if (liveAgent) {
            if (!liveAgent.configuredModelPath && configModel) {
              applyConfiguredModel(liveAgent, configModel)
            }
            refreshEffectiveVariant(liveAgent)
            shouldEmit = true
          }
        }
      }

      if (statusesResult.ok && statusesResult.data) {
        applyV2ActivitySnapshots(statusesResult.data, revision)
        applyStatuses(statusesResult.data, revision)
        shouldEmit = true
      }

      if (shouldEmit) emit({ agents: true, messages: true, todos: true })

      // Fetch pending questions for agents that are in needs_input state
      try {
        const questionsResult = await window.api.listQuestions()
        if (!cancelled && questionsResult.ok && questionsResult.data) {
          for (const entry of questionsResult.data as PendingQuestionSnapshot[]) {
            for (const q of entry.questions) {
              state.questions.set(q.id, {
                id: q.id,
                agentId: entry.agentId,
                sessionId: q.sessionID,
                questions: q.questions,
                createdAt: Date.now()
              })
            }
            const agent = state.agents.get(entry.agentId)
            if (agent) updateAgentAfterInterruptChange(agent, false, false)
          }
          emit({ agents: true, questions: true })
        }
      } catch {
        // Questions API may not be available on older servers
      }

      // Fetch pending permissions for agents that are in needs_approval state
      try {
        const permissionsResult = await window.api.listPermissions()
        if (!cancelled && permissionsResult.ok && permissionsResult.data) {
          for (const entry of permissionsResult.data as PendingPermissionSnapshot[]) {
            for (const perm of entry.permissions) {
              const permType = perm.permission ?? 'unknown'
              const title = perm.patterns?.length
                ? `${permType}: ${perm.patterns.join(', ')}`
                : permType

              state.permissions.set(perm.id, {
                id: perm.id,
                agentId: entry.agentId,
                sessionId: perm.sessionID,
                type: permType,
                title,
                pattern: perm.patterns,
                createdAt: Date.now()
              })
            }
            const agent = state.agents.get(entry.agentId)
            if (agent) updateAgentAfterInterruptChange(agent, false, false)
          }
          emit({ agents: true, permissions: true })
        }
      } catch {
        // Permissions API may not be available on older servers
      }

    }

    const cleanups = [
      window.api.onEvent(processEvent),
      window.api.onAgentLaunched(handleAgentLaunched),
      window.api.onAgentLabelsUpdated((payload) => {
        const agent = state.agents.get(payload.id)
        if (!agent || agent.sessionId !== payload.sessionId) return
        agent.labelIds = payload.labelIds
        emit({ agents: true })
      }),
      window.api.onAgentModelChanged((payload) => {
        const agent = state.agents.get(payload.id)
        if (!agent) {
          pendingModelChanges.set(payload.id, payload)
          return
        }
        applyAgentModelChange(agent, payload)
        emit({ agents: true })
      }),
      window.api.onAgentPrUrlUpdated((payload) => {
        if (applyAgentPrUrlUpdate(state.agents, pendingPrUrlUpdates, payload)) emit({ agents: true })
      }),
      window.api.onSessionReset(handleSessionReset),
      window.api.onExternalAttached((data) => {
        const { agentId } = data
        if (!agentId) return
        recentlyAttachedAgents.add(agentId)
        emit({ agents: true })
        setTimeout(() => {
          recentlyAttachedAgents.delete(agentId)
          emit({ agents: true })
        }, RECENTLY_ATTACHED_TTL_MS)
      }),
      window.api.onEventError((data) => {
        console.error(`[EventError] Runtime ${data.runtimeId}: ${data.error}`)
        state.healthy = false
        emit({ agents: true })
      }),
      window.api.onEventReconnected((data) => {
        const agents = [...state.agents.values()]
          .filter((agent) => agent.runtimeId === data.runtimeId)
        void Promise.all(agents.map(({ id }) => refetchTodos(id))).then((changes) => {
          if (!cancelled && changes.some(Boolean)) emit({ todos: true })
        })
        const v2Agents = agents.filter(({ runtimeMajor }) => runtimeMajor === 2)
        if (v2Agents.length > 0) {
          void refetchV2Activity(data.runtimeId)
          void Promise.all(v2Agents.map(({ id }) => refetchChildSessions(id))).then(() => {
            if (!cancelled) emit({ messages: true })
          })
        }
      }),
      window.api.onEventReconnectFailed((data) => {
        // EventBridge gave up reconnecting to this runtime. This is the
        // real "agent is disconnected" signal — server.instance.disposed
        // alone is not, because it fires during normal lifecycle and the
        // bridge reconnects automatically.
        console.error(`[EventReconnectFailed] Runtime ${data.runtimeId} after ${data.attempts} attempts: ${data.error}`)
        for (const agent of state.agents.values()) {
          if (agent.runtimeId !== data.runtimeId) continue
          if (agent.status === 'completed' || agent.status === 'errored') continue
          agent.status = 'disconnected'
          agent.lastActivityAt = Date.now()
          agent.blockedSince = undefined
          agent.respondedAt = undefined
        }
        state.healthy = false
        emit({ agents: true })
      }),
      window.api.onAgentsRestored(async () => {
        await initializeAgents()
        if (!cancelled && state.initializing) {
          state.initializing = false
          emit({ agents: true })
        }
      }),
      window.api.onRuntimeStopped(({ id }) => {
        const revision = ++v2StatusRevision
        const sessionsChanged = applyV2ActivitySnapshot(v2SessionActivity, id, [], (sessionId) => sessionId, revision)
        const jobsChanged = applyV2ActivitySnapshot(v2JobActivity, id, [], (job) => job.id, revision)
        if (sessionsChanged || jobsChanged) emit({ agents: true, messages: true })
      }),
      // Runtime starts can expose new provider data; notify open model pickers
      // to refresh against the latest config instead of staying frozen at boot.
      window.api.onRuntimeStarted((runtime) => {
        invalidateProviderCache()
        void ensureProvidersLoaded()
        for (const agent of state.agents.values()) {
          if (agent.runtimeId !== runtime.id) continue
          void window.api.getProviders(agent.id).then((result) => {
            if (!result.ok || !result.data) return
            const currentAgent = state.agents.get(agent.id)
            if (!currentAgent) return
            providerDataByAgent.set(agent.id, result.data as ProviderData)
            refreshEffectiveVariant(currentAgent)
            emit({ agents: true })
          })
        }
      }),
      // Backfill contextLimit for agents whose modelID was hydrated before the
      // provider fetch completed (common on cold start).
      subscribeToContextLimits(backfillContextLimits)
    ]

    // Kick off the provider fetch so context-window limits are populated for
    // agents that will hydrate shortly. useModelOptions would do this too, but
    // only when a consumer mounts — the fleet table's Context column needs
    // the data even if the user never opens the Launch or Settings modal.
    void ensureProvidersLoaded()

    // Run initial fetch. If restoration already completed before we
    // mounted (fast startup or no persisted agents), clear initializing
    // immediately. Otherwise the onAgentsRestored listener handles it.
    const boot = async (): Promise<void> => {
      await initializeAgents()
      if (cancelled) return
      const restored = await window.api.isAgentsRestored()
      if (!cancelled && restored.ok && restored.data && state.initializing) {
        state.initializing = false
        emit({ agents: true })
      }
    }
    void boot()

    // Periodic status reconciliation: re-poll the server every 30s to correct
    // any status drift caused by missed SSE events (reconnection gaps, dropped
    // terminal events, etc.). Without this, agents can appear stuck in 'running'
    // indefinitely when the SSE stream misses a session.idle/completed/error event.
    const RECONCILE_INTERVAL_MS = 30_000
    const reconcileInterval = setInterval(async () => {
      if (cancelled || !window.api) return
      try {
        const revision = ++v2StatusRevision
        const statusesResult = await window.api.getStatuses()
        if (cancelled) return
        if (statusesResult.ok && statusesResult.data) {
          reconcileStatuses(statusesResult.data, revision)
        }

        // Also re-fetch pending questions. If a question.asked SSE event was
        // missed (reconnection gap, event ordering race), the agent would be
        // stuck in 'running' with no question card. Polling recovers from this.
        const questionsResult = await window.api.listQuestions()
        if (cancelled) return
        if (questionsResult.ok && questionsResult.data) {
          reconcileQuestions(questionsResult.data as PendingQuestionSnapshot[])
        }

        // Same for permissions — if a permission.asked SSE event was missed,
        // the agent would be stuck with no permission card in the UI.
        const permissionsResult = await window.api.listPermissions()
        if (cancelled) return
        if (permissionsResult.ok && permissionsResult.data) {
          reconcilePermissions(permissionsResult.data as PendingPermissionSnapshot[])
        }

        if (childHydrationRetryAgents.size > 0) {
          await Promise.all([...childHydrationRetryAgents].map((agentId) => refetchChildSessions(agentId)))
          if (cancelled) return
          emit({ messages: true })
        }

        // Recover one silent provider stall per run, then require user input.
        const now = Date.now()
        const autoRecoverByDefault = loadSettings().autoRecoverStalledResponses
        let changed = false
        for (const agent of state.agents.values()) {
          const stalledResponse = isStalledResponse(
            agent,
            state.messages.get(agent.sessionId),
            now,
            (sessionId) => childSessions.get(sessionId)?.updatedAt
          )
          const retryableApiError = isRetryableApiError(agent)
          if (!stalledResponse && !retryableApiError) continue

          const autoRecoverEnabled = resolveAutoRecoverStalledResponses(
            autoRecoverByDefault,
            loadAgentAutoRecoverSetting(agent.id)
          )
          const shouldRecover = shouldAutoRecoverStalledResponse(
            autoRecoverEnabled,
            stalledRecoveryStates.has(agent.id),
            wasStallRecoveryLastPrompt(state.messages.get(agent.sessionId))
          )
          if (shouldRecover) {
            const sessionId = agent.sessionId
            stalledRecoveryStates.set(agent.id, 'recovering')
            console.warn('[watchdog] auto-recovering agent', { agentId: agent.id, retryableApiError })
            void autoRecoverStalledAgent(agent.id, retryableApiError).then((recovered) => {
              const current = state.agents.get(agent.id)
              if (recovered || current?.sessionId !== sessionId || current.status !== 'stopping') return
              markStalledResponse(current, Date.now(), 'failed')
              emit({ agents: true })
            }).finally(() => {
              if (stalledRecoveryStates.get(agent.id) === 'recovering') {
                stalledRecoveryStates.set(agent.id, 'attempted')
              }
            })
            continue
          }

          markStalledResponse(agent, now, autoRecoverEnabled ? 'attempted' : 'disabled')
          changed = true
          console.warn('[watchdog] stalled agent needs user input', { agentId: agent.id })
        }
        if (changed) emit({ agents: true })
      } catch {
        // Silently ignore — next interval will retry
      }
    }, RECONCILE_INTERVAL_MS)

    return () => {
      cancelled = true
      clearInterval(reconcileInterval)
      for (const cleanup of cleanups) cleanup()
    }
  }, [])

  const selectedAgent = selectedAgentId ? storeState.agents.get(selectedAgentId) : undefined
  const selectedSessionId = selectedAgent?.pending ? undefined : selectedAgent?.sessionId
  useEffect(() => {
    if (!selectedAgentId || !selectedSessionId || !window.api) return

    let cancelled = false
    let refreshing = false
    const isCurrent = () => !cancelled && state.agents.get(selectedAgentId)?.sessionId === selectedSessionId
    const refresh = async (): Promise<void> => {
      if (refreshing || !isCurrent()) return
      refreshing = true
      try {
        if (await hydrateSessionMessages(selectedAgentId, { transcriptOnly: true }) === false && isCurrent()) {
          await new Promise((resolve) => setTimeout(resolve, 1_000))
          if (isCurrent()) await hydrateSessionMessages(selectedAgentId, { transcriptOnly: true })
        }
      } finally {
        refreshing = false
      }
    }

    window.addEventListener('focus', refresh)
    const unsubscribe = window.api.onEventReconnected(({ runtimeId }) => {
      if (state.agents.get(selectedAgentId)?.runtimeId === runtimeId) void refresh()
    })
    void refresh()

    return () => {
      cancelled = true
      window.removeEventListener('focus', refresh)
      unsubscribe()
    }
  }, [selectedAgentId, selectedSessionId])

  // Stabilize array references: only create new arrays when the underlying Map
  // contents actually change. Without this, every SSE event creates new arrays →
  // all downstream useMemo deps invalidate → the entire App tree re-renders,
  // causing typing lag in DetailDrawer.
  //
  // Deps intentionally use module-level version counters instead of storeState.
  // This works because emit() always creates a new state reference which triggers
  // useSyncExternalStore to re-render, at which point the updated counter value
  // is visible to useMemo's comparison. The callback closures capture the current
  // storeState from the render, so the data is always fresh when the memo executes.
  const agents = useMemo(
    () => Array.from(storeState.agents.values()),
    [agentsVersion]
  )
  const { runningSubagentSessions, backgroundJobsByAgent } = useMemo(collectV2Activity, [agentsVersion, messagesVersion])
  const permissions = useMemo(
    () => Array.from(storeState.permissions.values()),
    [permissionsVersion]
  )
  const questions = useMemo(
    () => Array.from(storeState.questions.values()),
    [questionsVersion]
  )

  const beginLaunch = useCallback((options: { directory: string; prompt?: string; title?: string }) => {
    return createPlaceholderAgent(options)
  }, [])

  const failLaunch = useCallback((launchId: string, message: string, unconfirmed?: boolean) => {
    return failPlaceholderAgent(launchId, message, unconfirmed)
  }, [])

  const restartLaunch = useCallback((launchId: string) => {
    const agent = state.agents.get(launchId)
    if (!agent?.pending || agent.status !== 'errored') return false
    advanceLaunch(launchId, { type: 'retried' })
    agent.status = 'starting'
    agent.taskSummary = 'Starting agent...'
    agent.lastError = undefined
    emit({ agents: true })
    return true
  }, [])

  const failInitialPrompt = useCallback((agentId: string, message: string) => {
    const agent = state.agents.get(agentId)
    if (!agent) return
    removeOptimisticUserMessages(agent.sessionId)
    agent.lastError = { name: 'InitialPromptError', message, sessionId: agent.sessionId, occurredAt: Date.now() }
    if (agent.status === 'running' || agent.status === 'idle') agent.status = 'errored'
    emit({ agents: true, messages: true })
  }, [])

  const discardLaunch = useCallback((launchId: string) => {
    discardPlaceholderAgent(launchId)
  }, [])

  const noteLaunchWorktree = useCallback((launchId: string, repoRoot: string, worktreePath: string) => {
    notePlaceholderWorktree(launchId, repoRoot, worktreePath)
  }, [])

  /**
   * Adds a launched agent the `agent:launched` broadcast never delivered — it can
   * fire before the listener is attached. Without this the placeholder sits at
   * 'starting' forever and the real agent never appears at all.
   */
  const reconcileLaunch = useCallback((payload: AgentLaunchedPayload) => {
    if (state.agents.has(payload.id)) return
    handleAgentLaunched(payload)
  }, [])

  const launchAgent = useCallback(async (directory: string, prompt?: string, title?: string, model?: string, modelVariant?: string, attachments?: MessageAttachment[], launchId?: string, runtimeMajor?: OpenCodeMajor) => {
    if (!window.api) return
    const result = await window.api.launchAgent({ directory, prompt, title, model, modelVariant, attachments, launchId, runtimeMajor })
    if (!result.ok) {
      console.error('Failed to launch agent:', result.error)
    } else if (result.data) {
      // Ensure the agent appears in the store immediately, even if the
      // IPC broadcast from main arrived before the listener was registered.
      const data = result.data as AgentLaunchedPayload
      const projectSlug = directory.split('/').pop() ?? 'project'
      if (!state.agents.has(data.id)) {
        handleAgentLaunched({
          id: data.id,
          runtimeId: data.runtimeId,
          runtimeMajor: data.runtimeMajor,
          sessionId: data.sessionId,
          directory: data.directory ?? directory,
          projectName: data.projectName ?? (directory.split('/').pop() ?? directory),
          branchName: data.branchName ?? '',
          isWorktree: data.isWorktree ?? false,
          workspaceName: data.workspaceName ?? (directory.split('/').pop() ?? directory),
          prompt: data.prompt ?? prompt ?? '',
          title: data.title ?? title ?? (prompt ? prompt.slice(0, 80) : projectSlug),
          modelOverride: data.modelOverride,
          variantOverride: data.variantOverride,
          launchId
        })
      }
    }
    return result
  }, [])

  const sendMessage = useCallback(async (agentId: string, text: string, agentConfig?: string, attachments?: MessageAttachment[], taskSummaryOverride?: string) => {
    if (!window.api) return
    // No session exists to send to yet.
    if (state.agents.get(agentId)?.pending) return
    const recoveryInProgress = stalledRecoveryStates.get(agentId) === 'recovering'
    stalledRecoveryStates.delete(agentId)

    // Queue the message if the agent is still stopping — it will be dispatched
    // automatically once the abort completes.
    const agent = state.agents.get(agentId)
    if (agent?.status === 'stopping' && !recoveryInProgress) {
      pendingMessages.set(agentId, { text, agentConfig, attachments, taskSummaryOverride })
      return { ok: true, queued: true }
    }

    // Sending a new message supersedes any stale error banner.
    if (agent?.lastError) {
      agent.lastError = undefined
    }

    const previousStatus = agent?.status
    const previousBlockedSince = agent?.blockedSince
    const previousLabelIds = agent?.labelIds ? [...agent.labelIds] : []

    if (agent) {
      applyOptimisticSendState(agentId, agent, text, taskSummaryOverride, attachments)
    }

    // Optimistically clear any pending questions for this agent
    // (sending a message is the response to a needs_input state)
    const removedQuestions: Array<[string, LiveQuestion]> = []
    for (const [qId, q] of state.questions) {
      if (q.agentId === agentId) {
        removedQuestions.push([qId, q])
        state.questions.delete(qId)
      }
    }

    emit({ agents: true, messages: true, questions: true })

    const result = await window.api.sendMessage(agentId, text, agentConfig, attachments)

    // Rollback optimistic state if the send failed
    if (result && !result.ok) {
      console.error('[sendMessage] send failed, rolling back optimistic state', { agentId, error: result.error })
      prExtractEnabled.delete(agentId)
      const agentAfter = state.agents.get(agentId)
      if (agentAfter && agentAfter.status === 'running') {
        agentAfter.status = previousStatus ?? 'idle'
        agentAfter.blockedSince = previousBlockedSince
        agentAfter.respondedAt = undefined
        agentAfter.lastActivityAt = Date.now()
        agentAfter.labelIds = previousLabelIds
      }
      for (const [qId, q] of removedQuestions) {
        state.questions.set(qId, q)
      }
      emit({ agents: true, questions: true })
    }

    return result
  }, [])

  const listCommands = useCallback(async (agentId: string) => {
    if (!window.api) return null
    const result = await window.api.listCommands(agentId)
    if (!result.ok) {
      console.error('Failed to list commands:', result.error)
      return null
    }
    return result.data as Array<{ name: string; description?: string; template: string; model?: string }> | null
  }, [])

  const listAgentConfigs = useCallback(async (agentId: string) => {
    if (!window.api) return null
    const result = await window.api.listAgentConfigs(agentId)
    if (!result.ok) {
      console.error('Failed to list agent configs:', result.error)
      return null
    }
    return result.data as Array<{ name: string; description?: string }> | null
  }, [])

  const executeCommand = useCallback(async (agentId: string, command: string, args: string, model?: string) => {
    if (!window.api) return

    const agent = state.agents.get(agentId)
    if (agent?.status === 'stopping') return
    stalledRecoveryStates.delete(agentId)

    // Show the slash command in the task summary so it's visible in the dashboard
    const previousStatus = agent?.status
    const previousSummary = agent?.taskSummary
    if (agent) {
      const cmdText = args ? `/${command} ${args}` : `/${command}`
      agent.taskSummary = cmdText.slice(0, 120)
      agent.status = 'running'
      agent.lastActivityAt = Date.now()
      agent.blockedSince = undefined
      taskSummaryLocked.add(agentId)
      injectOptimisticUserMessage(
        agent.sessionId,
        cmdText,
        getPendingTurnModel(agent.configuredModelPath, model, agent.modelOverridePath)
      )
      persistAgentMeta(agentId, { taskSummary: agent.taskSummary, persistedStatus: 'running' })
      emit({ agents: true })
    }

    const result = await window.api.executeCommand(agentId, command, args)

    if (result && !result.ok) {
      const agentAfter = state.agents.get(agentId)
      if (agentAfter) {
        agentAfter.status = previousStatus ?? 'idle'
        agentAfter.taskSummary = previousSummary ?? agentAfter.taskSummary
        agentAfter.lastActivityAt = Date.now()
        taskSummaryLocked.delete(agentId)
        emit({ agents: true })
      }
    }

    return result
  }, [])

  const prepareFreshAgent = useCallback((agentId: string, prompt?: string) => {
    const agent = state.agents.get(agentId)
    if (!agent) return
    stalledRecoveryStates.delete(agentId)

    const trimmedPrompt = prompt?.trim() ?? ''

    if (trimmedPrompt) {
      agent.taskSummary = trimmedPrompt.slice(0, 120)
      agent.name = deriveNameFromPrompt(trimmedPrompt)
      agent.autoNamed = false
      agent.status = 'running'
    } else {
      agent.taskSummary = 'Fresh session - waiting for prompt...'
      agent.name = deriveFreshAgentName(agent.projectName)
      agent.autoNamed = true
      agent.status = 'idle'
    }

    agent.lastActivityAt = Date.now()
    agent.blockedSince = undefined
    persistAgentMeta(agentId, { displayName: agent.name, taskSummary: agent.taskSummary })
    emit({ agents: true })
  }, [])

  const respondToPermission = useCallback(async (agentId: string, permissionId: string, response: 'once' | 'always' | 'reject') => {
    if (!window.api) return

    const agent = state.agents.get(agentId)
    stalledRecoveryStates.delete(agentId)
    const previousStatus = agent?.status
    const previousBlockedSince = agent?.blockedSince
    const previousLabelIds = agent?.labelIds ? [...agent.labelIds] : []
    const removedPermission = state.permissions.get(permissionId)

    state.permissions.delete(permissionId)
    if (agent) {
      updateAgentAfterInterruptChange(agent)
      agent.lastActivityAt = Date.now()
    }
    emit({ agents: true, permissions: true })

    const result = await window.api.respondToPermission(agentId, permissionId, response)

    if (result && !result.ok) {
      if (removedPermission) {
        state.permissions.set(permissionId, removedPermission)
      }
      const agentAfter = state.agents.get(agentId)
      if (agentAfter) {
        updateAgentAfterInterruptChange(agentAfter, false, false)
        if (!removedPermission) {
          agentAfter.status = previousStatus ?? 'idle'
          agentAfter.blockedSince = previousBlockedSince
        }
        agentAfter.lastActivityAt = Date.now()
        agentAfter.labelIds = previousLabelIds
      }
      emit({ agents: true, permissions: true })
    }

    return result
  }, [])

  const replyToQuestion = useCallback(async (agentId: string, requestId: string, answers: string[][]) => {
    if (!window.api) return

    const agent = state.agents.get(agentId)
    stalledRecoveryStates.delete(agentId)
    const previousStatus = agent?.status
    const previousBlockedSince = agent?.blockedSince
    const previousLabelIds = agent?.labelIds ? [...agent.labelIds] : []
    const removedQuestion = state.questions.get(requestId)

    state.questions.delete(requestId)
    if (agent) {
      updateAgentAfterInterruptChange(agent)
      agent.lastActivityAt = Date.now()
    }
    emit({ agents: true, questions: true })

    const result = await window.api.replyToQuestion(agentId, requestId, answers)

    if (result && !result.ok) {
      if (removedQuestion) {
        state.questions.set(requestId, removedQuestion)
      }
      const agentAfter = state.agents.get(agentId)
      if (agentAfter) {
        updateAgentAfterInterruptChange(agentAfter, false, false)
        if (!removedQuestion) {
          agentAfter.status = previousStatus ?? 'idle'
          agentAfter.blockedSince = previousBlockedSince
        }
        agentAfter.lastActivityAt = Date.now()
        agentAfter.labelIds = previousLabelIds
      }
      emit({ agents: true, questions: true })
    }

    return result
  }, [])

  const rejectQuestion = useCallback(async (agentId: string, requestId: string) => {
    if (!window.api) return

    const agent = state.agents.get(agentId)
    stalledRecoveryStates.delete(agentId)
    const previousStatus = agent?.status
    const previousBlockedSince = agent?.blockedSince
    const previousLabelIds = agent?.labelIds ? [...agent.labelIds] : []
    const removedQuestion = state.questions.get(requestId)

    state.questions.delete(requestId)
    if (agent) {
      updateAgentAfterInterruptChange(agent)
      agent.lastActivityAt = Date.now()
    }
    emit({ agents: true, questions: true })

    const result = await window.api.rejectQuestion(agentId, requestId)

    if (result && !result.ok) {
      if (removedQuestion) {
        state.questions.set(requestId, removedQuestion)
      }
      const agentAfter = state.agents.get(agentId)
      if (agentAfter) {
        updateAgentAfterInterruptChange(agentAfter, false, false)
        if (!removedQuestion) {
          agentAfter.status = previousStatus ?? 'idle'
          agentAfter.blockedSince = previousBlockedSince
        }
        agentAfter.lastActivityAt = Date.now()
        agentAfter.labelIds = previousLabelIds
      }
      emit({ agents: true, questions: true })
    }

    return result
  }, [])

  const abortAgent = useCallback(async (agentId: string) => {
    if (!window.api) return
    // Nothing running to abort. Dismiss is the placeholder's cancel.
    if (state.agents.get(agentId)?.pending) return

    // Optimistically set 'stopping' so the UI reflects intent immediately
    const agent = state.agents.get(agentId)
    if (agent) {
      agent.status = 'stopping'
      agent.lastActivityAt = Date.now()
      emit({ agents: true })
    }

    const result = await window.api.abortAgent(agentId)

    // If abort failed, the server never got the request — fall back to idle
    // so the user isn't stuck in a phantom 'stopping'/'running' state
    if (!result.ok) {
      const agentAfter = state.agents.get(agentId)
      if (agentAfter && agentAfter.status === 'stopping') {
        agentAfter.status = 'idle'
        agentAfter.lastActivityAt = Date.now()
        emit({ agents: true })
        dispatchPendingMessage(agentId)
      }
    } else {
      // Safety timeout: if the server acknowledged the abort but the SSE event
      // (session.idle/completed) never arrives (broken stream, runtime crash),
      // force-transition to idle so the user isn't stuck forever.
      setTimeout(() => {
        const agentAfter = state.agents.get(agentId)
        if (agentAfter && agentAfter.status === 'stopping') {
          console.warn(`[AgentStore] Agent ${agentId} stuck in 'stopping' for 10s, forcing idle`)
          agentAfter.status = 'idle'
          agentAfter.lastActivityAt = Date.now()
          emit({ agents: true })
          dispatchPendingMessage(agentId)
        }
      }, 10_000)
    }

    return result
  }, [])

  const resetSession = useCallback(async (agentId: string, prompt?: string) => {
    if (!window.api) return
    // No session exists to reset yet.
    if (state.agents.get(agentId)?.pending) return
    return window.api.resetSession(agentId, prompt)
  }, [])

  const removeAgent = useCallback((agentId: string) => {
    if (!window.api) return

    // Main has no agent under a placeholder's id, so dismissing one takes the
    // placeholder-specific path rather than the agent teardown below.
    if (state.agents.get(agentId)?.pending) {
      discardPlaceholderAgent(agentId)
      return { ok: true }
    }

    removeAgentState(agentId)
    fileChangesHydrated.delete(agentId)
    emit({ agents: true, messages: true, permissions: true, questions: true })

    // Background cleanup (runtime stop, worktree removal) in main process
    window.api.removeAgent(agentId).then((result) => {
      if (!result.ok) {
        console.error('Failed to remove agent (background cleanup):', result.error)
      }
    })

    return { ok: true }
  }, [])

  const selectDirectory = useCallback(async () => {
    if (!window.api) return null
    const result = await window.api.selectDirectory()
    if (result.ok) return result.data ?? null
    return null
  }, [])

  const getMessagesForSession = useCallback((sessionId: string): LiveMessage[] => {
    return storeState.messages.get(sessionId) ?? []
  }, [messagesVersion])

  const getTodosForSession = useCallback((sessionId: string): AgentTodo[] => {
    return storeState.todos.get(sessionId) ?? []
  }, [todosVersion])

  const getChildSessionActivityAt = useCallback((sessionId: string): number | undefined => {
    return childSessions.get(sessionId)?.updatedAt
  }, [messagesVersion])

  const getFileChangesForSession = useCallback((sessionId: string): FileChangeRecord[] => {
    const raw = storeState.fileChanges.get(sessionId) ?? []
    if (raw.length === 0) return raw

    // Re-normalize on read so any entries written before this session got the
    // normalization fix (or by an agent whose worktree we couldn't resolve at
    // the time) collapse into the canonical worktree-relative shape. The
    // FilesChanged component does its own dedup-by-path; normalizing here
    // ensures that dedup catches absolute-vs-relative duplicates of the same
    // logical file.
    const agent = findAgentBySession(sessionId)
    if (!agent) return raw
    return raw.map((entry) => {
      const normalized = normalizeAgentFilePath(entry.path, agent.directory)
      if (normalized === entry.path) return entry
      return { ...entry, path: normalized }
    })
  }, [fileChangesVersion])

  /**
   * Seed the Files Changed list for an agent from `git status` in its
   * worktree. This handles the case where the user opens the drawer on a
   * restored/dev-reloaded agent that never emitted file-change SSE events
   * this session — without hydration, the tab would be empty even when
   * the worktree has real uncommitted changes.
   *
   * Hydrated entries use `timestamp: 0` so any future real SSE event wins
   * on the component's dedup-by-latest-timestamp. We hydrate at most once
   * per agentId per app lifetime (cleared on agent removal) to avoid
   * clobbering accumulated session provenance.
   */
  const hydrateFileChangesFromGit = useCallback(async (agentId: string): Promise<void> => {
    if (fileChangesHydrated.has(agentId)) return
    const agent = state.agents.get(agentId)
    if (!agent) return
    fileChangesHydrated.add(agentId)

    try {
      const result = await window.api.getGitStatus(agentId)
      if (!result.ok || !result.data) return

      // Stamp hydrated entries with a single "now" so they sort together in
      // one block, clearly separate from later per-event timestamps. A real
      // SSE event landing on the same file later will have a larger Date.now()
      // and win the component's dedup-by-latest-timestamp pass.
      const hydratedAt = Date.now()
      for (const file of result.data) {
        const action = gitStatusToFileChangeAction(file.status)
        trackFileChange(agent.sessionId, file.path, action, hydratedAt)
      }

      if (result.data.length > 0) {
        // fileChangesVersion already bumped by trackFileChange; piggyback
        // on the agents flag to force a re-render so useCallback deps
        // in consumers pick up the new file list.
        emit({ agents: true })
      }
    } catch (error) {
      // Non-fatal: user can still see files as soon as the agent emits events,
      // or can open the Workspace view (⌘E) for the git-backed diff.
      console.warn('[useAgentStore] Failed to hydrate file changes from git:', error)
      // Leave the "hydrated" flag set so we don't retry in a tight loop if
      // the call fails repeatedly (e.g. non-git worktree).
    }
  }, [])

  const getEventsForSession = useCallback((sessionId: string): EventLogEntry[] => {
    return storeState.eventLog.get(sessionId) ?? []
  }, [eventLogVersion])

  const getToolCallsForSession = useCallback((sessionId: string): ToolCallInfo[] => {
    const messages = storeState.messages.get(sessionId) ?? []
    return extractToolCallsFromMessages(messages)
  }, [messagesVersion])

  const setAgentModel = useCallback((agentId: string, modelPath: string, variant?: string) => {
    const agent = getMutableAgent(agentId)
    if (!agent) return
    applyConfiguredModel(agent, modelPath)
    agent.modelOverridePath = modelPath
    agent.configuredVariant = variant
    refreshEffectiveVariant(agent)
    emit({ agents: true })
  }, [])

  const renameAgent = useCallback((agentId: string, newName: string) => {
    const agent = getMutableAgent(agentId)
    if (!agent) return
    agent.name = newName
    agent.autoNamed = false
    persistAgentMeta(agentId, { displayName: newName })
    emit({ agents: true })
  }, [])

  const toggleLabel = useCallback((agentId: string, labelId: string) => {
    const agent = getMutableAgent(agentId)
    if (!agent) return
    const has = agent.labelIds.includes(labelId)
    agent.labelIds = has
      ? agent.labelIds.filter((id) => id !== labelId)
      : [...agent.labelIds, labelId]
    agent.lastActivityAt = Date.now()
    persistAgentMeta(agentId, { labelIds: agent.labelIds })
    emit({ agents: true })
  }, [])

  const clearLabels = useCallback((agentId: string) => {
    const agent = getMutableAgent(agentId)
    if (!agent) return
    agent.labelIds = []
    agent.lastActivityAt = Date.now()
    persistAgentMeta(agentId, { labelIds: [] })
    emit({ agents: true })
  }, [])

  const replaceLabel = useCallback((agentId: string, oldLabelId: string, newLabelId: string) => {
    const agent = getMutableAgent(agentId)
    if (!agent) return
    agent.labelIds = agent.labelIds.map((id) => id === oldLabelId ? newLabelId : id)
    agent.lastActivityAt = Date.now()
    persistAgentMeta(agentId, { labelIds: agent.labelIds })
    emit({ agents: true })
  }, [])

  /**
   * Dismiss the current error banner without any corrective action. The user
   * decides when (and whether) to compact, switch models, or retry.
   */
  const dismissAgentError = useCallback(async (agentId: string) => {
    // getMutableAgent excludes placeholders, which is what we want here for a
    // second reason: a failed placeholder's error is the row's whole reason for
    // existing, so clearing it would leave a row with no explanation.
    const agent = getMutableAgent(agentId)
    if (!agent?.lastError) return
    agent.lastError = undefined
    const errorBlocked = agent.status === 'needs_input' && agent.inputReason === 'error'
    if (errorBlocked) {
      if (agentHasPendingInterrupts(agent.id)) {
        updateAgentAfterInterruptChange(agent, false, false)
      } else {
        agent.status = 'running'
        agent.blockedSince = undefined
        agent.inputReason = undefined
      }
    }
    emit({ agents: true })
    if (!errorBlocked || !window.api) return
    const observedActivity = agent.lastActivityAt
    try {
      const result = await window.api.getStatuses()
      const entry = result.data?.[agent.sessionId]
      if (!result.ok || !entry || state.agents.get(agent.id) !== agent
        || agent.lastActivityAt !== observedActivity || agent.lastError
        || agent.status !== 'running' || agentHasPendingInterrupts(agent.id)) return
      applyReconciledStatus(agent, mapSessionStatus(entry.status.type))
      persistAgentMeta(agent.id, { persistedStatus: agent.status })
      emit({ agents: true })
    } catch (error) {
      console.warn('[dismissAgentError] Failed to reconcile status:', error)
    }
  }, [])

  // Abort a running turn first because compactSession rejects busy sessions.
  const compactSession = useCallback(async (agentId: string): Promise<IpcResult | undefined> => {
    if (!window.api) return
    const agent = getMutableAgent(agentId)
    if (!agent) {
      console.error('[compactSession] agent not found', agentId)
      return
    }

    console.log('[compactSession] requested', { agentId, sessionId: agent.sessionId, status: agent.status })

    const isBusy = agent.status === 'running' || agent.status === 'needs_approval' || agent.status === 'needs_input' || agent.status === 'stopping'
    if (isBusy) {
      console.log('[compactSession] aborting busy session first', { agentId, status: agent.status })
      const abortResult = await window.api.abortAgent(agentId)
      if (!abortResult.ok) {
        console.error('[compactSession] abort failed', { agentId, error: abortResult.error })
        return abortResult
      }
      await waitForAgentSettled(agentId, 10_000)
    }

    startCompacting(agentId)
    agent.lastActivityAt = Date.now()

    const result = await window.api.compactSession(agentId)
    if (result?.ok) {
      console.log('[compactSession] RPC accepted, waiting for server activity', { agentId })
    } else {
      console.error('[compactSession] RPC failed', { agentId, error: result?.error })
      setCompacting(agentId, false)
      const agentAfter = state.agents.get(agentId)
      if (agentAfter) {
        // Surface the real error in the banner so the user sees why compaction
        // failed (e.g. provider auth, rate limit, session too large).
        agentAfter.lastError = {
          name: 'CompactionFailed',
          message: result?.error ?? 'Compaction request was rejected by the server.',
          sessionId: agentAfter.sessionId,
          occurredAt: Date.now()
        }
        agentAfter.lastActivityAt = Date.now()
        emit({ agents: true })
      }
    }
    return result
  }, [])

  const setPrUrl = useCallback((agentId: string, prUrl: string | null) => {
    const agent = getMutableAgent(agentId)
    if (!agent) return
    agent.prUrl = prUrl
    persistAgentMeta(agentId, { prUrl: prUrl ?? '' })
    emit({ agents: true })
  }, [])

  return useMemo(() => ({
    agents,
    permissions,
    questions,
    healthy: storeState.healthy,
    initializing: storeState.initializing,
    launchAgent,
    beginLaunch,
    failLaunch,
    restartLaunch,
    failInitialPrompt,
    discardLaunch,
    noteLaunchWorktree,
    reconcileLaunch,
    sendMessage,
    listCommands,
    listAgentConfigs,
    executeCommand,
    prepareFreshAgent,
    resetSession,
    respondToPermission,
    replyToQuestion,
    rejectQuestion,
    abortAgent,
    removeAgent,
    renameAgent,
    setAgentModel,
    toggleLabel,
    clearLabels,
    replaceLabel,
    setPrUrl,
    dismissAgentError,
    compactSession,
    selectDirectory,
    getMessagesForSession,
    getTodosForSession,
    getChildSessionActivityAt,
    runningSubagentSessions,
    backgroundJobsByAgent,
    getFileChangesForSession,
    getEventsForSession,
    getToolCallsForSession,
    hydrateFileChangesFromGit
  }), [
    agents, permissions, questions, storeState.healthy, storeState.initializing,
    launchAgent, beginLaunch, failLaunch, restartLaunch, failInitialPrompt, discardLaunch, noteLaunchWorktree, reconcileLaunch,
    sendMessage, listCommands, listAgentConfigs,
    executeCommand, prepareFreshAgent, resetSession,
    respondToPermission, replyToQuestion, rejectQuestion,
    abortAgent, removeAgent, renameAgent, setAgentModel,
    toggleLabel, clearLabels, setPrUrl,
    dismissAgentError, compactSession, selectDirectory,
    getMessagesForSession, getTodosForSession, getChildSessionActivityAt, runningSubagentSessions, backgroundJobsByAgent, getFileChangesForSession,
    getEventsForSession, getToolCallsForSession,
    hydrateFileChangesFromGit
  ])
}
