import { useId } from 'react'
import type { OpenCodeInstallation, OpenCodeMajor } from '../../../shared/opencode'

export function OpenCodeVersionSelect({ installations, value, onChange, disabled, label = 'OpenCode version', hint }: {
  installations: OpenCodeInstallation[]
  value?: OpenCodeMajor
  onChange: (major: OpenCodeMajor) => void
  disabled?: boolean
  label?: string
  hint?: string
}) {
  const id = useId()
  if (!installations.some(({ major }) => major === 1) || !installations.some(({ major }) => major === 2)) return null

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-medium text-kumo-subtle uppercase tracking-wide">{label}</label>
      <select
        id={id}
        value={value ?? 1}
        onChange={(event) => onChange(event.target.value === '2' ? 2 : 1)}
        disabled={disabled}
        className="w-full rounded-md border border-kumo-line bg-kumo-control px-3 py-2 text-xs text-kumo-default outline-none focus:border-kumo-ring disabled:opacity-40"
      >
        {[...installations].sort((a, b) => a.major - b.major).map(({ major, version }) => (
          <option key={major} value={major}>OpenCode {version}</option>
        ))}
      </select>
      {hint && <p className="text-[11px] text-kumo-subtle">{hint}</p>}
    </div>
  )
}
