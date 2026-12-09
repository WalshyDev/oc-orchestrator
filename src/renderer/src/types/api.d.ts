import type { JobInfo, ShellOutputOutput } from '@opencode/client'
import type { ProjectSettings, WorktreeStrategy } from '../../../shared/project'
import type { SessionListEntry, SessionListPage } from '../../../shared/session-browser'
import type { AgentFolder, FolderSnapshot } from '../../../shared/folders'
import type { OpenCodeInstallation, OpenCodeMajor } from '../../../shared/opencode'

export type { SessionListEntry } from '../../../shared/session-browser'
export type { ProjectSettings, WorktreeStrategy }

export interface IpcResult<T = unknown> {
  ok: boolean
  data?: T
  error?: string
}

export interface AgentTodoPayload {
  content: string
  status: string
  priority: string
}

export interface MessageAttachment {
  id?: string
  mime: string
  dataUrl: string
  filename?: string
}

export interface OrchestratorApi {
  launchAgent: (options: { directory: string; prompt?: string; title?: string; model?: string; modelVariant?: string; runtimeMajor?: OpenCodeMajor; attachments?: MessageAttachment[]; launchId?: string }) => Promise<IpcResult & { retryable?: boolean; initialPromptError?: string }>
  sendMessage: (agentId: string, text: string, agent?: string, attachments?: MessageAttachment[]) => Promise<IpcResult>
  respondToPermission: (agentId: string, permissionId: string, response: 'once' | 'always' | 'reject') => Promise<IpcResult>
  abortAgent: (agentId: string) => Promise<IpcResult>
  recoverStalledAgent: (agentId: string, resumePrompt: string, observedLastActivityAt: number, recoverIdleSession?: boolean) => Promise<IpcResult<'recovered' | 'superseded' | 'blocked' | 'idle' | 'completed' | 'errored' | 'timeout'>>
  removeAgent: (agentId: string) => Promise<IpcResult>
  resetSession: (agentId: string, prompt?: string) => Promise<IpcResult>
  getMessages: (agentId: string) => Promise<IpcResult>
  getBackgroundShellOutput: (agentId: string, shellID: string, cursor: number) => Promise<IpcResult<ShellOutputOutput['data']>>
  getTodos: (agentId: string) => Promise<IpcResult<AgentTodoPayload[]>>
  getChildSessions: (agentId: string) => Promise<IpcResult>
  listCommands: (agentId: string) => Promise<IpcResult>
  executeCommand: (agentId: string, command: string, args: string) => Promise<IpcResult>
  getConfig: (agentId: string) => Promise<IpcResult>
  updateConfig: (agentId: string, config: Record<string, unknown>) => Promise<IpcResult>
  getProviders: (agentId: string) => Promise<IpcResult>
  getMcpStatus: (agentId: string) => Promise<IpcResult>
  connectMcp: (agentId: string, name: string) => Promise<IpcResult>
  disconnectMcp: (agentId: string, name: string) => Promise<IpcResult>
  signInMcp: (agentId: string, name: string) => Promise<IpcResult>
  cancelMcpSignIn: () => Promise<IpcResult>
  compactSession: (agentId: string) => Promise<IpcResult>
  shareSession: (agentId: string) => Promise<IpcResult>
  listAgentConfigs: (agentId: string) => Promise<IpcResult>
  listTools: (agentId: string) => Promise<IpcResult>
  sendMessageWithModel: (agentId: string, text: string, providerID: string, modelID: string, attachments?: MessageAttachment[]) => Promise<IpcResult>
  listSessions: (directory: string, limit?: number, runtimeMajor?: OpenCodeMajor) => Promise<IpcResult<SessionListPage>>
  getSessionFirstPrompt: (directory: string, sessionId: string, runtimeMajor?: OpenCodeMajor) => Promise<IpcResult<string>>
  listSessionsByProject: (projectDirectory: string, runtimeMajor?: OpenCodeMajor) => Promise<IpcResult<SessionListEntry[]>>
  importSession: (options: {
    sourceSessionId: string
    sourceDirectory: string
    sourceRuntimeMajor?: OpenCodeMajor
    targetDirectory: string
    runtimeMajor?: OpenCodeMajor
    title?: string
    model?: string
    modelVariant?: string
    launchId?: string
  }) => Promise<IpcResult<AgentLaunchedPayload> & { retryable?: boolean }>
  resumeAgent: (options: { directory: string; sessionId: string; title?: string; runtimeMajor?: OpenCodeMajor; expectedAgentId?: string }) => Promise<IpcResult>
  listAgents: () => Promise<IpcResult<ListAgentsPayload>>
  isAgentsRestored: () => Promise<IpcResult<boolean>>
  updateAgentMeta: (agentId: string, meta: { displayName?: string; taskSummary?: string; persistedStatus?: string; labelIds?: string[]; prUrl?: string }) => Promise<IpcResult>
  getStatuses: (runtimeId?: string) => Promise<IpcResult<AgentStatusesPayload>>
  replyToQuestion: (agentId: string, requestId: string, answers: string[][]) => Promise<IpcResult>
  rejectQuestion: (agentId: string, requestId: string) => Promise<IpcResult>
  listQuestions: () => Promise<IpcResult<PendingQuestionsPayload>>
  listPermissions: () => Promise<IpcResult<PendingPermissionsPayload>>
  listOpenCodeInstallations: () => Promise<IpcResult<OpenCodeInstallation[]>>
  listRuntimes: () => Promise<IpcResult>
  stopRuntime: (runtimeId: string) => Promise<IpcResult>
  listAllProviders: (directory?: string, runtimeMajor?: OpenCodeMajor) => Promise<IpcResult>
  getSystemConfig: (directory?: string, runtimeMajor?: OpenCodeMajor) => Promise<IpcResult>
  listAllCommands: () => Promise<IpcResult>
  listAllAgentConfigs: () => Promise<IpcResult>
  selectDirectory: () => Promise<IpcResult<string>>

