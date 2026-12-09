export type OpenCodeMajor = 1 | 2
export const SHELL_OUTPUT_LIMIT = 16_384

export interface OpenCodeInstallation {
  major: OpenCodeMajor
  version: string
}

export function openCodeEventFields(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

export function openCodeEventId(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

export function getChildSessionId(toolState: unknown, toolName?: unknown): string | undefined {
  const metadata = openCodeEventFields(openCodeEventFields(toolState)?.metadata)
  return openCodeEventId(metadata?.sessionId)
    ?? (toolName === 'subagent' ? openCodeEventId(metadata?.sessionID) : undefined)
}
