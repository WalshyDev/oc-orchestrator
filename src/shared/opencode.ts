export type OpenCodeMajor = 1 | 2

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