  // ── Workspace Operations ──
  validateDirectory: (directory: string) => Promise<IpcResult<boolean>>
  validateGitRepo: (directory: string) => Promise<IpcResult<boolean>>
  getWorktreeRoot: () => Promise<IpcResult<string>>
  getRepoRoot: (directory: string) => Promise<IpcResult<string>>
  getCommonRepoRoot: (directory: string) => Promise<IpcResult<string>>
  createWorktree: (options: { repoRoot: string; projectSlug: string; taskSlug: string }) => Promise<IpcResult<{ worktreePath: string; branchName: string }>>
  createFreshWorktree: (options: { repoRoot: string; projectSlug: string; taskSlug: string; baseRef?: string }) => Promise<IpcResult<{ worktreePath: string; branchName: string; baseRef: string }>>
  getDefaultBranch: (repoRoot: string) => Promise<IpcResult<string>>
  removeWorktree: (options: { repoRoot: string; worktreePath: string }) => Promise<IpcResult>
  listWorktrees: (repoRoot: string) => Promise<IpcResult<WorktreeListEntry[]>>
  getWorktreeStatus: (worktreePath: string) => Promise<IpcResult<WorktreeStatus>>
  getGitStatus: (agentId: string) => Promise<IpcResult<GitStatusFile[]>>
  getGitDiff: (agentId: string, relativePath: string) => Promise<IpcResult<{ before: string; after: string }>>
  readFile: (agentId: string, relativePath: string) => Promise<IpcResult<FileReadPayload>>
  writeFile: (agentId: string, relativePath: string, content: string, expectedMtimeMs: number | null) => Promise<IpcResult<FileWritePayload>>
  watchFile: (agentId: string, subscriptionId: string, relativePath: string) => Promise<IpcResult>
  unwatchFile: (subscriptionId: string) => Promise<IpcResult>
  onFileChanged: (callback: (data: FileChangedPayload) => void) => () => void

  // ── Database: Projects ──
  listProjects: () => Promise<IpcResult<Project[]>>
  createProject: (options: { name: string; repoRoot: string }) => Promise<IpcResult<Project>>
  ensureProject: (options: { name: string; repoRoot: string }) => Promise<IpcResult<Project>>
  deleteProject: (projectId: string) => Promise<IpcResult<boolean>>
  updateProjectSettings: (options: { repoRoot: string; settings: ProjectSettings }) => Promise<IpcResult<Project>>

