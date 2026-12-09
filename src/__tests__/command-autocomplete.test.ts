// @vitest-environment jsdom
import type { OpenCodeEvent } from '@opencode/client'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createReleasedOpenCode } from '../main/services/opencode-v2'
import { v2Events } from '../main/services/opencode-v2-events'
import { App } from '../renderer/src/App'
import { createDemoApi } from '../renderer/src/demoApi'
import type { IpcResult, OpenCodeEventPayload } from '../renderer/src/types/api'

vi.mock('../renderer/src/components/WorkspaceView', () => ({ WorkspaceView: () => null }))

it('completes a command when the selected runtime finishes loading its commands', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  const previousApi = window.api
  const agent = {
    id: 'agent', runtimeId: 'runtime', runtimeMajor: 2, sessionId: 'session',
    directory: process.cwd(), title: 'Command test', prompt: ''
  }
  const listeners = new Set<(payload: OpenCodeEventPayload) => void>()
  const initialCommands = Promise.withResolvers<IpcResult>()
  const listCommands = vi.fn()
    .mockReturnValueOnce(initialCommands.promise)
    .mockResolvedValue({ ok: true, data: [{ name: 'close', description: 'Wrap up' }] })
  const executeCommand = vi.fn().mockResolvedValue({ ok: true })
  window.api = {
    ...createDemoApi(),
    listAgents: async () => ({ ok: true, data: [agent] }),
    getProviders: async () => ({ ok: true, data: { providers: [] } }),
    listCommands,
    executeCommand,
    onEvent: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    await act(async () => root.render(createElement(App)))
    const row = Array.from(host.querySelectorAll('tr')).find((item) => item.textContent?.includes(agent.title))
    expect(row).toBeDefined()
    await act(async () => row!.click())
    expect(listCommands).toHaveBeenCalledExactlyOnceWith(agent.id)

    const textarea = host.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '/cl')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const location = { directory: agent.directory }
    const { raw } = createReleasedOpenCode('http://localhost', agent.directory, 'test')
    const update: OpenCodeEvent = { type: 'command.updated', id: 'event', created: 1, location, data: {} }
    const stream = v2Events(raw, { async *[Symbol.asyncIterator]() { yield update } }, agent.directory)
    for await (const { type } of stream) {
      const sendUpdate = (runtimeId: string) => act(async () => {
        for (const listener of listeners) listener({ runtimeId, ...location, event: { type, properties: {} } })
      })
      await sendUpdate('other-runtime')
      expect(listCommands).toHaveBeenCalledTimes(1)
      await sendUpdate(agent.runtimeId)
    }
    await act(async () => initialCommands.resolve({ ok: true, data: [] }))

    const press = (key: string) => act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    await press('Tab')
    expect(textarea.value).toBe('/close ')
    await press('Enter')
    expect(executeCommand).toHaveBeenCalledExactlyOnceWith(agent.id, 'close', '')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.api = previousApi
    vi.unstubAllGlobals()
  }
})
