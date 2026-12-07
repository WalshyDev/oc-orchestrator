import type { OpenCodeMajor } from './opencode'

export const SETTINGS_STORAGE_KEY = 'oc-orchestrator:settings'

export function preferredOpenCodeMajor(value: unknown): OpenCodeMajor {
  return value === 2 ? 2 : 1
}