  // ── Database: Custom Labels ──
  listFolders: () => Promise<IpcResult<FolderSnapshot>>
  migrateFolders: (legacy: FolderSnapshot) => Promise<IpcResult<FolderSnapshot>>
  createFolder: (name: string) => Promise<IpcResult<AgentFolder>>
  renameFolder: (id: string, name: string) => Promise<IpcResult<AgentFolder>>
  deleteFolder: (id: string) => Promise<IpcResult>
  setAgentFolder: (agentId: string, folderId: string | null) => Promise<IpcResult>
  onFoldersChanged: (callback: (data: FolderSnapshot) => void) => () => void

  listCustomLabels: () => Promise<IpcResult<CustomLabelPayload[]>>
  createCustomLabel: (options: { id: string; name: string; colorKey: string }) => Promise<IpcResult<CustomLabelPayload>>
  updateCustomLabel: (options: { id: string; name: string; colorKey: string }) => Promise<IpcResult<CustomLabelPayload>>
  deleteCustomLabel: (labelId: string) => Promise<IpcResult<boolean>>

  // ── Database: Preferences ──
  getPreference: (key: string) => Promise<IpcResult<string | undefined>>
  setPreference: (key: string, value: string) => Promise<IpcResult>

  // ── Notifications ──
  getNotificationPreferences: () => Promise<IpcResult<NotificationPreferences>>
  setNotificationPreference: (eventType: NotifiableEventType, enabled: boolean) => Promise<IpcResult>
  getSoundEnabled: () => Promise<IpcResult<boolean>>
  setSoundEnabled: (enabled: boolean) => Promise<IpcResult>
  getPendingNotificationAgent: () => Promise<IpcResult<string | null>>

  // ── App Info ──
  getVersion: () => Promise<IpcResult<string>>
  getHomeDirectory: () => Promise<IpcResult<string>>
  setBadgeCount: (count: number) => Promise<IpcResult>

  // ── Shell Integration ──
  notifyAgentStatus: (agentId: string, status: string, agentName: string, projectName?: string, preview?: string) => Promise<IpcResult>
  openInEditor: (options: { path: string; editor: 'vscode' | 'cursor' | 'windsurf' | 'goland' | 'custom'; customCommand?: string }) => Promise<IpcResult>
  openTerminal: (options: { path: string; terminal?: string }) => Promise<IpcResult>
  openExternal: (url: string) => Promise<IpcResult>

  onEvent: (callback: (data: OpenCodeEventPayload) => void) => () => void
  onAgentLaunched: (callback: (data: AgentLaunchedPayload) => void) => () => void
  onAgentModelChanged: (callback: (data: AgentModelChangedPayload) => void) => () => void
  onAgentPrUrlUpdated: (callback: (data: AgentPrUrlUpdatedPayload) => void) => () => void
  onAgentLabelsUpdated: (callback: (data: { id: string; sessionId: string; labelIds: string[] }) => void) => () => void
  onExternalAttached: (callback: (data: ExternalAttachedPayload) => void) => () => void
  onSessionReset: (callback: (data: SessionResetPayload) => void) => () => void
  onRuntimeStarted: (callback: (data: RuntimeStartedPayload) => void) => () => void
  onRuntimeStopped: (callback: (data: { id: string }) => void) => () => void
  onEventError: (callback: (data: { runtimeId: string; error: string }) => void) => () => void
  onEventReconnected: (callback: (data: { runtimeId: string }) => void) => () => void
  onEventReconnectFailed: (callback: (data: { runtimeId: string; attempts: number; error: string }) => void) => () => void
  onUpdateAvailable: (callback: (data: { currentVersion: string; latestVersion: string }) => void) => () => void
  onNotificationSelectAgent: (callback: (data: { agentId: string }) => void) => () => void
  onAgentsRestored: (callback: () => void) => () => void
  onMenuOpenSettings: (callback: () => void) => () => void
}

