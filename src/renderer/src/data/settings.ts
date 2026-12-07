import type { OpenCodeMajor } from '../../../shared/opencode'
import { preferredOpenCodeMajor, SETTINGS_STORAGE_KEY } from '../../../shared/settings'

export { SETTINGS_STORAGE_KEY }

export interface NotificationPrefs {
  needs_approval: boolean
  needs_input: boolean
  errored: boolean
  completed: boolean
  external_attached: boolean
}

export type QuickActionIcon =
  | 'git-pull-request'
  | 'rocket'
  | 'lightning'
  | 'terminal'
  | 'code'
  | 'check-circle'
  | 'paper-plane'
  | 'wrench'

export interface QuickAction {
  id: string
  label: string
  icon: QuickActionIcon
  prompt: string
}

export const MAX_QUICK_ACTIONS = 7

export type QuickActionSlots = (QuickAction | null)[]

export type OutputVerbosity = 'none' | 'recent' | 'some' | 'all'

export const OUTPUT_VERBOSITY_OPTIONS: ReadonlyArray<{ value: OutputVerbosity; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'recent', label: 'Most recent' },
  { value: 'some', label: 'Some' },
  { value: 'all', label: 'All' },
]

export interface AppSettings {
  defaultRuntimeMajor: OpenCodeMajor
  model: string
  modelVariant: string
  editor: string
  customEditorCommand: string
  terminal: string
  createPrPrompt: string
  quickActions: QuickActionSlots
  notifications: NotificationPrefs
  outputVerbosity: OutputVerbosity
  autoRecoverStalledResponses: boolean
  soundEnabled: boolean
}

export const DEFAULT_CREATE_PR_PROMPT = `Prepare this work for review.

1. Check the current git branch name. If it looks auto-generated (e.g. project/next-feature-1234567890 or project/some-slug-1234567890), rename it to something descriptive based on the actual changes, using the format "$USER/short-description" (e.g. "johndoe/fix-agent-workflow-bug"). Use \`git branch -m <new-name>\` to rename before pushing. If the branch already has a sensible name, keep it.
2. Review the working tree, then create a concise but informative commit message. Do not list changed files in the commit message.
3. Commit the relevant changes.
4. Push the branch.
5. Open a pull request. Try GitHub with gh if the remote is GitHub, or GitLab with glab if the remote is GitLab.
6. If opening the PR with gh or glab does not work, that is fine - give me the PR URL if you can determine it, or the exact compare/create URL I should open manually.

Return the final PR URL or manual URL, plus a short note on what you committed.`

export function emptySlots(): QuickActionSlots {
  return new Array<QuickAction | null>(MAX_QUICK_ACTIONS).fill(null)
}

export function parseSlashCommand(text: string): { name: string; args: string } | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const spaceIndex = trimmed.indexOf(' ')
  if (spaceIndex === -1) return { name: trimmed.slice(1), args: '' }
  return { name: trimmed.slice(1, spaceIndex), args: trimmed.slice(spaceIndex + 1).trim() }
}

export const DEFAULT_SETTINGS: AppSettings = {
  defaultRuntimeMajor: 1,
  model: 'auto',
  modelVariant: 'auto',
  editor: 'vscode',
  customEditorCommand: '',
  terminal: 'default',
  createPrPrompt: DEFAULT_CREATE_PR_PROMPT,
  quickActions: emptySlots(),
  notifications: {
    needs_approval: true,
    needs_input: true,
    errored: true,
    completed: false,
    external_attached: true,
  },
  outputVerbosity: 'none',
  autoRecoverStalledResponses: false,
  soundEnabled: true,
}

let currentSettings: AppSettings | undefined
let databaseAvailable = false

export function loadSettings(): AppSettings {
  if (currentSettings) return currentSettings
  return parseSettings(readLocalSettings())
}

function readLocalSettings(): string | null {
  try {
    return localStorage.getItem(SETTINGS_STORAGE_KEY)
  } catch {
    return null
  }
}

