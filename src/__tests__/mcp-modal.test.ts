// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { McpModal } from '../renderer/src/components/McpModal'
import { createDemoApi } from '../renderer/src/demoApi'

beforeAll(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } }
  })
})

afterAll(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
})

it('shows MCP errors and reloads status before offering another toggle', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousApi = window.api
  const staleRequest = Promise.withResolvers<{ ok: boolean; error: string }>()
  const connected = { ok: true, data: { 'google-workspace': { status: 'connected' } } }
  const getMcpStatus = vi.fn()
    .mockReturnValueOnce(staleRequest.promise)
    .mockResolvedValueOnce({ ok: false, error: 'OpenCode timed out.' })
    .mockResolvedValueOnce({ ok: true, data: { 'google-workspace': { status: 'unknown' } } })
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
    expect(host.querySelector('[role=alert]')?.textContent).toBe('OpenCode returned invalid status for google-workspace.')
    await click('Retry')
    await click('Disconnect')
    expect(disconnectMcp).toHaveBeenCalledExactlyOnceWith('agent-1', 'google-workspace')
    expect(host.querySelector('[role=alert]')?.textContent).toBe('Could not disconnect.')
    await click('Retry')
    expect(getMcpStatus).toHaveBeenCalledTimes(5)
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

it('keeps the MCP list visible while checking status, then offers sign-in', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const previousApi = window.api
  const firstSignIn = Promise.withResolvers<{ ok: boolean }>()
  const secondSignIn = Promise.withResolvers<{ ok: boolean }>()
  const needsAuth = { status: 'needs_auth', canSignIn: true, error: 'Unauthorized' }
  const ready = { ok: true, data: { 'google-workspace': needsAuth } }
  const statusPoll = Promise.withResolvers<typeof ready>()
  const connected = Promise.withResolvers<Awaited<ReturnType<typeof window.api.getMcpStatus>>>()
  const getMcpStatus = vi.fn()
    .mockResolvedValueOnce({ ok: true, data: { 'google-workspace': { status: 'pending' } } })
    .mockReturnValueOnce(statusPoll.promise)
    .mockReturnValueOnce(connected.promise)
  const signInMcp = vi.fn().mockReturnValueOnce(firstSignIn.promise).mockReturnValueOnce(secondSignIn.promise)
  const cancelMcpSignIn = vi.fn().mockResolvedValue({ ok: true })
  window.api = { ...createDemoApi(), getMcpStatus, signInMcp, cancelMcpSignIn }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
    if (!button) throw new Error(`Missing button: ${label}`)
    await act(async () => button.click())
  }

  try {
    await act(async () => root.render(createElement(McpModal, { agentId: 'agent-1', onClose: () => root.render(null) })))
    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    expect(getMcpStatus).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('Connecting')
    await act(async () => statusPoll.resolve(ready))

    await click('Sign in')
    expect(signInMcp).toHaveBeenCalledExactlyOnceWith('agent-1', 'google-workspace')
    expect(host.textContent).toContain('Signing in…')
    await act(async () => firstSignIn.resolve({ ok: true }))
    expect(host.textContent).toContain('google-workspace')
    expect(host.textContent).not.toContain('Loading MCP servers')
    await act(async () => connected.resolve({
      ok: true,
      data: { 'google-workspace': { status: 'connected' }, wiki: needsAuth, legacy: { status: 'needs_auth' } }
    }))
    expect(host.textContent).toContain('1 of 3 connected')
    expect([...host.querySelectorAll('button')].map((button) => button.textContent)).toContain('Connect')

    await click('Sign in')
    expect(signInMcp).toHaveBeenLastCalledWith('agent-1', 'wiki')
    const dialog = host.querySelector('dialog')!
    expect(dialog.open).toBe(true)
    await act(async () => dialog.dispatchEvent(new Event('cancel', { cancelable: true })))
    expect(cancelMcpSignIn).toHaveBeenCalledTimes(1)
    await act(async () => secondSignIn.resolve({ ok: false }))
    expect(getMcpStatus).toHaveBeenCalledTimes(3)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.api = previousApi
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