export interface WorktreeListEntry {
  path: string
  head: string
  branch: string
}

export interface WorktreeStatus {
  dirty: boolean
  changedFiles: number
}

export interface GitStatusFile {
  path: string
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'unmerged' | 'typechange'
  staged: boolean
  unstaged: boolean
  additions?: number | null
  deletions?: number | null
}

export interface FileReadPayload {
  content: string
  mtimeMs: number
  size: number
  encoding: 'utf-8' | 'binary'
  truncated: boolean
}

export interface FileWritePayload {
  mtimeMs: number
  size: number
  /** Present on CONFLICT errors — the mtime observed on disk at the time the
   *  write was rejected. Lets the UI show a precise "agent edited N seconds
   *  ago" message in the conflict modal. */
  currentMtimeMs?: number | null
}

export interface FileChangedPayload {
  subscriptionId: string
  event: 'changed' | 'renamed' | 'deleted' | 'error'
  absPath?: string
  mtimeMs?: number
  error?: string
}

export interface Project {
  id: string
  name: string
  repo_root: string
  default_branch: string | null
  fresh_worktree: number
  worktree_strategy: WorktreeStrategy | null
  created_at: string
  updated_at: string
}

export type NotifiableEventType =
  | 'needs_approval'
  | 'needs_input'
  | 'errored'
  | 'completed'
  | 'disconnected'
  | 'external_attached'

export interface NotificationPreferences {
  needs_approval: boolean
  needs_input: boolean
  errored: boolean
  completed: boolean
  disconnected: boolean
  external_attached: boolean
}

export interface OpenCodeEventPayload {
  runtimeId: string
  directory: string
  event: {
    type: string
    properties: Record<string, unknown>
  }
}

export interface CustomLabelPayload {
  id: string
  name: string
  color_key: string
  created_at: string
}

export interface AgentLaunchedPayload {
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
  displayName?: string
  taskSummary?: string
  persistedStatus?: string
  labelIds?: string[]
  /** @deprecated Use labelIds. Kept for reading legacy persisted data. */
  labelId?: string
  prUrl?: string
  modelOverride?: { providerID: string; modelID: string }
  variantOverride?: string
  /** Correlation id from the renderer's launch request. Present only for
   *  launches this renderer started; used to retire the placeholder row. */
  launchId?: string
}

export interface AgentModelChangedPayload {
  id: string
  modelOverride: { providerID: string; modelID: string }
  variantOverride?: string
}

export interface AgentPrUrlUpdatedPayload {
  id: string
  prUrl: string
}

export interface SessionResetPayload {
  id: string
  sessionId: string
  oldSessionId: string
  branchName: string
  prompt: string
  title: string
}

export interface ExternalAttachedPayload {
  source: string
  projectName?: string
  sessionId?: string
  agentId?: string
}

export type ListAgentsPayload = AgentLaunchedPayload[]

export type AgentStatusesPayload = Record<string, {
  agentId: string
  runtimeId?: string
  activeSessionIds?: string[]
  runningJobs?: JobInfo[]
  status: {
    type: string
    attempt?: number
    message?: string
    next?: number
  }
}>

export interface QuestionOption {
  label: string
  description: string
}

export interface QuestionInfo {
  question: string
  header: string
  options: QuestionOption[]
  multiple?: boolean
  custom?: boolean
}

export interface QuestionRequest {
  id: string
  sessionID: string
  questions: QuestionInfo[]
  tool?: {
    messageID: string
    callID: string
  }
}

export type PendingQuestionsPayload = Array<{
  agentId: string
  questions: QuestionRequest[]
}>

export interface PermissionRequest {
  id: string
  sessionID: string
  permission: string
  patterns: string[]
  metadata: Record<string, unknown>
  always: string[]
  tool?: {
    messageID: string
    callID: string
  }
}

export type PendingPermissionsPayload = Array<{
  agentId: string
  permissions: PermissionRequest[]
}>

export interface RuntimeStartedPayload {
  id: string
  directory: string
  serverUrl: string
}

declare global {
  interface Window {
    api: OrchestratorApi
  }
}
