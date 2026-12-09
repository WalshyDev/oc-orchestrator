// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createDemoApi } from '../renderer/src/demoApi'
import { useAgentStore } from '../renderer/src/hooks/useAgentStore'
import type { AgentLaunchedPayload, OpenCodeEventPayload } from '../renderer/src/types/api'

it('loads a restored agent transcript on selection after the first history read times out', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const api = createDemoApi()
  const base = {
    runtimeId: '', directory: '/tmp/project', projectName: 'project',
    prompt: 'Investigate startup', title: 'Startup', labelIds: ['in_review']
  }
  const agents = [undefined, 'running', 'completed', 'errored'].map((persistedStatus, index) => ({
    ...base, id: `restored-${index}`, sessionId: `restored-session-${index}`, persistedStatus
  }))
  const restored = agents[0]
  const savedMessages = [base.prompt, ...Array.from({ length: 11 }, (_, index) => `Saved message ${index + 1}`)]
  const history = savedMessages.map((text, index) => ({
    info: { id: `saved-${index}`, sessionID: restored.sessionId, role: index === 0 ? 'user' : 'assistant', time: { created: index + 1 } },
    parts: [{ id: `part-${index}`, type: 'text', text }]
  }))
  api.listAgents = async () => ({ ok: true, data: agents })
  api.getStatuses = async () => ({ ok: true, data: {} })
  const getMessages = vi.fn<typeof api.getMessages>().mockResolvedValue({ ok: false, error: 'Timeout waiting for server to start' })
  const sendMessage = vi.fn<typeof api.sendMessage>()
  const updateAgentMeta = vi.spyOn(api, 'updateAgentMeta')
  api.getMessages = getMessages
  api.sendMessage = sendMessage
  api.getChildSessions = async () => ({ ok: false, error: 'Runtime unavailable' })
  api.getTodos = async () => ({ ok: false, error: 'Runtime unavailable' })
  api.getConfig = async () => ({ ok: false, error: 'Runtime unavailable' })
  api.getProviders = async () => ({ ok: false, error: 'Runtime unavailable' })
  api.listAllProviders = async () => ({ ok: true, data: { providers: [] } })
  api.listQuestions = async () => ({ ok: true, data: [] })
  api.listPermissions = async () => ({ ok: true, data: [] })
  api.isAgentsRestored = async () => ({ ok: true, data: true })
  let onLaunched: (payload: AgentLaunchedPayload) => void = () => {}
  api.onAgentLaunched = (callback) => {
    onLaunched = callback
    return () => {}
  }
  let onEvent: (payload: OpenCodeEventPayload) => void = () => {}
  api.onEvent = (callback) => {
    onEvent = callback
    return () => {}
  }
  let onReset: Parameters<typeof api.onSessionReset>[0] = () => {}
  api.onSessionReset = (callback) => {
    onReset = callback
    return () => {}
  }
  window.api = api
  let store: ReturnType<typeof useAgentStore>
  function Probe({ selectedAgentId }: { selectedAgentId?: string }) {
    store = useAgentStore(selectedAgentId)
    return null
  }
  const transcript = () => store.getMessagesForSession(restored.sessionId).flatMap((message) => message.parts.map((part) => part.text))
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(Probe)))
    expect(store!.initializing).toBe(false)
    expect(store!.agents.map((agent) => agent.status)).toEqual([
      'disconnected', 'disconnected', 'completed', 'errored'
    ])
    expect(transcript()).toEqual([base.prompt])

    vi.useFakeTimers()
    getMessages.mockClear()
    await act(async () => root.render(createElement(Probe, { selectedAgentId: restored.id })))
    expect(transcript()).toEqual([base.prompt])

    const recovered = Promise.withResolvers<Awaited<ReturnType<typeof getMessages>>>()
    getMessages.mockReturnValueOnce(recovered.promise)
    await act(async () => vi.advanceTimersByTimeAsync(1_000))

    const runtimeId = 'runtime-recovered'
    const last = history.at(-1)!
    const liveText = `${last.parts[0].text} with a live update`
    await act(async () => {
      onLaunched({ ...restored, runtimeId })
      window.dispatchEvent(new Event('focus'))
      onEvent({ runtimeId, event: { type: 'message.updated', properties: { info: last.info } } })
      onEvent({ runtimeId, event: { type: 'message.part.updated', properties: {
        part: { ...last.parts[0], sessionID: restored.sessionId, messageID: last.info.id, text: liveText }
      } } })
    })
    await act(async () => recovered.resolve({ ok: true, data: history }))
    expect(transcript()).toEqual([...savedMessages.slice(0, -1), liveText])
    expect(getMessages.mock.calls).toEqual([[restored.id], [restored.id]])
    expect(sendMessage).not.toHaveBeenCalled()
    expect(store!.agents[0].status).toBe('idle')
    expect(store!.agents[0].runtimeId).toBe(runtimeId)
    expect(store!.agents[0].labelIds).toEqual(['in_review'])

    const legacyRead = Promise.withResolvers<Awaited<ReturnType<typeof getMessages>>>()
    getMessages.mockClear().mockReturnValueOnce(legacyRead.promise).mockResolvedValue({ ok: true, data: history })
    await act(async () => window.dispatchEvent(new Event('focus')))
    await act(async () => onLaunched({ ...restored, taskSummary: 'Waiting for prompt...', runtimeId: 'runtime-v2', runtimeMajor: 2 }))
    expect(store!.agents[0].taskSummary).toBe(base.prompt)
    await act(async () => legacyRead.resolve({ ok: true, data: [...history, {
      info: { id: 'legacy-only', sessionID: restored.sessionId, role: 'assistant', time: { created: 100 } },
      parts: [{ id: 'legacy-part', type: 'text', text: 'Later OpenCode 1 activity' }]
    }] }))
    const migratedTranscript = transcript()
    expect(migratedTranscript).toContain(savedMessages.at(-1))
    expect(migratedTranscript).not.toContain('Later OpenCode 1 activity')
    expect(store!.agents[0].runtimeMajor).toBe(2)
    await act(async () => onEvent({ runtimeId, event: {
      type: 'message.updated', properties: { info: { ...last.info, id: 'legacy-live', parentID: history[0].info.id } }
    } }))
    expect(store!.getMessagesForSession(restored.sessionId).map(({ id }) => id)).not.toContain('legacy-live')

    const afterCompaction = Promise.withResolvers<Awaited<ReturnType<typeof getMessages>>>()
    getMessages.mockClear().mockReturnValueOnce(afterCompaction.promise)
    await act(async () => onEvent({ runtimeId: 'runtime-v2', event: {
      type: 'session.compacted', properties: { sessionID: restored.sessionId }
    } }))
    expect(getMessages.mock.calls).toEqual([[restored.id]])
    expect(transcript()).toEqual(migratedTranscript)
    await act(async () => afterCompaction.resolve({ ok: false, error: 'History unavailable' }))
    expect(transcript()).toEqual(migratedTranscript)

    const beforeReset = Promise.withResolvers<Awaited<ReturnType<typeof getMessages>>>()
    getMessages.mockClear().mockResolvedValue({ ok: true, data: [] }).mockReturnValueOnce(beforeReset.promise)
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(getMessages.mock.calls).toEqual([[restored.id]])
    expect(transcript()).toEqual(migratedTranscript)

    await act(async () => onReset({ id: restored.id, sessionId: 'new-session', oldSessionId: restored.sessionId, branchName: '', prompt: '', title: '' }))
    await act(async () => beforeReset.resolve({ ok: true, data: history }))
    expect(transcript()).toEqual([])

    const latestPrompt = 'Prompt sent outside the fleet'
    getMessages.mockResolvedValue({ ok: true, data: [
      { info: { id: 'user-1', sessionID: 'new-session', role: 'user', time: { created: 1 } },
        parts: [{ id: 'text-1', type: 'text', text: 'Earlier prompt' }] },
      { info: { id: 'user-2', sessionID: 'new-session', role: 'user', time: { created: 2 } },
        parts: [{ id: 'text-2', type: 'text', text: latestPrompt }] },
      { info: { id: 'user-3', sessionID: 'new-session', role: 'user', time: { created: 3 } },
        parts: [{ id: 'text-3', type: 'text', synthetic: true, text: 'Internal context' }] }
    ] })
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(store!.agents[0].taskSummary).toBe(latestPrompt)
    expect(updateAgentMeta).toHaveBeenCalledWith(restored.id, { taskSummary: latestPrompt })
  } finally {
    await act(async () => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('reconciles OpenCode 2 session activity without overwriting newer events', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const api = createDemoApi()
  const parent = {
    id: 'parent-agent', sessionId: 'parent-session', runtimeId: 'v2-runtime', runtimeMajor: 2 as const,
    title: 'Parent', directory: '/tmp/project', projectName: 'Project', prompt: ''
  }
  const childId = 'child-session'
  const grandchildId = 'grandchild-session'
  const subagentJob = {
    id: grandchildId, sessionID: childId, kind: 'subagent' as const, status: 'running' as const,
    childSessionID: grandchildId, agent: 'review', description: 'Review', time: { started: 1 }
  }
  const snapshot = (activeSessionIds: string[]) => ({
    ok: true as const,
    data: {
      [parent.sessionId]: {
        agentId: parent.id, runtimeId: parent.runtimeId, activeSessionIds,
        status: { type: activeSessionIds.includes(parent.sessionId) ? 'busy' : 'idle' },
        runningJobs: [subagentJob]
      }
    }
  })
  api.listAgents = async () => ({ ok: true, data: [parent] })
  const getStatuses = vi.fn<typeof api.getStatuses>().mockResolvedValue(snapshot([grandchildId]))
  api.getStatuses = getStatuses
  api.getMessages = async () => ({ ok: true, data: [] })
  api.getProviders = async () => ({ ok: true, data: { providers: [] } })
  api.listAllProviders = async () => ({ ok: true, data: { providers: [] } })
  api.getChildSessions = async () => ({
    ok: true,
    data: {
      sessions: [
        { info: { id: childId, parentID: parent.sessionId }, messages: [] },
        { info: { id: grandchildId, parentID: childId }, messages: [] }
      ],
      complete: true
    }
  })
  let onEvent: (payload: OpenCodeEventPayload) => void = () => {}
  api.onEvent = (listener) => {
    onEvent = listener
    return () => {}
  }
  let onRestored: Parameters<typeof api.onAgentsRestored>[0] = () => {}
  api.onAgentsRestored = (listener) => {
    onRestored = listener
    return () => {}
  }
  const previousApi = window.api
  window.api = api
  let store: ReturnType<typeof useAgentStore>
  function Probe() {
    store = useAgentStore()
    return null
  }
  const root = createRoot(document.createElement('div'))
  const pollStatuses = () => act(async () => vi.advanceTimersByTimeAsync(30_000))
  const parentStatus = () => store.agents.find(({ id }) => id === parent.id)?.status
  const assertActivity = (running: boolean) => {
    expect(parentStatus()).toBe('idle')
    expect(store!.runningSubagentSessions).toEqual(new Set(running ? [parent.sessionId, childId, grandchildId] : []))
    expect(store!.backgroundJobsByAgent.get(parent.id)).toEqual(running ? [subagentJob] : undefined)
  }
  const publishStatus = (event: OpenCodeEventPayload['event']) => act(async () => onEvent({
    runtimeId: parent.runtimeId, directory: parent.directory, event
  }))
  const publishParentBusy = () => publishStatus({
    type: 'session.status', properties: { sessionID: parent.sessionId, status: { type: 'busy' } }
  })

  try {
    await act(async () => root.render(createElement(Probe)))
    assertActivity(true)

    const missed = Promise.withResolvers<Awaited<ReturnType<typeof getStatuses>>>()
    getStatuses.mockReturnValueOnce(missed.promise)
    await pollStatuses()
    await publishStatus({ type: 'session.idle', properties: { sessionID: childId } })
    await act(async () => missed.resolve(snapshot([])))
    assertActivity(false)

    getStatuses.mockResolvedValueOnce(snapshot([grandchildId]))
    await pollStatuses()
    assertActivity(true)

    const stale = Promise.withResolvers<Awaited<ReturnType<typeof getStatuses>>>()
    getStatuses.mockReturnValueOnce(stale.promise)
    await pollStatuses()
    await publishStatus({ type: 'session.idle', properties: { sessionID: grandchildId } })
    assertActivity(false)
    await act(async () => stale.resolve(snapshot([grandchildId])))
    assertActivity(false)

    const staleIdle = Promise.withResolvers<Awaited<ReturnType<typeof getStatuses>>>()
    getStatuses.mockReturnValueOnce(staleIdle.promise)
    await pollStatuses()
    await publishParentBusy()
    expect(parentStatus()).toBe('running')
    await act(async () => staleIdle.resolve(snapshot([])))
    expect(parentStatus()).toBe('running')

    const staleBusy = Promise.withResolvers<Awaited<ReturnType<typeof getStatuses>>>()
    getStatuses.mockReturnValueOnce(staleBusy.promise)
    await pollStatuses()
    await publishStatus({ type: 'session.idle', properties: { sessionID: parent.sessionId } })
    expect(parentStatus()).toBe('idle')
    await act(async () => staleBusy.resolve(snapshot([parent.sessionId])))
    expect(parentStatus()).toBe('idle')

    const olderPoll = Promise.withResolvers<Awaited<ReturnType<typeof getStatuses>>>()
    getStatuses.mockReturnValueOnce(olderPoll.promise).mockResolvedValueOnce(snapshot([parent.sessionId]))
    await pollStatuses()
    await pollStatuses()
    expect(parentStatus()).toBe('running')
    await act(async () => olderPoll.resolve(snapshot([])))
    expect(parentStatus()).toBe('running')

    const restoreSnapshot = Promise.withResolvers<Awaited<ReturnType<typeof getStatuses>>>()
    getStatuses.mockReturnValueOnce(restoreSnapshot.promise)
    await act(async () => { onRestored() })
    await publishParentBusy()
    await act(async () => restoreSnapshot.resolve(snapshot([])))
    expect(parentStatus()).toBe('running')
  } finally {
    await act(async () => root.unmount())
    window.api = previousApi
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
