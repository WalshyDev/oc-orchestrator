// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { DetailDrawer } from '../renderer/src/components/DetailDrawer'
import { createDemoApi } from '../renderer/src/demoApi'
import type { AgentRuntime } from '../renderer/src/types'

it('offers to switch an idle session from Config and shows migration errors', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  const previousApi = window.api
  const error = 'OpenCode 1 has changes newer than the migrated session'
  const resumeAgent = vi.fn().mockResolvedValue({ ok: false, error })
  window.api = {
    ...createDemoApi(), resumeAgent,
    listOpenCodeInstallations: async () => ({ ok: true, data: [{ major: 1, version: '1.18.35' }, { major: 2, version: '2.4.5' }] })
  }
  const agent: AgentRuntime = {
    id: 'agent-1', sessionId: 'ses_config', name: 'Agent', projectId: 'project',
    projectName: 'Project', branchName: 'branch', isWorktree: true, workspaceName: 'workspace',
    taskSummary: 'Task', status: 'running', labelIds: [], model: 'model', prUrl: null,
    lastActivityAt: 'now', lastActivityAtMs: 1, runtimeMajor: 1
  }
  const workspacePath = '/tmp/agent-worktree'
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const render = async (overrides?: Partial<AgentRuntime>) => act(async () => root.render(createElement(DetailDrawer, {
    agent: { ...agent, ...overrides }, workspacePath, messages: [], onClose: () => {}
  })))
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)
  const click = async (label: string) => {
    const item = button(label)
    if (!item) throw new Error(`Missing button: ${label}`)
    await act(async () => item.click())
  }

  try {
    await render()
    await click('Config')
    expect(button('Switch to OpenCode 2')?.disabled).toBe(true)
    await render({ status: 'idle' })
    await click('Switch to OpenCode 2')
    expect(resumeAgent).toHaveBeenCalledExactlyOnceWith({
      directory: workspacePath, sessionId: agent.sessionId, expectedAgentId: agent.id, runtimeMajor: 2
    })
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(error)
    expect(host.textContent).toContain('OpenCode 1.x')
    await render({ status: 'idle', runtimeMajor: 2 })
    expect(button('Switch to OpenCode 2')).toBeUndefined()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.api = previousApi
    vi.unstubAllGlobals()
  }
})
