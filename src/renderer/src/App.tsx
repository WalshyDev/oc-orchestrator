import { useState, useMemo, useCallback, useEffect, useRef } from 'react'
import { TopBar } from './components/TopBar'
import { InterruptBanner } from './components/InterruptBanner'
import { FilterBar, matchesFilter, EMPTY_FILTER, cycleFilter, loadPersistedFilter, persistFilter, loadPersistedSearch, persistSearch, type FilterState, type StatusFilter } from './components/FilterBar'
import { FleetTable, type DrawerScrollTarget } from './components/FleetTable'
import { StatusBar } from './components/StatusBar'
import { DetailDrawer, type ChatCommand } from './components/DetailDrawer'
import { LaunchModal, type FreshWorktreeConfig, type ImportSessionConfig } from './components/LaunchModal'
import { SessionBrowser } from './components/SessionBrowser'
import { SettingsModal, type SettingsTabId } from './components/SettingsModal'
import { CommandPalette } from './components/CommandPalette'
import { ModelPickerModal } from './components/ModelPickerModal'
import { getForkedTitle } from '../../shared/project'
import type { OpenCodeMajor } from '../../shared/opencode'
import { McpModal } from './components/McpModal'
import { WorkspaceView } from './components/WorkspaceView'
import { formatModelName, useAgentStore, setViewedAgentId, type LiveAgent, type LiveMessage, type LiveMessagePart } from './hooks/useAgentStore'
import { useCustomLabels } from './hooks/useCustomLabels'
import { type AgentRuntime, type Interrupt, type Message, type ColumnKey, type ColumnWidths, type SortDirection, loadColumnVisibility, saveColumnVisibility, loadColumnWidths, saveColumnWidths, loadSort, saveSort, compareStatusPriority, getDisplayedModel } from './types'
import type { FileChange } from './components/FilesChanged'
import type { ToolCall } from './components/ToolsUsage'
import type { EventEntry } from './components/EventLog'
import { loadSettings, parseSlashCommand, type QuickAction } from './data/settings'
import {
  buildChildTranscript,
  getActiveAssistantMessage,
  getLatestChildActivityAt,
  getRunningToolParts,
  mapToolState,
  orderTranscriptByActivity
} from './lib/subagent-progress'
import { extractLastAssistantMessage } from './lib/last-message'
import { getCurrentTaskProgress } from './lib/task-progress'
import { buildToolGroupMessage } from './lib/transcript-metadata'
import { backgroundJobMessage, withBackgroundJobs } from './lib/background-jobs'
import { OPTIMISTIC_PREFIX } from './lib/optimistic-message'
import type { MessageAttachment } from './types/api'

const NEW_AGENT_COMMAND = '/new'
const AGENT_MENTION_REGEX = /@(\w+)/

class UnconfirmedLaunchError extends Error {}

async function requireLaunchSession<T>(request: Promise<{ ok: boolean; data?: T; error?: string; retryable?: boolean; initialPromptError?: string } | undefined>) {
  const result = await request.catch((error) => {
    throw new UnconfirmedLaunchError(`Could not confirm session creation: ${String(error)}. Check the Session Browser before launching again.`)
  })
  if (result?.ok && result.data) return { data: result.data, initialPromptError: result.initialPromptError }
  if (result?.retryable) throw new Error(result.error || 'Failed to launch agent')
  throw new UnconfirmedLaunchError(result?.error || 'Could not confirm session creation. Check the Session Browser before launching again.')
}

function openDirectoryInEditor(path: string): void {
  const settings = loadSettings()
  const editor = settings.editor
  const validEditor = editor === 'vscode' || editor === 'cursor' || editor === 'windsurf'
    || editor === 'goland' || editor === 'custom'
  window.api.openInEditor({
    path,
    editor: validEditor ? editor : 'vscode',
    customCommand: settings.customEditorCommand
  })
}

function sanitizeSlugSegment(value: string, fallback: string): string {
  const sanitized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50)

  return sanitized || fallback
}

