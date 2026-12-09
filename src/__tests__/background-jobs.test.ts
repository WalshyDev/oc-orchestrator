// @vitest-environment jsdom
import type { JobInfo } from '@opencode/client'
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { App } from '../renderer/src/App'
import { createDemoApi } from '../renderer/src/demoApi'
import type { AgentStatusesPayload, IpcResult, OpenCodeEventPayload } from '../renderer/src/types/api'

vi.mock('../renderer/src/components/WorkspaceView', () => ({ WorkspaceView: () => null }))

it('shows restored jobs in the fleet and transcript while the parent can send another prompt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })

  const agent = {
    id: 'agent', runtimeId: 'runtime', runtimeMajor: 2 as const, sessionId: 'parent',
    directory: process.cwd(), projectName: 'Project', title: 'Background work', prompt: ''
  }
  const childId = 'child'
  const shell: JobInfo = {
    id: 'sh_test', shellID: 'sh_test', sessionID: agent.sessionId, kind: 'shell', status: 'running',
    command: 'npm test', title: 'npm test', time: { started: 1 }
  }
  const script: JobInfo = {
    id: 'cm_child', sessionID: childId, kind: 'codemode', status: 'running',
    title: 'Nested Code Mode script', time: { started: 2 }
  }
  const video: JobInfo = {
    id: 'video', sessionID: agent.sessionId, kind: 'video', status: 'running',
    title: 'Generate a video', path: 'video.mp4', time: { started: 3 }
  }
  const snapshot = (runningJobs: JobInfo[]): IpcResult<AgentStatusesPayload> => ({
    ok: true,
    data: {
      [agent.sessionId]: {
        agentId: agent.id, runtimeId: agent.runtimeId, status: { type: 'idle' }, activeSessionIds: [], runningJobs
      }
    }
  })
  const initial = snapshot([shell, script, { ...video, sessionID: 'untracked' }])
  const completedTool = (tool: string, metadata: Record<string, string>, input = {}) => ({
    id: `part-${tool}`, type: 'tool', tool, state: { status: 'completed', input, metadata }
  })
  const assistantMessage = (sessionID: string, parts: unknown[]) => ({
    info: { id: `reply-${sessionID}`, sessionID, role: 'assistant', time: { created: 1, completed: 2 } },
    parts
  })
  const eventListeners = new Set<(payload: OpenCodeEventPayload) => void>()
  const reconnectListeners = new Set<(payload: { runtimeId: string }) => void>()
  const stoppedListeners = new Set<(payload: { id: string }) => void>()
  const api = createDemoApi()
  const startup = Promise.withResolvers<Awaited<ReturnType<typeof api.getStatuses>>>()
  const getStatuses = vi.fn<typeof api.getStatuses>().mockResolvedValue(initial).mockReturnValueOnce(startup.promise)
  const previousApi = window.api
  window.api = {
    ...api,
    listAgents: async () => ({ ok: true, data: [agent] }),
    getProviders: async () => ({ ok: true, data: { providers: [] } }),
    listAllProviders: async () => ({ ok: true, data: { providers: [] } }),
    getStatuses,
    getMessages: async () => ({ ok: true, data: [assistantMessage(agent.sessionId, [
      completedTool('shell', { shellID: shell.shellID }, { command: shell.command }),
      completedTool('subagent', { sessionID: childId })
    ])] }),
    getChildSessions: async () => ({ ok: true, data: {
      complete: true,
      sessions: [{
        info: { id: childId, parentID: agent.sessionId },
        messages: [assistantMessage(childId, [completedTool('execute', { jobID: script.id })])]
      }]
    } }),
    onEvent: (listener) => {
      eventListeners.add(listener)
      return () => { eventListeners.delete(listener) }
    },
    onEventReconnected: (listener) => {
      reconnectListeners.add(listener)
      return () => { reconnectListeners.delete(listener) }
    },
    onRuntimeStopped: (listener) => {
      stoppedListeners.add(listener)
      return () => { stoppedListeners.delete(listener) }
    }
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const commits = vi.fn()
  const row = () => [...host.querySelectorAll('tr')].find((item) => item.textContent?.includes(agent.title))
  const transcript = () => host.querySelector('[data-transcript-scroll]')
  const jobs = () => transcript()?.querySelector('[aria-label="Running background tasks"]')?.textContent
  const shellCard = () => transcript()?.querySelector('[role="status"][title="shell · $ npm test"]')?.textContent
  const publishJob = (info: JobInfo) => act(async () => {
    for (const listener of eventListeners) {
      listener({
        runtimeId: agent.runtimeId, directory: agent.directory, event: { type: 'experimental.job.updated', properties: { info } }
      })
    }
  })
  const reconnect = () => act(async () => {
    for (const listener of reconnectListeners) listener({ runtimeId: agent.runtimeId })
  })

  try {
    await act(async () => root.render(createElement(Profiler, { id: 'app', onRender: commits }, createElement(App))))
    await act(async () => {
      for (const listener of stoppedListeners) listener({ id: agent.runtimeId })
      startup.resolve(initial)
    })
    expect(row()?.textContent).not.toContain('background task')
    await reconnect()
    expect(row()?.textContent).toContain('Running')
    expect(row()?.textContent).toContain('2 background tasks')
    commits.mockClear()
    await publishJob({ ...shell, time: { ...shell.time } })
    expect(commits).not.toHaveBeenCalled()
    await act(async () => {
      for (const info of [{ ...shell, title: {} }, { ...script, status: {} }, { ...script, kind: 'unknown' }]) {
        for (const listener of eventListeners) {
          listener({ runtimeId: agent.runtimeId, event: { type: 'experimental.job.updated', properties: { info } } })
        }
      }
    })
    expect(row()?.textContent).toContain('2 background tasks')
    await act(async () => row()!.click())
    expect(shellCard()).toContain('Running')
    expect(transcript()?.querySelector('[role="status"][title="subagent · execute"]')?.textContent).toContain('Running')
    expect(jobs()).toContain('Nested Code Mode script')
    expect(jobs()).not.toContain('Generate a video')
    expect(host.querySelector('[title="Send message"]')).not.toBeNull()
    expect(host.querySelector('[title="Stop agent"]')).toBeNull()
    expect(transcript()?.textContent).not.toContain('Agent is thinking')

    const stale = Promise.withResolvers<Awaited<ReturnType<typeof getStatuses>>>()
    getStatuses.mockReturnValueOnce(stale.promise)
    await reconnect()
    expect(getStatuses).toHaveBeenLastCalledWith(agent.runtimeId)
    await publishJob({ ...shell, status: 'completed' })
    expect(row()?.textContent).toContain('1 background task')
    expect(shellCard()).toContain('Completed')
    await act(async () => stale.resolve(initial))
    expect(jobs()).not.toContain('npm test')

    getStatuses.mockResolvedValueOnce(snapshot([video]))
    await reconnect()
    expect(jobs()).toContain('Generate a video')
    expect(jobs()).not.toContain('Nested Code Mode script')
    await publishJob({ ...video, status: 'cancelled' })
    expect(jobs()).toBeUndefined()
    expect(row()?.textContent).toContain('Idle')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.api = previousApi
    vi.unstubAllGlobals()
  }
})
