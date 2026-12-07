import { useEffect, useState } from 'react'
import type { OpenCodeInstallation, OpenCodeMajor } from '../../../shared/opencode'
import { loadSettings } from '../data/settings'

export function useOpenCodeInstallations() {
  const [installations, setInstallations] = useState<OpenCodeInstallation[]>([])

  useEffect(() => {
    let cancelled = false
    void window.api.listOpenCodeInstallations().then((result) => {
      if (!result.ok) console.warn('[OpenCode] Could not discover installed versions', result.error)
      if (!cancelled && result.ok && result.data) setInstallations(result.data)
    }).catch((error) => console.warn('[OpenCode] Could not discover installed versions', error))
    return () => { cancelled = true }
  }, [])

  return installations
}

export function useOpenCodeSelection() {
  const installations = useOpenCodeInstallations()
  const [selected, setRuntimeMajor] = useState<OpenCodeMajor>()
  const preferred = selected ?? loadSettings().defaultRuntimeMajor
  const runtimeMajor = (installations.find(({ major }) => major === preferred) ?? installations[0])?.major
  return { installations, runtimeMajor, setRuntimeMajor }
}