export function App() {
  const [filter, setFilterRaw] = useState<FilterState>(loadPersistedFilter)
  const [searchQuery, setSearchQueryRaw] = useState(loadPersistedSearch)

  const setFilter = useCallback((value: FilterState | ((prev: FilterState) => FilterState)) => {
    setFilterRaw((prev) => {
      const next = typeof value === 'function' ? value(prev) : value
      persistFilter(next)
      return next
    })
  }, [])

  const setSearchQuery = useCallback((value: string) => {
    setSearchQueryRaw(value)
    persistSearch(value)
  }, [])

  const [selectedAgentId, setSelectedAgentIdRaw] = useState<string | null>(null)
  const drawerScrollSeqRef = useRef(0)
  // Scroll request signal for DetailDrawer. `seq` bumps on every request so
  // clicking the same cell twice in a row still retriggers the scroll.
  const [drawerScrollRequest, setDrawerScrollRequest] = useState<{ target: DrawerScrollTarget; seq: number } | null>(null)
  const setSelectedAgentId = useCallback((id: string | null, scrollTarget?: DrawerScrollTarget) => {
    setSelectedAgentIdRaw(id)
    if (id && scrollTarget) {
      drawerScrollSeqRef.current += 1
      setDrawerScrollRequest({ target: scrollTarget, seq: drawerScrollSeqRef.current })
    } else {
      // Clear any stale scroll request so plain row clicks (or drawer close)
      // don't trigger a jump when the drawer remounts for a new agent.
      setDrawerScrollRequest(null)
    }
  }, [])
  // A launch settles long after the render that started it, so it must not yank
  // the drawer away from an agent the user has since clicked into. Counts
  // selection changes rather than comparing ids: A→B→A is still a deliberate
  // choice, and an id comparison would read it as untouched.
  const selectionEpochRef = useRef(0)
  useEffect(() => { selectionEpochRef.current += 1 }, [selectedAgentId])

  const [showLaunchModal, setShowLaunchModal] = useState(false)
  const [launchRetries, setLaunchRetries] = useState(() => new Map<string, () => void>())
  const [launchDrafts, setLaunchDrafts] = useState(() => new Map<string, { text: string; attachments?: MessageAttachment[]; unconfirmed?: boolean }>())
  const clearLaunchRecovery = useCallback((launchId: string) => {
    setLaunchRetries((previous) => {
      if (!previous.has(launchId)) return previous
      const next = new Map(previous)
      next.delete(launchId)
      return next
    })
    setLaunchDrafts((previous) => {
      if (!previous.has(launchId)) return previous
      const next = new Map(previous)
      next.delete(launchId)
      return next
    })
  }, [])
  const [showSettings, setShowSettings] = useState(false)
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('general')
  const [showCommandPalette, setShowCommandPalette] = useState(false)
  const [showSessionBrowser, setShowSessionBrowser] = useState(false)

  const [sortColumn, setSortColumnRaw] = useState<ColumnKey | null>(() => loadSort().column)
  const [sortDirection, setSortDirectionRaw] = useState<SortDirection>(() => loadSort().direction)
  const [tick, setTick] = useState(0)
  const [agentCommands, setAgentCommands] = useState<ChatCommand[]>([])
  const [agentConfigs, setAgentConfigs] = useState<Array<{ name: string; description?: string }>>([])
  const [showModelPicker, setShowModelPicker] = useState(false)
  const [modelPickerAgentId, setModelPickerAgentId] = useState<string | null>(null)
  const [mcpAgentId, setMcpAgentId] = useState<string | null>(null)
  // When set, the full-window Workspace (code review) view is open for this agent.
  // Taking over the whole viewport, it reuses the selected agent's send-message path
  // so highlight-to-ask questions flow through the normal chat pipeline.
  const [workspaceAgentId, setWorkspaceAgentId] = useState<string | null>(null)
  // Initial file to select on workspace open (e.g. clicked from Files Changed).
  const [workspaceInitialFile, setWorkspaceInitialFile] = useState<string | null>(null)
  const [updateInfo, setUpdateInfo] = useState<{ currentVersion: string; latestVersion: string } | null>(null)
  const [appVersion, setAppVersion] = useState('')
  const [dismissedInterruptIds, setDismissedInterruptIds] = useState<Set<string> | null>(null)
  const [launchCommands, setLaunchCommands] = useState<ChatCommand[]>([])
  const [launchAgentConfigs, setLaunchAgentConfigs] = useState<Array<{ name: string; description?: string }>>([])
  const [quickLaunching, setQuickLaunching] = useState(false)
  const [visibleColumns, setVisibleColumnsRaw] = useState<Set<ColumnKey>>(loadColumnVisibility)
  const [columnWidths, setColumnWidthsRaw] = useState<ColumnWidths>(loadColumnWidths)

  const setVisibleColumns = useCallback((value: Set<ColumnKey> | ((prev: Set<ColumnKey>) => Set<ColumnKey>)) => {
    setVisibleColumnsRaw((prev) => {
      const next = typeof value === 'function' ? value(prev) : value
      saveColumnVisibility(next)
      return next
    })
  }, [])

  const handleColumnResize = useCallback((key: ColumnKey, width: number) => {
    setColumnWidthsRaw((prev) => {
      const next = { ...prev, [key]: width }
      saveColumnWidths(next)
      return next
    })
  }, [])

  const handleColumnResetWidth = useCallback((key: ColumnKey) => {
    setColumnWidthsRaw((prev) => {
      const next = { ...prev }
      delete next[key]
      saveColumnWidths(next)
      return next
    })
  }, [])

  const store = useAgentStore(selectedAgentId)
  const { runningSubagentSessions, backgroundJobsByAgent } = store
  const { allLabels, createLabel, deleteLabel } = useCustomLabels()

  // Destructure stable callbacks (all use useCallback(fn, [])) to avoid
  // depending on the whole `store` object in downstream hooks.
  const {
    listCommands,
    listAgentConfigs,
    getMessagesForSession,
    getTodosForSession,
    getChildSessionActivityAt,
    getFileChangesForSession,
    getEventsForSession,
    hydrateFileChangesFromGit: storeHydrateFileChangesFromGit,
    sendMessage: storeSendMessage,
    replyToQuestion: storeReplyToQuestion,
    resetSession: storeResetSession,
    respondToPermission: storeRespondToPermission,
    rejectQuestion: storeRejectQuestion,
    abortAgent: storeAbortAgent,
    removeAgent: storeRemoveAgent,
    setAgentModel: storeSetAgentModel,
    executeCommand: storeExecuteCommand,
    toggleLabel: storeToggleLabel,
    clearLabels: storeClearLabels,
    replaceLabel: storeReplaceLabel,
    renameAgent: storeRenameAgent,
    setPrUrl: storeSetPrUrl,
    dismissAgentError: storeDismissAgentError,
    compactSession: storeCompactSession
  } = store

  const selectedRuntimeId = store.agents.find((agent) => agent.id === selectedAgentId)?.runtimeId

  useEffect(() => {
    if (!selectedAgentId) {
      setAgentCommands([])
      setAgentConfigs([])
      return
    }

    let cancelled = false
    let latestCommandRequest = 0

    const fetchCommands = async (): Promise<void> => {
      const request = ++latestCommandRequest
      const commands = await listCommands(selectedAgentId)
      if (cancelled || request !== latestCommandRequest) return

      const builtInCommands: ChatCommand[] = [
        { command: '/new', description: 'Reset conversation — start a fresh session with clean context' },
        { command: '/model', description: 'Open model picker or set model — /model [provider/model-id]' },
        { command: '/compact', description: 'Compact conversation to reduce context usage' },
        { command: '/share', description: 'Share this session' },
        { command: '/mcp', description: 'Open MCP server manager' },
        { command: '/sessions', description: 'Browse and resume existing sessions from a project' }
      ]

      if (commands && Array.isArray(commands)) {
        for (const cmd of commands) {
          if (builtInCommands.some((local) => local.command === `/${cmd.name}`)) continue
          builtInCommands.push({
            command: `/${cmd.name}`,
            description: cmd.description || cmd.template || cmd.name,
            model: cmd.model
          })
        }
      }

      setAgentCommands(builtInCommands)
    }

    const fetchAgentConfigs = async (): Promise<void> => {
      const configs = await listAgentConfigs(selectedAgentId)
      if (cancelled) return
      setAgentConfigs(configs ?? [])
    }

    const unsubscribe = window.api.onEvent(({ runtimeId, event }) => {
      if (runtimeId === selectedRuntimeId && event.type === 'command.updated') void fetchCommands()
    })
    void fetchCommands()
    void fetchAgentConfigs()

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [selectedAgentId, selectedRuntimeId, listCommands, listAgentConfigs])

  // ── Fetch commands & agent configs for the launch modal from any available runtime ──
  useEffect(() => {
    if (!showLaunchModal) {
      setLaunchCommands([])
      setLaunchAgentConfigs([])
      return
    }

    let cancelled = false

    const fetchLaunchData = async (): Promise<void> => {
      // Only custom runtime commands are shown — built-in drawer commands
      // (/new, /model, /compact, etc.) don't apply at launch time.
      try {
        const cmdResult = await window.api.listAllCommands()
        if (cancelled) return
        const cmds = Array.isArray(cmdResult.data) ? cmdResult.data as Array<{ name: string; description?: string; template?: string }> : []
        setLaunchCommands(cmds.map((cmd) => ({
          command: `/${cmd.name}`,
          description: cmd.description || cmd.template || cmd.name
        })))
      } catch { /* no runtime available */ }

      try {
        const cfgResult = await window.api.listAllAgentConfigs()
        if (cancelled) return
        const configs = Array.isArray(cfgResult.data) ? cfgResult.data as Array<{ name: string; description?: string }> : []
        setLaunchAgentConfigs(configs)
      } catch { /* no runtime available */ }
    }

    void fetchLaunchData()

    return () => { cancelled = true }
  }, [showLaunchModal])

  // ── Live timestamp refresh (every 30s) ──
  useEffect(() => {
    const interval = setInterval(() => {
      setTick((prev) => prev + 1)
    }, 30_000)
    return () => clearInterval(interval)
  }, [])

  // ── Sync notification preferences to main process on startup ──
  useEffect(() => {
    const settings = loadSettings()
    for (const [key, enabled] of Object.entries(settings.notifications)) {
      window.api.setNotificationPreference(key as keyof typeof settings.notifications, enabled)
    }
    window.api.setSoundEnabled(settings.soundEnabled)
  }, [])

  // ── Suppress notifications for the agent whose transcript is open ──
  useEffect(() => {
    setViewedAgentId(selectedAgentId)
  }, [selectedAgentId])

  // ── Hydrate Files Changed from git when an agent is selected ──
  // Restored/dev-reloaded agents never emit the SSE events that populate the
  // session's file-change list, so the Files Changed tab stays empty even
  // when the worktree has real uncommitted work. Seeding from git status on
  // select fixes that. The store itself guards against repeated hydration.
  useEffect(() => {
    if (!selectedAgentId) return
    void storeHydrateFileChangesFromGit(selectedAgentId)
  }, [selectedAgentId, storeHydrateFileChangesFromGit])

  // ── Fetch app version ──
  useEffect(() => {
    window.api.getVersion().then((result) => {
      if (result.ok && result.data) setAppVersion(result.data)
    })
  }, [])

  // ── Update notification ──
  useEffect(() => {
    if (!window.api?.onUpdateAvailable) return
    return window.api.onUpdateAvailable((data) => setUpdateInfo(data))
  }, [])

  // ── Select agent when desktop notification is clicked ──
  // The detail drawer looks up agents from the unfiltered list, so we
  // only need to set the selection — no need to clear filters/search.

  // Menu bar: open settings modal when triggered from native menu
  useEffect(() => {
    if (!window.api?.onMenuOpenSettings) return
    return window.api.onMenuOpenSettings(() => {
      setShowSettings(true)
    })
  }, [])

  // Push path: main process sends agentId directly via IPC
  useEffect(() => {
    if (!window.api?.onNotificationSelectAgent) return
    return window.api.onNotificationSelectAgent((data) => {
      console.log('[App] Notification select-agent received (push):', data.agentId)
      setSelectedAgentId(data.agentId)
    })
  }, [])

  // Pull path: when the window gains focus, check if there's a pending
  // notification click that the push path may have missed (e.g. the
  // renderer was throttled while the app was in the background on macOS).
  useEffect(() => {
    if (!window.api?.getPendingNotificationAgent) return

    const checkPending = async (): Promise<void> => {
      const result = await window.api.getPendingNotificationAgent()
      if (result.ok && result.data) {
        console.log('[App] Notification select-agent received (pull on focus):', result.data)
        setSelectedAgentId(result.data)
      }
    }

    window.addEventListener('focus', checkPending)
    return () => window.removeEventListener('focus', checkPending)
  }, [])

  // ── Convert live agents to AgentRuntime shape ──
  const liveAgentsAsRuntimes: AgentRuntime[] = useMemo(() => {
    return store.agents.map((agent): AgentRuntime => {
      const lastMessage = extractLastAssistantMessage(getMessagesForSession(agent.sessionId))
      const currentTask = getCurrentTaskProgress(getTodosForSession(agent.sessionId))

      // 'compacting' is a UI-level status: the agent's underlying server status
      // is whatever it is (often 'idle' once compaction is queued), but the
      // more useful thing to show is what the agent is actually doing. We also
      // swap the task summary so the fleet table doesn't show a stale prompt.
      const backgroundJobs = backgroundJobsByAgent.get(agent.id)
      const backgroundOnly = (agent.status === 'idle' || agent.status === 'completed')
        && (runningSubagentSessions.has(agent.sessionId) || !!backgroundJobs?.length)
      let displayStatus = agent.compacting ? 'compacting' : agent.status
      if (backgroundOnly && !agent.compacting) displayStatus = 'running'
      const displayTaskSummary = agent.compacting ? 'Compacting session…' : agent.taskSummary

      return {
        id: agent.id,
        runtimeMajor: agent.runtimeMajor,
        sessionId: agent.sessionId,
        name: agent.name,
        projectId: agent.directory,
        projectName: agent.projectName,
        branchName: agent.branchName,
        isWorktree: agent.isWorktree,
        workspaceName: agent.workspaceName,
        taskSummary: displayTaskSummary,
        status: displayStatus,
        sessionStatus: backgroundOnly && !agent.compacting ? agent.status : undefined,
        backgroundJobs,
        labelIds: agent.labelIds,
        model: agent.model,
        configuredModel: agent.configuredModel,
        configuredModelPath: agent.configuredModelPath,
        variant: agent.variant,
        configuredVariant: agent.configuredVariant,
        configuredEffectiveVariant: agent.configuredEffectiveVariant,
        prUrl: agent.prUrl,
        lastActivityAt: formatTimeAgo(agent.lastActivityAt),
        lastActivityAtMs: agent.lastActivityAt,
        retry: agent.retry,
        blockedSince: agent.blockedSince ? formatTimeAgo(agent.blockedSince) : undefined,
        blockedSinceMs: agent.blockedSince,
        lastMessage,
        currentTask,
        lastError: agent.lastError ? {
          name: agent.lastError.name,
          message: agent.lastError.message,
          occurredAt: agent.lastError.occurredAt
        } : undefined,
        inputReason: agent.inputReason,
        compacting: agent.compacting,
        contextTokens: agent.contextTokens,
        contextLimit: agent.contextLimit,
        pending: agent.pending
      }
    })
  }, [store.agents, tick, getMessagesForSession, getTodosForSession, runningSubagentSessions, backgroundJobsByAgent])

  // ── Convert live permissions + needs_input agents to Interrupt shape ──
  const liveInterrupts: Interrupt[] = useMemo(() => {
    const permissionInterrupts = store.permissions.map((perm): Interrupt => {
      const agent = store.agents.find((agnt) => agnt.id === perm.agentId)
      return {
        id: perm.id,
        runtimeId: perm.agentId,
        agentName: agent?.name ?? 'unknown',
        projectName: agent?.projectName ?? 'unknown',
        kind: 'needs_approval',
        reason: perm.title,
        createdAt: formatTimeAgo(perm.createdAt)
      }
    })

    const questionInterrupts = store.questions.map((q): Interrupt => {
      const agent = store.agents.find((agnt) => agnt.id === q.agentId)
      const firstQuestion = q.questions[0]
      return {
        id: q.id,
        runtimeId: q.agentId,
        agentName: agent?.name ?? 'unknown',
        projectName: agent?.projectName ?? 'unknown',
        kind: 'needs_input',
        reason: firstQuestion?.header ?? firstQuestion?.question ?? 'Agent has a question',
        createdAt: formatTimeAgo(q.createdAt)
      }
    })

    // Only include generic needs_input interrupts for agents that don't have a structured question
    const agentsWithQuestions = new Set(store.questions.map((q) => q.agentId))
    const inputInterrupts = store.agents
      .filter((agent) => agent.status === 'needs_input' && !agentsWithQuestions.has(agent.id))
      .map((agent): Interrupt => ({
        id: `input-${agent.id}`,
        runtimeId: agent.id,
        agentName: agent.name,
        projectName: agent.projectName,
        kind: 'needs_input',
        reason: agent.inputReason === 'error'
          ? agent.lastError?.message ?? 'Agent needs attention'
          : 'Agent is waiting for your response',
        createdAt: formatTimeAgo(agent.blockedSince ?? agent.lastActivityAt)
      }))

    return [...permissionInterrupts, ...questionInterrupts, ...inputInterrupts]
  }, [store.permissions, store.questions, store.agents, tick])

  // ── Display data: always live (no mock fallback) ──
  const displayAgents = liveAgentsAsRuntimes
  const displayInterrupts = liveInterrupts

  // Re-show banner if new interrupts appear that weren't in the dismissed set
  const isBannerDismissed = dismissedInterruptIds !== null &&
    liveInterrupts.length > 0 &&
    liveInterrupts.every((interrupt) => dismissedInterruptIds.has(interrupt.id))

  const showInterruptBanner = displayInterrupts.length > 0 && !isBannerDismissed

  // ── Filtered + sorted agents ──
  const filteredAgents = useMemo(() => {
    let agents = displayAgents

    agents = agents.filter((agent) => matchesFilter(agent, filter))

    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase()
      agents = agents.filter(
        (agent) =>
          agent.name.toLowerCase().includes(query) ||
          agent.projectName.toLowerCase().includes(query) ||
          agent.taskSummary.toLowerCase().includes(query) ||
          agent.branchName.toLowerCase().includes(query) ||
          (agent.lastMessage ?? '').toLowerCase().includes(query)
      )
    }

    // Sort: urgent first as default, then apply column sort
    agents = [...agents].sort((left, right) => {
      const leftUrgent = left.status === 'needs_input' || left.status === 'needs_approval'
      const rightUrgent = right.status === 'needs_input' || right.status === 'needs_approval'
      if (leftUrgent && !rightUrgent) return -1
      if (!leftUrgent && rightUrgent) return 1

      // Apply column sort if set
      if (sortColumn) {
        let leftVal = ''
        let rightVal = ''

        switch (sortColumn) {
          case 'agent':
            leftVal = left.name.toLowerCase()
            rightVal = right.name.toLowerCase()
            break
          case 'status':
            leftVal = left.status
            rightVal = right.status
            break
          case 'task':
            leftVal = (left.taskSummary || '').toLowerCase()
            rightVal = (right.taskSummary || '').toLowerCase()
            break
          case 'branch':
            leftVal = (left.branchName || '').toLowerCase()
            rightVal = (right.branchName || '').toLowerCase()
            break
          case 'model':
            leftVal = getDisplayedModel(left).toLowerCase()
            rightVal = getDisplayedModel(right).toLowerCase()
            break
          case 'lastMessage':
            leftVal = (left.lastMessage || '').toLowerCase()
            rightVal = (right.lastMessage || '').toLowerCase()
            break
          case 'label':
            leftVal = left.labelIds.join(',').toLowerCase()
            rightVal = right.labelIds.join(',').toLowerCase()
            break
        }

        if (leftVal < rightVal) return sortDirection === 'asc' ? -1 : 1
        if (leftVal > rightVal) return sortDirection === 'asc' ? 1 : -1
      }

      // Tie-breaker: sort by status priority (running before idle, etc.)
      return compareStatusPriority(left.status, right.status)
    })

    return agents
  }, [displayAgents, filter, searchQuery, sortColumn, sortDirection])

  /**
   * Rows that can actually be opened. Placeholder launches have no session, so
   * selecting one would open an empty drawer and fire per-agent IPC against an
   * id main has never seen. FleetTable blocks clicking them; this list keeps
   * keyboard navigation and the command palette in step.
   */
  const selectableAgents = useMemo(
    () => filteredAgents.filter((agent) => !agent.pending),
    [filteredAgents]
  )

  // Look up in displayAgents first (preferred — includes latest derived fields),
  // but fall back to the full unfiltered list so notification-driven navigation
  // always finds the agent even if a filter or search would otherwise hide it.
  const selectedAgent = useMemo(
    () =>
      displayAgents.find((agent) => agent.id === selectedAgentId)
      ?? liveAgentsAsRuntimes.find((agent) => agent.id === selectedAgentId)
      ?? null,
    [displayAgents, liveAgentsAsRuntimes, selectedAgentId]
  )
  const selectedLaunchId = store.agents.find((agent) => agent.id === selectedAgentId)?.launchId
  const selectedLaunchDraft = selectedLaunchId ? launchDrafts.get(selectedLaunchId) : undefined

  // ── Messages for selected agent ──
  const selectedMessages: Message[] = useMemo(() => {
    if (!selectedAgent) return []

    const liveAgent = store.agents.find((agent) => agent.id === selectedAgent.id)
    if (!liveAgent) return []

    const backgroundJobs = selectedAgent.backgroundJobs ?? []
    const transcriptBySession = new Map<string, LiveMessage[]>()
    const getTranscriptMessages = (sessionId: string) => {
      const existing = transcriptBySession.get(sessionId)
      if (existing) return existing
      const messages = getMessagesForSession(sessionId)
      const transcript = liveAgent.runtimeMajor === 2
        ? withBackgroundJobs(messages, backgroundJobs.filter((job) => job.sessionID === sessionId), liveAgent.id)
        : messages
      transcriptBySession.set(sessionId, transcript)
      return transcript
    }

    const liveMessages = getTranscriptMessages(liveAgent.sessionId)
    const sessionActive = liveAgent.status !== 'idle'
      && liveAgent.status !== 'completed'
      && liveAgent.status !== 'errored'
      && liveAgent.status !== 'disconnected'
    const activeAssistantMessage = getActiveAssistantMessage(liveMessages, sessionActive)
    const runningJobIds = new Set(backgroundJobs.map((job) => job.kind === 'shell' ? job.shellID : job.id))
    const runningParts = getRunningToolParts(liveMessages, runningSubagentSessions, runningJobIds)
    const transcriptItems: Message[] = []
    let pendingToolCalls: ToolCall[] = []
    let pendingToolAnchor: LiveMessage | undefined

    const buildToolCall = (msg: LiveMessage, part: LiveMessagePart, messageActive: boolean, backgroundRunning: boolean): ToolCall => {
      const state = mapToolState(part.toolName, part.toolState, messageActive, backgroundRunning)
      const childSessionId = part.childSessionId
      return {
        id: part.id,
        name: part.toolName ?? 'unknown',
        state,
        input: part.toolInput,
        output: part.text,
        summary: part.toolTitle,
        runningInBackground: backgroundRunning && state === 'running',
        backgroundShell: part.backgroundShell,
        model: msg.modelId ? formatModelName(msg.modelId) : undefined,
        providerID: msg.providerID,
        variant: msg.variant,
        timestamp: msg.createdAt,
        childSessionId,
        childActivityAt: childSessionId
          ? getLatestChildActivityAt(childSessionId, getMessagesForSession, getChildSessionActivityAt)
          : undefined,
        childTranscript: childSessionId
          ? buildChildTranscript(
              childSessionId,
              getTranscriptMessages,
              state === 'running',
              state === 'running' ? runningSubagentSessions : undefined,
              state === 'running' ? runningJobIds : undefined
            )
          : undefined
      }
    }

    const flushPendingToolCalls = () => {
      if (pendingToolCalls.length === 0 || !pendingToolAnchor) return

      transcriptItems.push(buildToolGroupMessage(
        pendingToolAnchor,
        pendingToolCalls,
        formatTimeAgo(pendingToolAnchor.createdAt)
      ))

      pendingToolCalls = []
      pendingToolAnchor = undefined
    }

    for (const msg of liveMessages) {
      const messageActive = msg === activeAssistantMessage
      const textParts: string[] = []
      const toolCalls: ToolCall[] = []
      const images: Array<{ mime: string; url: string; filename?: string }> = []
      let compactionPart: { id: string; auto?: boolean; overflow?: boolean } | null = null

      for (const part of msg.parts) {
        // Synthetic text parts (e.g. imported session seed, system reminders)
        // are context for the model only; the user shouldn't see a giant
        // imported-context blob in the transcript.
        if (part.type === 'text' && part.synthetic) continue
        switch (part.type) {
          case 'text':
            if (part.text) {
              textParts.push(part.text)
            }
            break
          case 'tool':
            toolCalls.push(buildToolCall(msg, part, messageActive, runningParts.has(part.id)))
            break
          case 'file':
            if (part.fileUrl && part.fileMime?.startsWith('image/')) {
              images.push({
                mime: part.fileMime!,
                url: part.fileUrl!,
                filename: part.fileName
              })
            }
            break
          case 'compaction':
            compactionPart = {
              id: part.id,
              auto: part.compactionAuto,
              overflow: part.compactionOverflow
            }
            break
        }
      }

      if (compactionPart) {
        flushPendingToolCalls()
        // A compaction part is still "active" while the session flag is set.
        const liveAgentForCompaction = store.agents.find((a) => a.sessionId === msg.sessionId)
        transcriptItems.push({
          id: `${msg.id}-compaction-${compactionPart.id}`,
          role: 'compaction',
          content: compactionPart.auto
            ? 'Session compacted automatically to free context window'
            : 'Session compacted',
          timestamp: formatTimeAgo(msg.createdAt),
          activityAt: msg.createdAt,
          compactionActive: !!liveAgentForCompaction?.compacting,
          compactionAuto: compactionPart.auto
        })
      }

      const textContent = textParts.join('\n')

      if (textContent.trim() || images.length > 0) {
        flushPendingToolCalls()

        transcriptItems.push({
          id: msg.id,
          role: msg.role,
          content: textContent,
          timestamp: formatTimeAgo(msg.createdAt),
          activityAt: msg.createdAt,
          model: msg.role === 'assistant' && msg.modelId ? formatModelName(msg.modelId) : undefined,
          providerID: msg.providerID,
          variant: msg.variant,
          ...(images.length > 0 ? { images } : {})
        })
      }

      if (toolCalls.length > 0) {
        if (msg.role === 'user' && msg.parts.some((part) => part.type === 'tool' && part.synthetic)) {
          flushPendingToolCalls()
          transcriptItems.push(buildToolGroupMessage(msg, toolCalls, formatTimeAgo(msg.createdAt)))
          continue
        }
        if (pendingToolCalls.length > 0 && (
          pendingToolAnchor?.providerID !== msg.providerID
          || pendingToolAnchor?.modelId !== msg.modelId
          || pendingToolAnchor?.variant !== msg.variant
        )) {
          flushPendingToolCalls()
        }
        pendingToolCalls.push(...toolCalls)
        pendingToolAnchor = msg
      }

      if (!textContent.trim() && pendingToolCalls.length > 0 && msg === liveMessages[liveMessages.length - 1]) {
        flushPendingToolCalls()
      }
    }

    flushPendingToolCalls()

    for (const job of backgroundJobs) {
      if (transcriptBySession.has(job.sessionID)) continue
      const message = backgroundJobMessage(job, liveAgent.id)
      const tool = buildToolCall(message, message.parts[0], false, true)
      transcriptItems.push(buildToolGroupMessage(message, [tool], formatTimeAgo(message.createdAt)))
    }

    return orderTranscriptByActivity(transcriptItems)
  }, [selectedAgent, store.agents, getMessagesForSession, getChildSessionActivityAt, runningSubagentSessions])

  // ── File changes for selected agent ──
  const selectedFiles: FileChange[] = useMemo(() => {
    if (!selectedAgent) return []
    const liveAgent = store.agents.find((agent) => agent.id === selectedAgent.id)
    if (!liveAgent) return []

    return getFileChangesForSession(liveAgent.sessionId)
  }, [selectedAgent, store.agents, getFileChangesForSession])

  // ── Extract tool calls from selectedMessages (derived, avoids redundant iteration) ──
  const selectedTools: ToolCall[] = useMemo(() => {
    const tools: ToolCall[] = []
    for (const msg of selectedMessages) {
      if (msg.role === 'tool-group' && msg.toolCalls) {
        tools.push(...msg.toolCalls)
      }
    }
    return tools
  }, [selectedMessages])

  const selectedTodos = useMemo(() => {
    if (!selectedAgent) return []
    const liveAgent = store.agents.find((agent) => agent.id === selectedAgent.id)
    return liveAgent ? store.getTodosForSession(liveAgent.sessionId) : []
  }, [selectedAgent, store.agents, store.getTodosForSession])

  // ── Events for selected agent ──
  const selectedEvents: EventEntry[] = useMemo(() => {
    if (!selectedAgent) return []
    const liveAgent = store.agents.find((agent) => agent.id === selectedAgent.id)
    if (!liveAgent) return []

    return getEventsForSession(liveAgent.sessionId)
  }, [selectedAgent, store.agents, getEventsForSession])

  // ── Permission for selected agent ──
  const selectedPermission = useMemo(() => {
    if (!selectedAgent) return null
    return store.permissions.find((perm) => perm.agentId === selectedAgent.id) ?? null
  }, [selectedAgent, store.permissions])

  // ── Question for selected agent ──
  const selectedQuestion = useMemo(() => {
    if (!selectedAgent) return null
    return store.questions.find((q) => q.agentId === selectedAgent.id) ?? null
  }, [selectedAgent, store.questions])

  // ── Counts ──
  const counts = useMemo(
    () => ({
      all: displayAgents.length,
      blocked: displayAgents.filter((agent) => agent.status === 'needs_input' || agent.status === 'needs_approval').length,
      running: displayAgents.filter((agent) => agent.status === 'running').length,
      idle: displayAgents.filter((agent) => agent.status === 'idle').length,
      errored: displayAgents.filter((agent) => agent.status === 'errored').length,
      completed: displayAgents.filter((agent) => agent.status === 'completed').length
    }),
    [displayAgents]
  )

  // Keep the dock badge in sync with the top bar's blocked count
  useEffect(() => {
    void window.api?.setBadgeCount(counts.blocked)
  }, [counts.blocked])

  const labelCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const agent of displayAgents) {
      for (const id of agent.labelIds) {
        counts[id] = (counts[id] ?? 0) + 1
      }
    }
    return counts
  }, [displayAgents])

  const projectNames = useMemo(() => {
    const names = new Set(store.agents.map((agent) => agent.projectName))
    return Array.from(names)
  }, [store.agents])

  // ── Helper: find live agent by id ──
  const findLiveAgent = useCallback(
    (agentId: string): LiveAgent | undefined => {
      return store.agents.find((agent) => agent.id === agentId)
    },
    [store.agents]
  )

  /** Worktree/repo path for the drawer. Only live agents have one — demo-mode
   *  agents exist solely as AgentRuntime rows. */
  const selectedWorkspacePath = useMemo(
    () => (selectedAgentId ? findLiveAgent(selectedAgentId)?.directory : undefined),
    [selectedAgentId, findLiveAgent]
  )

  // ── Helper: find permission for agent ──
  const findPermissionForAgent = useCallback(
    (agentId: string) => {
      return store.permissions.find((perm) => perm.agentId === agentId)
    },
    [store.permissions]
  )

  // ── Sort handler ──
  const handleSort = useCallback((column: string, direction: 'asc' | 'desc') => {
    const col = column as ColumnKey
    setSortColumnRaw(col)
    setSortDirectionRaw(direction)
    saveSort({ column: col, direction })
  }, [])

  // ── Row actions ──
  const handleRowApprove = useCallback(async (agentId: string) => {
    const permission = findPermissionForAgent(agentId)
    if (permission) {
      await storeRespondToPermission(agentId, permission.id, 'once')
    }
  }, [findPermissionForAgent, storeRespondToPermission])

  const handleRowReply = useCallback((agentId: string) => {
    setSelectedAgentId(agentId)
  }, [])

  const handleRowStop = useCallback(async (agentId: string) => {
    await storeAbortAgent(agentId)
  }, [storeAbortAgent])

  const handleRowOpen = useCallback((agentId: string) => {
    setSelectedAgentId(agentId)
  }, [])

  const handleToggleLabel = useCallback((agentId: string, labelId: string) => {
    storeToggleLabel(agentId, labelId)
  }, [storeToggleLabel])

  const handleClearLabels = useCallback((agentId: string) => {
    storeClearLabels(agentId)
  }, [storeClearLabels])

  const handleReplaceLabel = useCallback((agentId: string, oldLabelId: string, newLabelId: string) => {
    storeReplaceLabel(agentId, oldLabelId, newLabelId)
  }, [storeReplaceLabel])

  const handleDeleteLabel = useCallback(async (labelId: string): Promise<boolean> => {
    for (const agent of store.agents) {
      if (agent.labelIds.includes(labelId)) {
        storeToggleLabel(agent.id, labelId)
      }
    }
    return deleteLabel(labelId)
  }, [store.agents, storeToggleLabel, deleteLabel])

  const handleRemoveAgent = useCallback((agentId: string) => {
    const liveAgent = findLiveAgent(agentId)
    if (!liveAgent) return

    // Confirming a placeholder's removal would be asking about an agent that
    // never existed. Any worktree it did create is cleaned up by the store.
    if (!liveAgent.pending) {
      const confirmMessage = liveAgent.isWorktree
        ? `Remove ${liveAgent.name}? This will clean up the worktree and remove the agent from the UI.`
        : `Remove ${liveAgent.name} from the UI?`

      if (!window.confirm(confirmMessage)) return
    }

    storeRemoveAgent(agentId)
    clearLaunchRecovery(liveAgent.launchId ?? agentId)

    if (selectedAgentId === agentId) {
      setSelectedAgentId(null)
    }
  }, [findLiveAgent, selectedAgentId, storeRemoveAgent, clearLaunchRecovery])

  // ── Built-in command handlers ──
  const handleBuiltInCommand = useCallback(async (agentId: string, commandName: string, commandArgs: string): Promise<boolean> => {
    switch (commandName) {
      case 'model': {
        if (!commandArgs) {
          setModelPickerAgentId(agentId)
          setShowModelPicker(true)
          return true
        }
        // Direct model set: /model provider/model-id
        const updateResult = await window.api.updateConfig(agentId, { model: commandArgs })
        if (updateResult.ok) {
          storeSetAgentModel(agentId, commandArgs)
        } else {
          console.error('Failed to update model:', updateResult.error)
        }
        return true
      }

      case 'compact': {
        // Route through the store so /compact gets the same abort-if-busy,
        // spinner, and error-surfacing behavior as the in-drawer Compact buttons.
        await storeCompactSession(agentId)
        return true
      }

      case 'share': {
        const shareResult = await window.api.shareSession(agentId)
        if (shareResult.ok && shareResult.data) {
          const shareData = shareResult.data as { url?: string }
          if (shareData.url) {
            await window.api.openExternal(shareData.url)
          }
        } else if (!shareResult.ok) {
          window.alert(shareResult.error || 'Could not share this session.')
        }
        return true
      }

      case 'mcp': {
        setMcpAgentId(agentId)
        return true
      }

      case 'sessions': {
        setShowSessionBrowser(true)
        return true
      }

      default: {
        // Check if it's a custom command from the API (skills, /init, /review, etc.)
        const knownCommand = agentCommands.find((cmd) => cmd.command === `/${commandName}`)
        if (knownCommand) {
          await storeExecuteCommand(agentId, commandName, commandArgs, knownCommand.model)
          return true
        }
        return false
      }
    }
  }, [agentCommands, storeSetAgentModel, storeExecuteCommand, storeCompactSession])

  // ── Detail drawer actions ──
  const handleSendMessage = useCallback(async (text: string, attachments?: Array<{ mime: string; dataUrl: string; filename?: string }>) => {
    if (!selectedAgentId) return
    const trimmedText = text.trim()

    // If there's a single pending question that accepts custom input, route chat as a reply
    if (selectedQuestion && trimmedText && selectedQuestion.questions.length === 1) {
      const q = selectedQuestion.questions[0]
      if (q.custom !== false) {
        await storeReplyToQuestion(selectedAgentId, selectedQuestion.id, [[trimmedText]])
        return
      }
    }

    if (trimmedText === NEW_AGENT_COMMAND || trimmedText.startsWith(`${NEW_AGENT_COMMAND} `)) {
      const followUpPrompt = trimmedText.slice(NEW_AGENT_COMMAND.length).trim() || undefined
      await storeResetSession(selectedAgentId, followUpPrompt)
      return
    }

    // Check if input is a slash command (other than /new which is handled above)
    const parsed = parseSlashCommand(trimmedText)
    if (parsed) {
      const handled = await handleBuiltInCommand(selectedAgentId, parsed.name, parsed.args)
      if (handled) return
    }

    // Check for @agentname mentions — extract agent name and strip from text
    const agentMatch = trimmedText.match(AGENT_MENTION_REGEX)
    if (agentMatch) {
      const mentionedAgent = agentMatch[1]
      const isKnownAgent = agentConfigs.some((cfg) => cfg.name === mentionedAgent)
      if (isKnownAgent) {
        const cleanText = trimmedText.replace(AGENT_MENTION_REGEX, '').trim()
        await storeSendMessage(selectedAgentId, cleanText || trimmedText, mentionedAgent, attachments)
        return
      }
    }

    await storeSendMessage(selectedAgentId, text, undefined, attachments)
  }, [agentConfigs, handleBuiltInCommand, selectedAgentId, selectedQuestion, storeSendMessage, storeReplyToQuestion, storeResetSession])

  const handleApprove = useCallback(async (permissionId: string) => {
    if (!selectedAgentId) return
    await storeRespondToPermission(selectedAgentId, permissionId, 'once')
  }, [selectedAgentId, storeRespondToPermission])

  const handleApproveAlways = useCallback(async (permissionId: string) => {
    if (!selectedAgentId) return
    await storeRespondToPermission(selectedAgentId, permissionId, 'always')
  }, [selectedAgentId, storeRespondToPermission])

  const handleDeny = useCallback(async (permissionId: string) => {
    if (!selectedAgentId) return
    await storeRespondToPermission(selectedAgentId, permissionId, 'reject')
  }, [selectedAgentId, storeRespondToPermission])

  const handleReplyQuestion = useCallback(async (answers: string[][]) => {
    if (!selectedAgentId || !selectedQuestion) return
    await storeReplyToQuestion(selectedAgentId, selectedQuestion.id, answers)
  }, [selectedAgentId, selectedQuestion, storeReplyToQuestion])

  const handleRejectQuestion = useCallback(async () => {
    if (!selectedAgentId || !selectedQuestion) return
    await storeRejectQuestion(selectedAgentId, selectedQuestion.id)
  }, [selectedAgentId, selectedQuestion, storeRejectQuestion])

  const handleAbort = useCallback(async () => {
    if (!selectedAgentId) return
    await storeAbortAgent(selectedAgentId)
  }, [selectedAgentId, storeAbortAgent])

  const handleCloseDrawer = useCallback(() => setSelectedAgentId(null), [])

  const handleDrawerApprove = useCallback(() => {
    if (selectedPermission) handleApprove(selectedPermission.id)
  }, [selectedPermission, handleApprove])

  const handleDrawerApproveAlways = useCallback(() => {
    if (selectedPermission) handleApproveAlways(selectedPermission.id)
  }, [selectedPermission, handleApproveAlways])

  const handleDrawerDeny = useCallback(() => {
    if (selectedPermission) handleDeny(selectedPermission.id)
  }, [selectedPermission, handleDeny])

  const handleDrawerRemove = useCallback(() => {
    if (selectedAgentId) void handleRemoveAgent(selectedAgentId)
  }, [selectedAgentId, handleRemoveAgent])

  const handleDrawerChangeModel = useCallback(async (modelPath: string, variant?: string): Promise<boolean> => {
    if (!selectedAgentId) return false
    const result = await window.api.updateConfig(selectedAgentId, {
      model: modelPath,
      variant: variant ?? null
    })
    if (!result.ok) {
      console.error('Failed to set model:', result.error)
      return false
    }
    storeSetAgentModel(selectedAgentId, modelPath, variant)
    return true
  }, [selectedAgentId, storeSetAgentModel])

  const handleDrawerToggleLabel = useCallback((labelId: string) => {
    if (selectedAgentId) handleToggleLabel(selectedAgentId, labelId)
  }, [selectedAgentId, handleToggleLabel])

  const handleDrawerClearLabels = useCallback(() => {
    if (selectedAgentId) handleClearLabels(selectedAgentId)
  }, [selectedAgentId, handleClearLabels])

  const handleDrawerSetPrUrl = useCallback((prUrl: string | null) => {
    if (selectedAgentId) storeSetPrUrl(selectedAgentId, prUrl)
  }, [selectedAgentId, storeSetPrUrl])

  const handleDismissError = useCallback(() => {
    if (selectedAgentId) storeDismissAgentError(selectedAgentId)
  }, [selectedAgentId, storeDismissAgentError])

  const handleCompactSession = useCallback(() => {
    if (selectedAgentId) void storeCompactSession(selectedAgentId)
  }, [selectedAgentId, storeCompactSession])

  // Recovery path for sessions too large to compact: start a fresh session in
  // the same worktree and ask the new agent to reconstruct context from git.
  // The worktree still has all the uncommitted work; only the chat transcript
  // is reset.
  const handleStartFreshSession = useCallback(async () => {
    if (!selectedAgentId) return

    const reconstructionPrompt = `The previous session in this worktree hit a context overflow and was closed. This is a fresh start with no prior conversation history.

Please reconstruct the current state of the work by:
1. Running \`git status\` and \`git diff\` to see uncommitted changes
2. Running \`git log --oneline -20\` to see recent commits on this branch
3. Reading any SCRATCHPAD.md, plan.md, or similar working notes at the repo root

Then give me a brief summary of what the previous session was working on and where it left off. Don't start new work yet — just orient yourself and wait for my next instruction.`

    await storeResetSession(selectedAgentId, reconstructionPrompt)
  }, [selectedAgentId, storeResetSession])

  const handleCreatePr = useCallback(async () => {
    if (!selectedAgentId) return
    await storeSendMessage(selectedAgentId, loadSettings().createPrPrompt, undefined, undefined, 'Create PR')
  }, [selectedAgentId, storeSendMessage])

  const handleQuickAction = useCallback(async (action: QuickAction) => {
    if (!selectedAgentId) return
    // Route through handleSendMessage so slash commands are executed properly
    await handleSendMessage(action.prompt)
  }, [selectedAgentId, handleSendMessage])

  const handleOpenInEditor = useCallback(() => {
    if (!selectedAgentId) return
    const liveAgent = findLiveAgent(selectedAgentId)
    if (!liveAgent) return
    openDirectoryInEditor(liveAgent.directory)
  }, [selectedAgentId, findLiveAgent])

  const handleOpenWorkspace = useCallback((filePath?: string) => {
    if (!selectedAgentId) return
    setWorkspaceInitialFile(filePath ?? null)
    setWorkspaceAgentId(selectedAgentId)
  }, [selectedAgentId])

  const handleCloseWorkspace = useCallback(() => {
    setWorkspaceAgentId(null)
    setWorkspaceInitialFile(null)
  }, [])

  /** Send a message to the agent whose Workspace view is currently open. Used
   *  by the highlight-to-ask popover so quoted citations flow through the
   *  normal send pipeline (history, /commands, @mentions).
   *
   *  When `returnToTranscript` is true we pop the drawer to the transcript
   *  scrolled all the way to the bottom — 'bottom' (vs 'last-user-message')
   *  matters because the citation has a long quoted block and landing at
   *  the *top* of that message would push the agent's incoming reply
   *  offscreen. When false, the workspace stays open and the user can keep
   *  reviewing while the reply streams in the (hidden) drawer behind. */
  const handleWorkspaceSendMessage = useCallback(async (text: string, options: { returnToTranscript: boolean }) => {
    if (!workspaceAgentId) return
    await storeSendMessage(workspaceAgentId, text)
    if (options.returnToTranscript) {
      setSelectedAgentId(workspaceAgentId, 'bottom')
    }
  }, [workspaceAgentId, storeSendMessage, setSelectedAgentId])

  const workspaceAgent = useMemo(() => {
    if (!workspaceAgentId) return null
    return store.agents.find((agent) => agent.id === workspaceAgentId) ?? null
  }, [workspaceAgentId, store.agents])

  const handleOpenTerminalForDrawer = useCallback(() => {
    if (!selectedAgentId) return
    const liveAgent = findLiveAgent(selectedAgentId)
    if (!liveAgent) return
    const settings = loadSettings()
    window.api.openTerminal({ path: liveAgent.directory, terminal: settings.terminal })
  }, [selectedAgentId, findLiveAgent])

  const handleCreatePrForAgent = useCallback(async (agentId: string) => {
    await store.sendMessage(agentId, loadSettings().createPrPrompt, undefined, undefined, 'Create PR')
  }, [store])

  const handleQuickActionForAgent = useCallback(async (agentId: string, action: QuickAction) => {
    const parsed = parseSlashCommand(action.prompt)
    if (parsed) {
      const commands = await store.listCommands(agentId)
      const commandModel = commands?.find((command) => command.name === parsed.name)?.model
      await store.executeCommand(agentId, parsed.name, parsed.args, commandModel)
      return
    }
    await store.sendMessage(agentId, action.prompt.trim(), undefined, undefined, action.label)
  }, [store])

  const handleOpenTerminal = useCallback((agentId: string) => {
    const liveAgent = findLiveAgent(agentId)
    if (!liveAgent) return
    const settings = loadSettings()
    window.api.openTerminal({ path: liveAgent.directory, terminal: settings.terminal })
  }, [findLiveAgent])

  const handleOpenInEditorForAgent = useCallback((agentId: string) => {
    const liveAgent = findLiveAgent(agentId)
    if (!liveAgent) return
    openDirectoryInEditor(liveAgent.directory)
  }, [findLiveAgent])

  // ── Launch modal actions ──
  /**
   * Runs a launch to completion. Cold launches spend seconds spawning a runtime
   * and creating a worktree, so this never blocks the modal — the caller kicks
   * it off against an already-visible placeholder row (`launchId`) and failures
   * land on that row instead of propagating.
   */
  const runLaunch = useCallback(async (
    launchId: string,
    workspace: { directory?: string },
    directory: string,
    prompt?: string,
    title?: string,
    model?: string,
    modelVariant?: string,
    worktreeStrategy?: string,
    attachments?: Array<{ mime: string; dataUrl: string; filename?: string }>,
    freshWorktreeConfig?: FreshWorktreeConfig,
    importSession?: ImportSessionConfig,
    labelIds?: string[],
    prUrl?: string,
    runtimeMajor?: OpenCodeMajor
  ) => {
    let launchDirectory = workspace.directory ?? directory
    // Auto-selecting the new agent is only welcome if the user hasn't moved on
    // while the launch ran.
    const epochAtStart = selectionEpochRef.current
    const selectNewAgent = (agentId: string): void => {
      if (selectionEpochRef.current === epochAtStart) setSelectedAgentId(agentId)
    }

    const sendInitialPrompt = async (agentId: string, send: () => Promise<{ ok: boolean; error?: string } | undefined>) => {
      try {
        const result = await send()
        if (!result?.ok) throw new Error(result?.error || 'Could not confirm prompt submission')
      } catch (error) {
        console.error('[App] Initial prompt failed for', agentId, error)
        store.failInitialPrompt(agentId, String(error))
      }
    }

    if (worktreeStrategy === 'new-worktree' && !workspace.directory) {
      const repoRootResult = await window.api.getRepoRoot(directory)
      if (!repoRootResult.ok || !repoRootResult.data) {
        throw new Error(repoRootResult.error || 'Failed to resolve repo root')
      }

      const directoryParts = directory.replace(/\/$/, '').split('/').filter(Boolean)
      const projectSlug = sanitizeSlugSegment(directoryParts[directoryParts.length - 1] ?? 'project', 'project')
      const taskSource = title?.trim() || prompt?.trim() || (importSession ? importSession.sessionTitle : 'agent')
      const taskSlug = sanitizeSlugSegment(taskSource, 'agent')

      const worktreeResult = freshWorktreeConfig?.enabled
        ? await window.api.createFreshWorktree({
            repoRoot: repoRootResult.data,
            projectSlug,
            taskSlug,
            baseRef: freshWorktreeConfig.baseBranch || undefined
          })
        : await window.api.createWorktree({
            repoRoot: repoRootResult.data,
            projectSlug,
            taskSlug
          })

      if (!worktreeResult.ok || !worktreeResult.data) {
        throw new Error(worktreeResult.error || 'Failed to create worktree')
      }

      launchDirectory = worktreeResult.data.worktreePath
      workspace.directory = launchDirectory
      // The worktree exists but no agent owns it yet. Record it so dismissing a
      // confirmed failed launch takes the directory with it.
      store.noteLaunchWorktree(launchId, repoRootResult.data, launchDirectory)
    }

    // If importing a session, create a fresh session in the new directory and
    // seed it with the prior conversation. OpenCode's session.fork can't honor
    // a target directory (the new session would inherit the source's cwd and
    // its events would never reach our renderer), so we replay instead.
    if (importSession) {
      const importResult = await requireLaunchSession(window.api.importSession({
        sourceSessionId: importSession.sessionId,
        sourceDirectory: importSession.sourceDirectory,
        sourceRuntimeMajor: importSession.sourceRuntimeMajor,
        targetDirectory: launchDirectory,
        runtimeMajor,
        title: title || undefined,
        model: model && model !== 'auto' ? model : undefined,
        modelVariant: modelVariant || undefined,
        launchId
      }))

      const agentId = importResult.data.id
      store.reconcileLaunch({ ...importResult.data, launchId })
      selectNewAgent(agentId)

      if (labelIds?.length) {
        for (const labelId of labelIds) store.toggleLabel(agentId, labelId)
      }

      if (model && model !== 'auto') {
        store.setAgentModel(agentId, model, modelVariant)
      }

      if (prompt?.trim() || attachments?.length) {
        await sendInitialPrompt(agentId, () => store.sendMessage(agentId, prompt?.trim() ?? '', undefined, attachments))
      }

      return
    }

    // Detect leading @agent mentions and /commands in the prompt.
    // Only leading tokens are treated as special syntax to avoid
    // false positives from @mentions mid-sentence.
    const trimmedPrompt = prompt?.trim() ?? ''
    const isSlashCommand = trimmedPrompt.startsWith('/')
    const leadingAgentMatch = trimmedPrompt.match(/^@(\w+)(?:\s|$)/)
    const needsPostLaunchHandling = isSlashCommand || !!leadingAgentMatch

    // If the prompt needs special handling, launch without it — the
    // runtime must exist before we can route commands or agent mentions.
    const launchPrompt = needsPostLaunchHandling ? undefined : (prompt || undefined)
    const result = await requireLaunchSession(store.launchAgent(
      launchDirectory, launchPrompt, title, model, modelVariant,
      needsPostLaunchHandling ? undefined : attachments, launchId, runtimeMajor
    ))

    const agentId = (result.data as { id: string }).id
    selectNewAgent(agentId)
    if (prUrl) store.setPrUrl(agentId, prUrl)

    if (labelIds?.length) {
      for (const labelId of labelIds) store.toggleLabel(agentId, labelId)
    }

    if (model && model !== 'auto') {
      store.setAgentModel(agentId, model, modelVariant)
    }

    if (result.initialPromptError) store.failInitialPrompt(agentId, result.initialPromptError)

    if (!needsPostLaunchHandling || !trimmedPrompt) return

    // Handle @agent mentions and /commands that were deferred from launch.
    // Only custom runtime commands apply — built-in drawer commands
    // (/new, /compact, /share, etc.) don't apply at launch time.
    await sendInitialPrompt(agentId, async () => {
      if (isSlashCommand) {
        const spaceIndex = trimmedPrompt.indexOf(' ')
        const commandName = spaceIndex === -1 ? trimmedPrompt.slice(1) : trimmedPrompt.slice(1, spaceIndex)
        const commandArgs = spaceIndex === -1 ? '' : trimmedPrompt.slice(spaceIndex + 1).trim()

        const runtimeCommands = await store.listCommands(agentId)
        const customCommand = runtimeCommands?.find((cmd: { name: string }) => cmd.name === commandName)
        if (customCommand) {
          return store.executeCommand(agentId, commandName, commandArgs, customCommand.model)
        }
        return store.sendMessage(agentId, trimmedPrompt, undefined, attachments)
      } else if (leadingAgentMatch) {
        const mentionedAgent = leadingAgentMatch[1]
        const configs = await store.listAgentConfigs(agentId)
        const isKnownAgent = configs?.some((cfg: { name: string }) => cfg.name === mentionedAgent)
        if (isKnownAgent) {
          const cleanText = trimmedPrompt.slice(leadingAgentMatch[0].length).trim()
          return store.sendMessage(agentId, cleanText || trimmedPrompt, mentionedAgent, attachments)
        }
        return store.sendMessage(agentId, trimmedPrompt, undefined, attachments)
      }
    })
  }, [store])

  /**
   * Entry point for the launch modal. Inserts the placeholder row and returns
   * immediately so the modal can close, then drives the launch in the
   * background. Deliberately not async — awaiting it would reintroduce the
   * lockout it exists to remove.
   */
  const handleLaunch = useCallback((
    directory: string,
    prompt?: string,
    title?: string,
    model?: string,
    modelVariant?: string,
    worktreeStrategy?: string,
    attachments?: Array<{ mime: string; dataUrl: string; filename?: string }>,
    freshWorktreeConfig?: FreshWorktreeConfig,
    importSession?: ImportSessionConfig,
    labelIds?: string[],
    prUrl?: string,
    runtimeMajor?: OpenCodeMajor
  ) => {
    const launchId = store.beginLaunch({
      directory,
      prompt,
      // Imports with no explicit title get main's fork title, so predict the
      // same string — otherwise the row renames itself on arrival.
      title: title || (importSession?.sessionTitle ? getForkedTitle(importSession.sessionTitle) : undefined)
    })

    if (prompt?.trim() || attachments?.length) {
      setLaunchDrafts((previous) => new Map(previous).set(launchId, { text: prompt ?? '', attachments }))
    }
    const workspace: { directory?: string } = {}
    const run = () => {
      void runLaunch(
        launchId, workspace, directory, prompt, title, model, modelVariant, worktreeStrategy,
        attachments, freshWorktreeConfig, importSession, labelIds, prUrl, runtimeMajor
      ).catch((error) => {
        console.error('[App] Launch failed:', error)
        const unconfirmed = error instanceof UnconfirmedLaunchError
        const message = error instanceof Error ? error.message : String(error)
        const placeholderFailed = store.failLaunch(launchId, message, unconfirmed)
        if (unconfirmed) {
          setLaunchDrafts((previous) => {
            const draft = previous.get(launchId)
            return draft ? new Map(previous).set(launchId, { ...draft, unconfirmed: true }) : previous
          })
        } else if (placeholderFailed) {
          setLaunchRetries((previous) => new Map(previous).set(launchId, () => {
            if (!store.restartLaunch(launchId)) return
            setLaunchRetries((retries) => {
              const next = new Map(retries)
              next.delete(launchId)
              return next
            })
            run()
          }))
        }
      })
    }
    run()
  }, [store, runLaunch])

  const { agents: liveAgents } = store
  useEffect(() => {
    for (const agent of liveAgents) {
      if (!agent.launchId) continue
      const draft = launchDrafts.get(agent.launchId)
      if (!draft) continue
      const confirmed = getMessagesForSession(agent.sessionId).some((message) => {
        if (message.role !== 'user' || message.id.startsWith(OPTIMISTIC_PREFIX)) return false
        const parts = message.parts.filter((part) => !part.synthetic && !part.id.startsWith(OPTIMISTIC_PREFIX))
        return parts.length > 0 && parts.filter((part) => part.type === 'file').length >= (draft.attachments?.length ?? 0)
      })
      if (confirmed) clearLaunchRecovery(agent.launchId)
    }
  }, [liveAgents, getMessagesForSession, launchDrafts, clearLaunchRecovery])

  const handleQuickLaunch = useCallback(async () => {
    if (quickLaunching) return
    setQuickLaunching(true)
    let launchId: string | undefined
    try {
      const homeResult = await window.api.getHomeDirectory()
      if (!homeResult.ok || !homeResult.data) {
        console.error('[App] Failed to get home directory:', homeResult.error)
        return
      }

      const title = `QuickStart-${Math.random().toString(36).slice(2, 10)}`
      // Same cold-start latency as the modal path, so show a placeholder row
      // instead of leaving the button spinning with nothing on screen. Once the
      // row is up the button is free again — progress is visible there.
      launchId = store.beginLaunch({ directory: homeResult.data, title })
      setQuickLaunching(false)
      const epochAtStart = selectionEpochRef.current
      const { model, modelVariant } = loadSettings()
      const result = await store.launchAgent(homeResult.data, undefined, title, model, modelVariant, undefined, launchId)

      if (!result?.ok) {
        store.failLaunch(launchId, result?.error || 'Failed to launch agent')
        return
      }
      if (!result.data) {
        store.discardLaunch(launchId)
        return
      }

      const agentId = (result.data as { id: string }).id
      if (selectionEpochRef.current === epochAtStart) setSelectedAgentId(agentId)
    } catch (error) {
      console.error('[App] Quick launch failed:', error)
      if (launchId) store.failLaunch(launchId, error instanceof Error ? error.message : String(error))
    } finally {
      setQuickLaunching(false)
    }
  }, [store, quickLaunching])

  const handleResumeSession = useCallback(async (directory: string, sessionId: string, title: string, runtimeMajor?: OpenCodeMajor) => {
    const result = await window.api.resumeAgent({ directory, sessionId, title, runtimeMajor })
    if (!result?.ok) {
      throw new Error(result?.error ?? 'Failed to resume session')
    }
    if (result.data) {
      const data = result.data as { id: string }
      setSelectedAgentId(data.id)
    }
  }, [])

  const handleValidateDirectory = useCallback(async (dir: string): Promise<boolean> => {
    if (!dir.trim()) return false
    try {
      const result = await window.api.validateDirectory(dir.trim())
      return result.ok && result.data === true
    } catch {
      return false
    }
  }, [])

  // ── Keyboard navigation ──
  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (mcpAgentId || workspaceAgentId) return

      // Don't intercept when typing in an input
      const target = event.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return

      // Cmd+K -> command palette
      if (event.key === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        setShowCommandPalette((prev) => !prev)
        return
      }

      // Cmd+E -> open Workspace code review for the selected agent
      if (event.key === 'e' && (event.metaKey || event.ctrlKey)) {
        if (selectedAgentId) {
          event.preventDefault()
          setWorkspaceInitialFile(null)
          setWorkspaceAgentId(selectedAgentId)
        }
        return
      }

      if (event.key === 'Escape') {
        if (showCommandPalette) {
          setShowCommandPalette(false)
          return
        }
        if (showSessionBrowser) {
          setShowSessionBrowser(false)
          return
        }
        if (showSettings) {
          setShowSettings(false)
          return
        }
        if (showLaunchModal) {
          setShowLaunchModal(false)
          return
        }
        if (selectedAgentId) {
          setSelectedAgentId(null)
          return
        }
        return
      }

      if (event.key === '/' && !event.metaKey && !event.ctrlKey) {
        event.preventDefault()
        const searchInput = document.querySelector<HTMLInputElement>('input[placeholder="Filter agents..."]')
        searchInput?.focus()
        return
      }

      // Q -> quick launch
      if (event.key === 'q' || event.key === 'Q') {
        if (!showLaunchModal && !showSettings && !showSessionBrowser) {
          void handleQuickLaunch()
        }
        return
      }

      // L -> open launch modal
      if (event.key === 'l' || event.key === 'L') {
        if (!showLaunchModal && !showSettings && !showSessionBrowser) {
          setShowLaunchModal(true)
        }
        return
      }

      // R -> open session browser (resume)
      if (event.key === 'r' || event.key === 'R') {
        if (!showLaunchModal && !showSettings && !showSessionBrowser) {
          setShowSessionBrowser(true)
        }
        return
      }

      // N -> jump to next urgent agent
      if (event.key === 'n' || event.key === 'N') {
        const urgentAgent = filteredAgents.find(
          (agent) => agent.status === 'needs_input' || agent.status === 'needs_approval'
        )
        if (urgentAgent) {
          setSelectedAgentId(urgentAgent.id)
        }
        return
      }

      // J/K -> navigate rows
      if (event.key === 'j' || event.key === 'k') {
        const currentIndex = selectableAgents.findIndex((agent) => agent.id === selectedAgentId)
        let nextIndex: number
        if (event.key === 'j') {
          nextIndex = currentIndex < selectableAgents.length - 1 ? currentIndex + 1 : 0
        } else {
          nextIndex = currentIndex > 0 ? currentIndex - 1 : selectableAgents.length - 1
        }
        setSelectedAgentId(selectableAgents[nextIndex]?.id ?? null)
        return
      }

      // Enter -> open selected agent detail
      if (event.key === 'Enter' && selectedAgentId) {
        // Already selected, this ensures the drawer opens
        setSelectedAgentId(selectedAgentId)
        return
      }

      // A -> approve selected agent's permission
      if (event.key === 'a' || event.key === 'A') {
        if (selectedAgentId) {
          const permission = findPermissionForAgent(selectedAgentId)
          if (permission) {
            store.respondToPermission(selectedAgentId, permission.id, 'once')
          }
        }
        return
      }

      // D -> deny selected agent's permission
      if (event.key === 'd' || event.key === 'D') {
        if (selectedAgentId) {
          const permission = findPermissionForAgent(selectedAgentId)
          if (permission) {
            store.respondToPermission(selectedAgentId, permission.id, 'reject')
          }
        }
        return
      }

      // S -> stop selected agent
      if (event.key === 's' || event.key === 'S') {
        if (selectedAgentId) {
          store.abortAgent(selectedAgentId)
        }
        return
      }
    },
    [filteredAgents, selectableAgents, selectedAgentId, showLaunchModal, showSettings, showCommandPalette, showSessionBrowser, mcpAgentId, workspaceAgentId, findPermissionForAgent, store, handleQuickLaunch]
  )

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleKeyDown])

  return (
    <div className="flex flex-col h-full">
      <TopBar
        runningCount={counts.running}
        blockedCount={counts.blocked}
        idleCount={counts.idle}
        onLaunch={() => setShowLaunchModal(true)}
        onQuickLaunch={handleQuickLaunch}
        quickLaunching={quickLaunching}
        onOpenCommandPalette={() => setShowCommandPalette(true)}
        onSettings={() => setShowSettings(true)}
      />

      {updateInfo && (
        <div className="flex items-center justify-between px-4 py-1.5 bg-kumo-brand/10 border-b border-kumo-brand/20 text-xs text-kumo-brand shrink-0">
          <span>
            Update available: <strong>v{updateInfo.latestVersion}</strong> (current: v{updateInfo.currentVersion}).
            Run <code className="font-mono bg-kumo-fill px-1 py-0.5 rounded text-[10px]">npm update -g oc-orchestrator</code> to update.
          </span>
          <button
            type="button"
            onClick={() => setUpdateInfo(null)}
            className="text-kumo-subtle hover:text-kumo-default ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {showInterruptBanner && (
        <InterruptBanner
          interrupts={displayInterrupts}
          onReviewAll={() => setFilter((prev) => ({ ...prev, statuses: new Set<StatusFilter>(['blocked']), excludeStatuses: new Set() }))}
          onDismiss={() => setDismissedInterruptIds(new Set(displayInterrupts.map((i) => i.id)))}
        />
      )}

      <FilterBar
        filter={filter}
        onCycleStatus={(status) => {
          setFilter((prev) => {
            const { include, exclude } = cycleFilter(prev.statuses, prev.excludeStatuses, status)
            return { ...prev, statuses: include, excludeStatuses: exclude }
          })
        }}
        onCycleLabel={(label) => {
          setFilter((prev) => {
            const { include, exclude } = cycleFilter(prev.labels, prev.excludeLabels, label)
            return { ...prev, labels: include, excludeLabels: exclude }
          })
        }}
        onCycleProject={(project) => {
          setFilter((prev) => {
            const { include, exclude } = cycleFilter(prev.projects, prev.excludeProjects, project)
            return { ...prev, projects: include, excludeProjects: exclude }
          })
        }}
        onClearFilters={() => setFilter(EMPTY_FILTER)}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        counts={counts}
        labelCounts={labelCounts}
        allLabels={allLabels}
        projects={projectNames}
        visibleColumns={visibleColumns}
        onToggleColumn={(key) => {
          setVisibleColumns((prev) => {
            const next = new Set(prev)
            if (next.has(key)) {
              if (next.size > 1) next.delete(key)
            } else {
              next.add(key)
            }
            return next
          })
        }}
      />

      {store.initializing ? (
        <div className="flex-1 flex items-center justify-center">
          <div className="flex flex-col items-center gap-3 text-kumo-subtle">
            <div className="h-5 w-5 border-2 border-kumo-subtle/30 border-t-kumo-subtle rounded-full animate-spin" />
            <span className="text-sm">Restoring agents...</span>
          </div>
        </div>
      ) : (
        <FleetTable
          agents={filteredAgents}
          selectedId={selectedAgentId}
          onSelect={setSelectedAgentId}
          sortColumn={sortColumn}
          sortDirection={sortDirection}
          onSort={handleSort}
          onApprove={handleRowApprove}
          onReply={handleRowReply}
          onStop={handleRowStop}
          onOpen={handleRowOpen}
          onRemove={handleRemoveAgent}
          launchRetries={launchRetries}
          onRename={storeRenameAgent}
          onOpenTerminal={handleOpenTerminal}
          onOpenInEditor={handleOpenInEditorForAgent}
          onCreatePr={handleCreatePrForAgent}
          onQuickAction={handleQuickActionForAgent}
          onSetPrUrl={storeSetPrUrl}
          onChangeModel={(agentId) => {
            setModelPickerAgentId(agentId)
            setShowModelPicker(true)
          }}
          onToggleLabel={handleToggleLabel}
          onClearLabels={handleClearLabels}
          onReplaceLabel={handleReplaceLabel}
          allLabels={allLabels}
          onCreateLabel={createLabel}
          onDeleteLabel={handleDeleteLabel}
          visibleColumns={visibleColumns}
          columnWidths={columnWidths}
          onColumnResize={handleColumnResize}
          onColumnResetWidth={handleColumnResetWidth}
        />
      )}

      <StatusBar
        agentCount={displayAgents.length}
        projectCount={projectNames.length}
        healthy={store.healthy}
        version={appVersion}
      />

      {selectedAgent && (
        <DetailDrawer
          key={selectedAgent.id}
          agent={selectedAgent}
          workspacePath={selectedWorkspacePath}
          messages={selectedMessages}
          permission={selectedPermission}
          question={selectedQuestion}
          files={selectedFiles}
          tools={selectedTools}
          todos={selectedTodos}
          events={selectedEvents}
          commands={agentCommands}
          agentConfigs={agentConfigs}
          scrollRequest={drawerScrollRequest}
          onClose={handleCloseDrawer}
          onSendMessage={handleSendMessage}
          initialPromptDraft={selectedAgent.lastError || selectedLaunchDraft?.unconfirmed ? selectedLaunchDraft : undefined}
          onApprove={selectedPermission ? handleDrawerApprove : undefined}
          onApproveAlways={selectedPermission ? handleDrawerApproveAlways : undefined}
          onDeny={selectedPermission ? handleDrawerDeny : undefined}
          onReplyQuestion={selectedQuestion ? handleReplyQuestion : undefined}
          onRejectQuestion={selectedQuestion ? handleRejectQuestion : undefined}
          onAbort={handleAbort}
          onRemove={handleDrawerRemove}
           onCreatePr={handleCreatePr}
           onQuickAction={handleQuickAction}
           onOpenQuickActionSettings={() => { setSettingsTab('quick-actions'); setShowSettings(true) }}
           onSetPrUrl={handleDrawerSetPrUrl}
           onOpenInEditor={handleOpenInEditor}
           onOpenWorkspace={handleOpenWorkspace}
          onChangeModel={handleDrawerChangeModel}
          onOpenTerminal={handleOpenTerminalForDrawer}
          onToggleLabel={handleDrawerToggleLabel}
          onClearLabels={handleDrawerClearLabels}
          allLabels={allLabels}
          onCreateLabel={createLabel}
          onDeleteLabel={handleDeleteLabel}
          onDismissError={handleDismissError}
          onCompact={handleCompactSession}
          onStartFreshSession={handleStartFreshSession}
        />
      )}

      {showLaunchModal && (
        <LaunchModal
          onClose={() => setShowLaunchModal(false)}
          onLaunch={handleLaunch}
          onSelectDirectory={store.selectDirectory}
          onValidateDirectory={handleValidateDirectory}
          knownDirectories={store.agents.map((a) => ({
            name: a.projectName,
            directory: a.directory,
            isWorktree: a.isWorktree
          }))}
          commands={launchCommands}
          agentConfigs={launchAgentConfigs}
          allLabels={allLabels}
          onCreateLabel={createLabel}
        />
      )}

      {showSessionBrowser && (
        <SessionBrowser
          onClose={() => setShowSessionBrowser(false)}
          onResume={handleResumeSession}
          onSelectDirectory={store.selectDirectory}
          knownDirectories={store.agents.map((a) => ({
            name: a.projectName,
            directory: a.directory,
            isWorktree: a.isWorktree
          }))}
        />
      )}

      {showSettings && (
        <SettingsModal onClose={() => { setShowSettings(false); setSettingsTab('general') }} initialTab={settingsTab} commands={agentCommands} />
      )}

      {showModelPicker && modelPickerAgentId && (
        <ModelPickerModal
          agentId={modelPickerAgentId}
          currentModel={displayAgents.find((a) => a.id === modelPickerAgentId)?.model
            ?? liveAgentsAsRuntimes.find((a) => a.id === modelPickerAgentId)?.model}
          currentVariant={store.agents.find((a) => a.id === modelPickerAgentId)?.variant}
          onClose={() => { setShowModelPicker(false); setModelPickerAgentId(null) }}
          onSelect={async (modelPath, variant) => {
            if (!modelPickerAgentId) return
            const result = await window.api.updateConfig(modelPickerAgentId, { model: modelPath, variant: variant ?? null })
            if (result.ok) {
              store.setAgentModel(modelPickerAgentId, modelPath, variant)
              setShowModelPicker(false)
              setModelPickerAgentId(null)
            } else {
              console.error('Failed to set model:', result.error)
            }
          }}
        />
      )}

      {mcpAgentId && (
        <McpModal
          key={`mcp:${mcpAgentId}`}
          agentId={mcpAgentId}
          onClose={() => setMcpAgentId(null)}
        />
      )}

      {workspaceAgent && (
        <WorkspaceView
          agentId={workspaceAgent.id}
          agentName={workspaceAgent.name}
          projectName={workspaceAgent.projectName}
          branchName={workspaceAgent.branchName}
          agentStatus={workspaceAgent.status}
          initialFilePath={workspaceInitialFile}
          onClose={handleCloseWorkspace}
          onSendMessage={handleWorkspaceSendMessage}
        />
      )}

      {showCommandPalette && (
        <CommandPalette
          agents={displayAgents.filter((agent) => !agent.pending).map((agent) => ({
            id: agent.id,
            name: agent.name,
            projectName: agent.projectName,
            status: agent.status
          }))}
          onClose={() => setShowCommandPalette(false)}
          onSelectAgent={(agentId) => {
            setSelectedAgentId(agentId)
            setShowCommandPalette(false)
          }}
          onLaunchAgent={() => {
            setShowCommandPalette(false)
            setShowLaunchModal(true)
          }}
          onResumeSession={() => {
            setShowCommandPalette(false)
            setShowSessionBrowser(true)
          }}
          onOpenSettings={() => {
            setShowCommandPalette(false)
            setShowSettings(true)
          }}
          onFilterChange={(updater) => {
            setFilter(updater)
            setShowCommandPalette(false)
          }}
          onStopAll={async () => {
            const running = store.agents.filter((liveAgent) => liveAgent.status === 'running' || liveAgent.status === 'needs_approval' || liveAgent.status === 'needs_input')
            await Promise.allSettled(running.map((liveAgent) => store.abortAgent(liveAgent.id)))
          }}
          onApproveAll={async () => {
            const blocked = store.agents.filter((liveAgent) => liveAgent.status === 'needs_approval')
            await Promise.allSettled(blocked.map((liveAgent) => {
              const permission = findPermissionForAgent(liveAgent.id)
              if (permission) return store.respondToPermission(liveAgent.id, permission.id, 'once')
              return Promise.resolve()
            }))
          }}
        />
      )}
    </div>
  )
}

function formatTimeAgo(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return 'just now'
  const seconds = Math.floor((Date.now() - timestamp) / 1000)
  if (seconds < 5) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ago`
}