function parseSettings(stored: string | null): AppSettings {
  try {
    if (!stored) return DEFAULT_SETTINGS

    const parsed = JSON.parse(stored) as Partial<AppSettings> & { verboseMode?: boolean }
    const currentSettings = { ...parsed }
    delete currentSettings.verboseMode
    const outputVerbosity = isOutputVerbosity(parsed.outputVerbosity)
      ? parsed.outputVerbosity
      : parsed.verboseMode === true
        ? 'all'
        : DEFAULT_SETTINGS.outputVerbosity

    // Quick actions: fixed-length slots array. Migrate old dense arrays and
    // pad/trim to exactly MAX_QUICK_ACTIONS slots.
    let quickActions: QuickActionSlots
    if (Array.isArray(parsed.quickActions)) {
      const raw = parsed.quickActions.slice(0, MAX_QUICK_ACTIONS)
      quickActions = Array.from({ length: MAX_QUICK_ACTIONS }, (_, i) => raw[i] ?? null)
    } else {
      quickActions = emptySlots()
    }

    return {
      ...DEFAULT_SETTINGS,
      ...currentSettings,
      defaultRuntimeMajor: preferredOpenCodeMajor(parsed.defaultRuntimeMajor),
      notifications: {
        ...DEFAULT_SETTINGS.notifications,
        ...(parsed.notifications ?? {}),
      },
      createPrPrompt: parsed.createPrPrompt?.trim() ? parsed.createPrPrompt : DEFAULT_CREATE_PR_PROMPT,
      quickActions,
      outputVerbosity,
      autoRecoverStalledResponses: typeof parsed.autoRecoverStalledResponses === 'boolean'
        ? parsed.autoRecoverStalledResponses
        : DEFAULT_SETTINGS.autoRecoverStalledResponses,
    }
  } catch {
    return DEFAULT_SETTINGS
  }
}

export async function initializeSettings(): Promise<void> {
  try {
    const result = await window.api.getPreference(SETTINGS_STORAGE_KEY)
    if (!result.ok) throw new Error(result.error)
    const stored = result.data ?? readLocalSettings()
    currentSettings = parseSettings(stored)
    databaseAvailable = true
    if (stored !== null) {
      cacheSettings(currentSettings)
      if (result.data === undefined) await persistSettings(currentSettings)
    }
  } catch (error) {
    console.error('Failed to initialize app settings', error)
  }
}

async function persistSettings(settings: AppSettings): Promise<void> {
  const result = await window.api.setPreference(SETTINGS_STORAGE_KEY, JSON.stringify(settings))
  if (!result.ok) throw new Error(result.error)
}

export function isOutputVerbosity(value: unknown): value is OutputVerbosity {
  return value === 'none' || value === 'recent' || value === 'some' || value === 'all'
}

export function isQuickActionValid(qa: QuickAction): boolean {
  return Boolean(qa.label?.trim() && qa.prompt?.trim())
}

const EDITOR_DISPLAY_LABELS: Record<string, string> = {
  vscode: 'VS Code',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  goland: 'GoLand',
  custom: 'Custom',
}

/**
 * Returns the user-facing label for the configured editor (e.g. "GoLand").
 * Falls back to "Editor" if the configured value is unknown.
 */
export function getEditorDisplayLabel(editor: string): string {
  return EDITOR_DISPLAY_LABELS[editor] ?? 'Editor'
}

export const SETTINGS_CHANGED_EVENT = 'oc-orchestrator:settings-changed'

export function saveSettings(settings: AppSettings): void {
  currentSettings = settings
  cacheSettings(settings)
  if (databaseAvailable) {
    void persistSettings(settings).catch((error) => console.error('Failed to save app settings', error))
  }
  window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT))
}

function cacheSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings))
  } catch (error) {
    console.error('Failed to cache app settings', error)
  }
}
