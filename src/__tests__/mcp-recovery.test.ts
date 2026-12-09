// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { App } from '../renderer/src/App'
import { createDemoApi } from '../renderer/src/demoApi'

vi.mock('../renderer/src/components/WorkspaceView', () => ({ WorkspaceView: () => null }))

it.each(['rejected', 'completed', 'pending'])('keeps the same transcript usable after dismissing a %s MCP sign-in', async (outcome) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } }
  })
  const previousApi = window.api
  const agent = {
    id: 'agent', runtimeId: 'runtime', runtimeMajor: 2, sessionId: 'session',
    directory: process.cwd(), title: 'MCP recovery', prompt: ''
  }
  const response = Promise.withResolvers<{ ok: boolean; error?: string }>()
  const signInMcp = vi.fn().mockReturnValue(response.promise)
  const cancelMcpSignIn = vi.fn().mockResolvedValue({ ok: true })
  window.api = {
    ...createDemoApi(),
    listAgents: async () => ({ ok: true, data: [agent] }),
    getProviders: async () => ({ ok: true, data: { providers: [] } }),
    listAllProviders: async () => ({ ok: true, data: { providers: [] } }),
    getMcpStatus: async () => ({ ok: true, data: { wiki: { status: 'needs_auth', canSignIn: true } } }),
    signInMcp,
    cancelMcpSignIn
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === label || item.getAttribute('aria-label') === label)
    if (!button) throw new Error(`Missing button: ${label}`)
    await act(async () => button.click())
  }

  try {
    await act(async () => root.render(createElement(App)))
    const row = [...host.querySelectorAll('tr')].find((item) => item.textContent?.includes(agent.title))
    if (!row) throw new Error('Missing agent')
    await act(async () => row.click())
    const textarea = host.querySelector('textarea')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    if (!textarea || !setter) throw new Error('Missing composer')
    await act(async () => {
      setter.call(textarea, '/mcp ')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    await click('Sign in')
    expect(signInMcp).toHaveBeenCalledExactlyOnceWith(agent.id, 'wiki')
    if (outcome !== 'pending') {
      await act(async () => response.resolve({
        ok: outcome === 'completed',
        error: outcome === 'rejected' ? 'Redirect URI not allowed: http://127.0.0.1:53550/callback.' : undefined
      }))
    }
    if (outcome === 'rejected') {
      expect(host.querySelector('[role=alert]')?.textContent).toContain('Redirect URI not allowed')
    }
    await click('Close MCP Servers')
    expect(host.querySelector('dialog')).toBeNull()
    expect(host.querySelectorAll('textarea')).toHaveLength(1)
    expect(host.querySelector('textarea')).toBe(textarea)
    expect(cancelMcpSignIn).toHaveBeenCalledTimes(outcome === 'pending' ? 1 : 0)
    await act(async () => response.resolve({ ok: false, error: 'Cancelled' }))
    await act(async () => textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(host.querySelector('textarea')).toBeNull()
    await act(async () => row.click())
    expect(host.querySelector('textarea')).not.toBeNull()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.api = previousApi
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
    vi.unstubAllGlobals()
  }
})
