// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { McpModal } from '../renderer/src/components/McpModal'
import { createDemoApi } from '../renderer/src/demoApi'

it('shows MCP errors and reloads status before offering another toggle', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousApi = window.api
  const staleRequest = Promise.withResolvers<{ ok: boolean; error: string }>()
  const connected = { ok: true, data: { 'google-workspace': { status: 'connected' } } }
  const getMcpStatus = vi.fn()
    .mockReturnValueOnce(staleRequest.promise)
    .mockResolvedValueOnce({ ok: false, error: 'OpenCode timed out.' })
    .mockResolvedValue(connected)
  const disconnectMcp = vi.fn().mockResolvedValue({ ok: false, error: 'Could not disconnect.' })
  window.api = { ...createDemoApi(), getMcpStatus, disconnectMcp }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
    if (!button) throw new Error(`Missing button: ${label}`)
    await act(async () => button.click())
  }

  try {
    await act(async () => root.render(createElement(
      StrictMode, null, createElement(McpModal, { agentId: 'agent-1', onClose: () => {} })
    )))
    expect(host.querySelector('[role=alert]')?.textContent).toBe('OpenCode timed out.')
    await click('Retry')
    await click('Disconnect')
    expect(disconnectMcp).toHaveBeenCalledExactlyOnceWith('agent-1', 'google-workspace')
    expect(host.querySelector('[role=alert]')?.textContent).toBe('Could not disconnect.')
    await click('Retry')
    expect(getMcpStatus).toHaveBeenCalledTimes(4)
    await act(async () => staleRequest.resolve({ ok: false, error: 'Stale status request failed.' }))
    expect(host.querySelector('[role=alert]')).toBeNull()
    expect(host.textContent).toContain('1 of 1 connected')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.api = previousApi
    vi.unstubAllGlobals()
  }
})
