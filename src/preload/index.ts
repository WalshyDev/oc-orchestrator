import { contextBridge, ipcRenderer } from 'electron'
import type { ShellOutputOutput } from '@opencode/client'
import type { ProjectSettings } from '../shared/project'
import type { FolderSnapshot } from '../shared/folders'
import type { SessionListEntry, SessionListPage } from '../shared/session-browser'
import type { OpenCodeInstallation, OpenCodeMajor } from '../shared/opencode'

export interface IpcResult<T = unknown> {
  ok: boolean
  data?: T
  error?: string
}

interface Attachment {
  id?: string
  mime: string
  dataUrl: string
  filename?: string
}

interface ImportSessionOptions {
  sourceSessionId: string
  sourceDirectory: string
  sourceRuntimeMajor?: OpenCodeMajor
  targetDirectory: string
  runtimeMajor?: OpenCodeMajor
  title?: string
  model?: string
  modelVariant?: string
  launchId?: string
}

interface AgentPayload {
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
}

const api = {
  // ── Agent Operations ──
  launchAgent: (options: { directory: string; prompt?: string; title?: string; model?: string; modelVariant?: string; runtimeMajor?: OpenCodeMajor; attachments?: Attachment[]; launchId?: string }): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:launch', options),

  sendMessage: (agentId: string, text: string, agent?: string, attachments?: Attachment[]): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:send-message', agentId, text, agent, attachments),

  respondToPermission: (agentId: string, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:respond-permission', agentId, permissionId, response),

  abortAgent: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:abort', agentId),

  recoverStalledAgent: (agentId: string, resumePrompt: string, observedLastActivityAt: number, recoverIdleSession = false): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:recover-stall', agentId, resumePrompt, observedLastActivityAt, recoverIdleSession),

  removeAgent: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:remove', agentId),

  resetSession: (agentId: string, prompt?: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:reset-session', agentId, prompt),

  getMessages: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:get-messages', agentId),

  getBackgroundShellOutput: (agentId: string, shellID: string, cursor: number): Promise<IpcResult<ShellOutputOutput['data']>> =>
    ipcRenderer.invoke('agent:get-background-shell-output', agentId, shellID, cursor),

  getTodos: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:get-todos', agentId),

  getChildSessions: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:get-child-sessions', agentId),

  listCommands: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:list-commands', agentId),

  executeCommand: (agentId: string, command: string, args: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:execute-command', agentId, command, args),

  getConfig: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:get-config', agentId),

  updateConfig: (agentId: string, config: Record<string, unknown>): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:update-config', agentId, config),

  getProviders: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:get-providers', agentId),

  getMcpStatus: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:mcp-status', agentId),

  connectMcp: (agentId: string, name: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:mcp-connect', agentId, name),

  disconnectMcp: (agentId: string, name: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:mcp-disconnect', agentId, name),

  signInMcp: (agentId: string, name: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:mcp-sign-in', agentId, name),

  cancelMcpSignIn: (): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:mcp-cancel-sign-in'),

  compactSession: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:compact', agentId),

  shareSession: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:share', agentId),

  listAgentConfigs: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:list-agent-configs', agentId),

  listTools: (agentId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:list-tools', agentId),

  sendMessageWithModel: (agentId: string, text: string, providerID: string, modelID: string, attachments?: Attachment[]): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:send-message-with-model', agentId, text, providerID, modelID, attachments),

  listSessions: (directory: string, limit?: number, runtimeMajor?: OpenCodeMajor): Promise<IpcResult<SessionListPage>> =>
    ipcRenderer.invoke('session:list', directory, limit, runtimeMajor),

  getSessionFirstPrompt: (directory: string, sessionId: string, runtimeMajor?: OpenCodeMajor): Promise<IpcResult<string>> =>
    ipcRenderer.invoke('session:first-prompt', directory, sessionId, runtimeMajor),

  listSessionsByProject: (projectDirectory: string, runtimeMajor?: OpenCodeMajor): Promise<IpcResult<SessionListEntry[]>> =>
    ipcRenderer.invoke('session:list-by-project', projectDirectory, runtimeMajor),

  importSession: (options: ImportSessionOptions): Promise<IpcResult<AgentPayload>> =>
    ipcRenderer.invoke('session:import', options),

  resumeAgent: (options: { directory: string; sessionId: string; title?: string; runtimeMajor?: OpenCodeMajor; expectedAgentId?: string }): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:resume', options),

  listAgents: (): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:list'),

  isAgentsRestored: (): Promise<IpcResult<boolean>> =>
    ipcRenderer.invoke('agent:restored'),

  updateAgentMeta: (agentId: string, meta: { displayName?: string; taskSummary?: string; persistedStatus?: string; labelIds?: string[] }): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:update-meta', agentId, meta),

  getStatuses: (runtimeId?: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:statuses', runtimeId),

  replyToQuestion: (agentId: string, requestId: string, answers: string[][]): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:reply-question', agentId, requestId, answers),

  rejectQuestion: (agentId: string, requestId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:reject-question', agentId, requestId),

  listQuestions: (): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:list-questions'),

  listPermissions: (): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:list-permissions'),

  // ── Runtime Operations ──
  listOpenCodeInstallations: (): Promise<IpcResult<OpenCodeInstallation[]>> =>
    ipcRenderer.invoke('runtime:installations'),

  listRuntimes: (): Promise<IpcResult> =>
    ipcRenderer.invoke('runtime:list'),

  stopRuntime: (runtimeId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('runtime:stop', runtimeId),

  listAllProviders: (directory?: string, runtimeMajor?: OpenCodeMajor): Promise<IpcResult> =>
    ipcRenderer.invoke('runtime:providers', directory, runtimeMajor),

  getSystemConfig: (directory?: string, runtimeMajor?: OpenCodeMajor): Promise<IpcResult> =>
    ipcRenderer.invoke('runtime:config', directory, runtimeMajor),

  listAllCommands: (): Promise<IpcResult> =>
    ipcRenderer.invoke('runtime:commands'),

  listAllAgentConfigs: (): Promise<IpcResult> =>
    ipcRenderer.invoke('runtime:agent-configs'),

  // ── Dialog ──
  selectDirectory: (): Promise<IpcResult<string>> =>
    ipcRenderer.invoke('dialog:select-directory'),

  // ── Workspace Operations ──
  validateDirectory: (directory: string): Promise<IpcResult<boolean>> =>
    ipcRenderer.invoke('workspace:validate-directory', directory),

  validateGitRepo: (directory: string): Promise<IpcResult<boolean>> =>
    ipcRenderer.invoke('workspace:validate-git', directory),

  getWorktreeRoot: (): Promise<IpcResult<string>> =>
    ipcRenderer.invoke('workspace:root'),

  getRepoRoot: (directory: string): Promise<IpcResult<string>> =>
    ipcRenderer.invoke('workspace:repo-root', directory),

  getCommonRepoRoot: (directory: string): Promise<IpcResult<string>> =>
    ipcRenderer.invoke('workspace:common-repo-root', directory),

  createWorktree: (options: { repoRoot: string; projectSlug: string; taskSlug: string }): Promise<IpcResult<{ worktreePath: string; branchName: string }>> =>
    ipcRenderer.invoke('workspace:create', options),

  createFreshWorktree: (options: { repoRoot: string; projectSlug: string; taskSlug: string; baseRef?: string }): Promise<IpcResult<{ worktreePath: string; branchName: string; baseRef: string }>> =>
    ipcRenderer.invoke('workspace:create-fresh', options),

  getDefaultBranch: (repoRoot: string): Promise<IpcResult<string>> =>
    ipcRenderer.invoke('workspace:default-branch', repoRoot),

  removeWorktree: (options: { repoRoot: string; worktreePath: string }): Promise<IpcResult> =>
    ipcRenderer.invoke('workspace:remove', options),

  listWorktrees: (repoRoot: string): Promise<IpcResult> =>
    ipcRenderer.invoke('workspace:list', repoRoot),

  getWorktreeStatus: (worktreePath: string): Promise<IpcResult> =>
    ipcRenderer.invoke('workspace:status', worktreePath),

  getGitStatus: (agentId: string): Promise<IpcResult<Array<{ path: string; oldPath?: string; status: string; staged: boolean; unstaged: boolean; additions?: number | null; deletions?: number | null }>>> =>
    ipcRenderer.invoke('workspace:git-status', agentId),

  getGitDiff: (agentId: string, relativePath: string): Promise<IpcResult<{ before: string; after: string }>> =>
    ipcRenderer.invoke('workspace:git-diff', agentId, relativePath),

  readFile: (agentId: string, relativePath: string): Promise<IpcResult<{ content: string; mtimeMs: number; size: number; encoding: 'utf-8' | 'binary'; truncated: boolean }>> =>
    ipcRenderer.invoke('file:read', agentId, relativePath),

  writeFile: (
    agentId: string,
    relativePath: string,
    content: string,
    expectedMtimeMs: number | null
  ): Promise<IpcResult<{ mtimeMs: number; size: number; currentMtimeMs?: number | null }>> =>
    ipcRenderer.invoke('file:write', agentId, relativePath, content, expectedMtimeMs),

  watchFile: (agentId: string, subscriptionId: string, relativePath: string): Promise<IpcResult> =>
    ipcRenderer.invoke('file:watch', agentId, subscriptionId, relativePath),

  unwatchFile: (subscriptionId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('file:unwatch', subscriptionId),

  /** Subscribe to file-changed events broadcast by the main process watcher.
   *  The main-process file watcher pushes every change (debounced 150ms) as
   *  a `file:changed` event; callers correlate by subscriptionId. */
  onFileChanged: (callback: (data: { subscriptionId: string; event: 'changed' | 'renamed' | 'deleted' | 'error'; absPath?: string; mtimeMs?: number; error?: string }) => void): (() => void) => {
    const handler = (_event: unknown, data: Parameters<typeof callback>[0]): void => callback(data)
    ipcRenderer.on('file:changed', handler)
    return () => ipcRenderer.removeListener('file:changed', handler)
  },

  // ── Database: Projects ──
  listProjects: (): Promise<IpcResult> =>
    ipcRenderer.invoke('db:projects:list'),

  createProject: (options: { name: string; repoRoot: string }): Promise<IpcResult> =>
    ipcRenderer.invoke('db:projects:create', options),

  ensureProject: (options: { name: string; repoRoot: string }): Promise<IpcResult> =>
    ipcRenderer.invoke('db:projects:ensure', options),

  deleteProject: (projectId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('db:projects:delete', projectId),

  updateProjectSettings: (options: { repoRoot: string; settings: ProjectSettings }): Promise<IpcResult> =>
    ipcRenderer.invoke('db:projects:update-settings', options),

  // ── Database: Preferences ──
  getPreference: (key: string): Promise<IpcResult<string | undefined>> =>
    ipcRenderer.invoke('db:preferences:get', key),

  setPreference: (key: string, value: string): Promise<IpcResult> =>
    ipcRenderer.invoke('db:preferences:set', key, value),

  // ── Folders ──
  listFolders: (): Promise<IpcResult<FolderSnapshot>> => ipcRenderer.invoke('folders:list'),
  migrateFolders: (legacy: FolderSnapshot): Promise<IpcResult<FolderSnapshot>> => ipcRenderer.invoke('folders:migrate', legacy),
  createFolder: (name: string): Promise<IpcResult> => ipcRenderer.invoke('folders:create', name),
  renameFolder: (id: string, name: string): Promise<IpcResult> => ipcRenderer.invoke('folders:rename', id, name),
  deleteFolder: (id: string): Promise<IpcResult> => ipcRenderer.invoke('folders:delete', id),
  setAgentFolder: (agentId: string, folderId: string | null): Promise<IpcResult> => ipcRenderer.invoke('folders:assign', agentId, folderId),
  onFoldersChanged: (callback: (data: FolderSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: FolderSnapshot) => callback(data)
    ipcRenderer.on('folders:changed', handler)
    return () => ipcRenderer.removeListener('folders:changed', handler)
  },

  listCustomLabels: (): Promise<IpcResult> =>
    ipcRenderer.invoke('db:labels:list'),

  createCustomLabel: (options: { id: string; name: string; colorKey: string }): Promise<IpcResult> =>
    ipcRenderer.invoke('db:labels:create', options),

  updateCustomLabel: (options: { id: string; name: string; colorKey: string }): Promise<IpcResult> =>
    ipcRenderer.invoke('db:labels:update', options),

  deleteCustomLabel: (labelId: string): Promise<IpcResult> =>
    ipcRenderer.invoke('db:labels:delete', labelId),

  // ── Notifications ──
  getNotificationPreferences: (): Promise<IpcResult> =>
    ipcRenderer.invoke('notifications:get-preferences'),

  setNotificationPreference: (eventType: string, enabled: boolean): Promise<IpcResult> =>
    ipcRenderer.invoke('notifications:set-preference', eventType, enabled),

  getSoundEnabled: (): Promise<IpcResult<boolean>> =>
    ipcRenderer.invoke('notifications:get-sound-enabled'),

  setSoundEnabled: (enabled: boolean): Promise<IpcResult> =>
    ipcRenderer.invoke('notifications:set-sound-enabled', enabled),

  getPendingNotificationAgent: (): Promise<IpcResult<string | null>> =>
    ipcRenderer.invoke('notifications:get-pending-agent'),

  // ── App Info ──
  getVersion: (): Promise<IpcResult<string>> =>
    ipcRenderer.invoke('app:version'),

  getHomeDirectory: (): Promise<IpcResult<string>> =>
    ipcRenderer.invoke('app:home-directory'),

  setBadgeCount: (count: number): Promise<IpcResult> =>
    ipcRenderer.invoke('app:set-badge-count', count),

  // ── Shell Integration ──
  notifyAgentStatus: (agentId: string, status: string, agentName: string, projectName?: string, preview?: string): Promise<IpcResult> =>
    ipcRenderer.invoke('agent:notify-status', agentId, status, agentName, projectName, preview),

  openInEditor: (options: { path: string; editor: 'vscode' | 'cursor' | 'windsurf' | 'goland' | 'custom'; customCommand?: string }): Promise<IpcResult> =>
    ipcRenderer.invoke('shell:open-in-editor', options),

  openTerminal: (options: { path: string; terminal?: string }): Promise<IpcResult> =>
    ipcRenderer.invoke('shell:open-terminal', options),

  openExternal: (url: string): Promise<IpcResult> =>
    ipcRenderer.invoke('shell:open-external', url),

  // ── Event Listeners ──
  onEvent: (callback: (data: { runtimeId: string; directory: string; event: { type: string; properties: unknown } }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('opencode:event', handler)
    return () => ipcRenderer.removeListener('opencode:event', handler)
  },

  onAgentLaunched: (callback: (data: AgentPayload & { modelOverride?: { providerID: string; modelID: string }; variantOverride?: string; launchId?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('agent:launched', handler)
    return () => ipcRenderer.removeListener('agent:launched', handler)
  },

  onAgentModelChanged: (callback: (data: { id: string; modelOverride: { providerID: string; modelID: string }; variantOverride?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('agent:model-changed', handler)
    return () => ipcRenderer.removeListener('agent:model-changed', handler)
  },

  onAgentPrUrlUpdated: (callback: (data: { id: string; prUrl: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('agent:pr-url-updated', handler)
    return () => ipcRenderer.removeListener('agent:pr-url-updated', handler)
  },

  onAgentLabelsUpdated: (callback: (data: { id: string; sessionId: string; labelIds: string[] }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('agent:labels-updated', handler)
    return () => ipcRenderer.removeListener('agent:labels-updated', handler)
  },

  onExternalAttached: (callback: (data: { source: string; projectName?: string; sessionId?: string; agentId?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('external:attached', handler)
    return () => ipcRenderer.removeListener('external:attached', handler)
  },

  onRuntimeStarted: (callback: (data: { id: string; directory: string; serverUrl: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('runtime:started', handler)
    return () => ipcRenderer.removeListener('runtime:started', handler)
  },

  onRuntimeStopped: (callback: (data: { id: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('runtime:stopped', handler)
    return () => ipcRenderer.removeListener('runtime:stopped', handler)
  },

  onSessionReset: (callback: (data: { id: string; sessionId: string; oldSessionId: string; branchName: string; prompt: string; title: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('agent:session-reset', handler)
    return () => ipcRenderer.removeListener('agent:session-reset', handler)
  },

  onEventError: (callback: (data: { runtimeId: string; error: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('event:error', handler)
    return () => ipcRenderer.removeListener('event:error', handler)
  },

  onEventReconnected: (callback: (data: { runtimeId: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('event:reconnected', handler)
    return () => ipcRenderer.removeListener('event:reconnected', handler)
  },

  onEventReconnectFailed: (callback: (data: { runtimeId: string; attempts: number; error: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('event:reconnect_failed', handler)
    return () => ipcRenderer.removeListener('event:reconnect_failed', handler)
  },

  onUpdateAvailable: (callback: (data: { currentVersion: string; latestVersion: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('update:available', handler)
    return () => ipcRenderer.removeListener('update:available', handler)
  },

  onNotificationSelectAgent: (callback: (data: { agentId: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data as never)
    ipcRenderer.on('notification:select-agent', handler)
    return () => ipcRenderer.removeListener('notification:select-agent', handler)
  },

  onAgentsRestored: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on('agents:restored', handler)
    return () => ipcRenderer.removeListener('agents:restored', handler)
  },

  onMenuOpenSettings: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on('menu:open-settings', handler)
    return () => ipcRenderer.removeListener('menu:open-settings', handler)
  }
}

export type OrchestratorApi = typeof api

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-expect-error global augmentation
  window.api = api
}
