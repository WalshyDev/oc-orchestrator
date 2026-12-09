import { useEffect, useState } from 'react'
import { SHELL_OUTPUT_LIMIT } from '../../../shared/opencode'
import type { BackgroundShell } from '../lib/background-jobs'

interface ToolOutputProps {
  output?: string
  backgroundShell?: BackgroundShell
  className: string
}

function BackgroundShellOutput({ agentId, shellID, output, className }: Omit<ToolOutputProps, 'backgroundShell'> & BackgroundShell) {
  const [liveOutput, setLiveOutput] = useState('')

  useEffect(() => {
    if (!window.api.getBackgroundShellOutput) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let cursor = 0

    const read = async () => {
      const result = await window.api.getBackgroundShellOutput(agentId, shellID, cursor).catch(() => undefined)
      if (cancelled) return
      if (result?.ok) {
        if (!result.data) return
        const { output, cursor: nextCursor, truncated } = result.data
        cursor = nextCursor
        if (output || truncated) {
          setLiveOutput((previous) => ((truncated ? '' : previous) + output).slice(-SHELL_OUTPUT_LIMIT))
        }
      }
      timer = setTimeout(read, 1_000)
    }

    void read()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [agentId, shellID])

  return <pre className={className}>{liveOutput || output || 'Waiting for output…'}</pre>
}

export function ToolOutput({ output, backgroundShell, className }: ToolOutputProps) {
  if (backgroundShell) {
    return <BackgroundShellOutput key={`${backgroundShell.agentId}:${backgroundShell.shellID}`} {...backgroundShell} output={output} className={className} />
  }
  return output ? <pre className={className}>{output}</pre> : null
}
