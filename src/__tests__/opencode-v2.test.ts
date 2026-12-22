import { describe, expect, it, vi } from 'vitest'
import type { IntegrationAttempt, JobInfo, ModelInfo, OpenCodeEvent, SessionMessageInfo } from '@opencode/client'
import { createReleasedOpenCode } from '../main/services/opencode-v2'
import { v2Events, v2Message } from '../main/services/opencode-v2-events'

const previous: SessionMessageInfo = {
  id: 'previous', type: 'assistant', time: { created: 1 }, agent: 'build',
  model: { providerID: 'test', id: 'model' }, content: [{ type: 'text', text: 'old answer' }]
}
const prompt: SessionMessageInfo = { id: 'prompt', type: 'user', text: 'new question', time: { created: 2 } }
const reply: SessionMessageInfo = { ...previous, id: 'reply', time: { created: 3 } }

describe('OpenCode 2 stop', () => {
  function setup() {
    const { client, raw } = createReleasedOpenCode('http://localhost', process.cwd(), 'test')
    const interrupt = vi.spyOn(raw.session, 'interrupt').mockResolvedValue({ interrupted: false })
    const jobs: JobInfo[] = [
      { id: 'shell', kind: 'shell', sessionID: 'session', shellID: 'shell', command: 'sleep 30',
        status: 'running', time: { created: 1 } },
      { id: 'nested', kind: 'codemode', sessionID: 'child', status: 'running', time: { created: 1 } }
    ]
    const list = vi.spyOn(raw.experimental.job, 'list').mockResolvedValue(jobs)
    const cancel = vi.spyOn(raw.experimental.job, 'cancel').mockResolvedValue(undefined)
    vi.spyOn(raw.server, 'info').mockResolvedValue({ version: '2.6.6' })
    return { client, raw, interrupt, jobs, list, cancel }
  }

  it.each([
    { interrupted: false, version: '2.6.6' },
    { interrupted: true, version: '2.6.6' },
    { interrupted: false, version: '2.6.6+build' },
    { interrupted: false, version: '2.6.7-beta.1' },
    { interrupted: false, version: '2.7.0-beta.1' }
  ])('cancels background jobs on $version with active execution=$interrupted without waking the agent', async ({ interrupted, version }) => {
    const { client, raw, interrupt, jobs, list, cancel } = setup()
    interrupt.mockResolvedValue({ interrupted })
    vi.spyOn(raw.server, 'info').mockResolvedValue({ version })
    cancel.mockImplementation(async () => {
      expect(interrupt).toHaveBeenCalledWith({ sessionID: 'session', resume: false }, expect.anything())
    })
    await client.session.abort({ sessionID: 'session', cancelJobs: true })
    expect(list).toHaveBeenCalledWith({ sessionID: 'session', status: 'running', descendants: true }, expect.anything())
    expect(cancel.mock.calls.map(([input]) => input)).toEqual(jobs.map(({ id }) => ({ id, quiet: true })))
  })

  it('still interrupts sessions with no background jobs on older servers', async () => {
    const { client, raw, interrupt, list, cancel } = setup()
    list.mockResolvedValue([])
    vi.spyOn(raw.server, 'info').mockResolvedValue({ version: '2.4.5' })
    await client.session.abort({ sessionID: 'session', cancelJobs: true })
    expect(interrupt).toHaveBeenCalledOnce()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('attempts every cancellation and reports failures instead of claiming success', async () => {
    const { client, cancel } = setup()
    const pending = Promise.withResolvers<void>()
    cancel.mockRejectedValueOnce(new Error('Cancellation failed'))
    cancel.mockReturnValueOnce(pending.promise)
    const stopped = client.session.abort({ sessionID: 'session', cancelJobs: true })
    const result = expect(stopped).rejects.toThrow('Cancellation failed')
    let settled = false
    void stopped.catch(() => { settled = true })
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(2))
    expect(settled).toBe(false)
    pending.resolve()
    await result
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it.each(['2.4.5', '2.6.5', '2.6.5-rc.1', '2.6.6-rc.1', 'unknown'])('requires quiet cancellation support on %s before cancelling background jobs', async (version) => {
    const { client, raw, cancel } = setup()
    vi.spyOn(raw.server, 'info').mockResolvedValue({ version })
    await expect(client.session.abort({ sessionID: 'session', cancelJobs: true })).rejects.toThrow('2.6.6')
    expect(cancel).not.toHaveBeenCalled()
  })

  it('preserves background jobs and interrupt behavior for stall recovery', async () => {
    const { client, interrupt, list, cancel } = setup()
    await client.session.abort({ sessionID: 'session' })
    expect(interrupt).toHaveBeenCalledWith({ sessionID: 'session' }, undefined)
    expect(list).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
  })
})

it('keeps model aliases distinct when listing and selecting models', async () => {
  const location = { directory: process.cwd() }
  const { client, raw } = createReleasedOpenCode('http://localhost', location.directory, 'test')
  const standard: ModelInfo = {
    id: 'model', modelID: 'model', providerID: 'test', name: 'Standard',
    capabilities: { tools: false, input: ['text'], output: ['text'] },
    variants: [], time: { released: 0 }, cost: [], status: 'active', enabled: true,
    limit: { context: 1_000, output: 100 }
  }
  vi.spyOn(raw.provider, 'list').mockResolvedValue({ location, data: [
    { id: 'test', name: 'Test Provider', activation: 'enabled', package: 'test' }
  ] })
  const fast = { ...standard, id: 'model-fast', name: 'Fast', body: { speed: 'fast' } }
  vi.spyOn(raw.model, 'list').mockResolvedValue({ location, data: [standard, fast] })

  const result = await client.config.providers({ directory: location.directory })

  expect(result.data).toMatchObject({ providers: [{ id: 'test', models: {
    model: { id: 'model', name: 'Standard' },
    'model-fast': { id: 'model-fast', name: 'Fast' }
  } }] })

  vi.spyOn(raw.session, 'get').mockResolvedValue({
    id: 'session', projectID: 'project', location, cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 }
  })
  vi.spyOn(raw.model, 'default').mockResolvedValue({ location, data: fast })
  vi.spyOn(raw.session, 'prompt').mockResolvedValue({
    id: prompt.id, type: 'user', sessionID: 'session', time: prompt.time,
    payload: { text: prompt.text }, delivery: 'queue'
  })
  const switchModel = vi.spyOn(raw.session, 'switchModel').mockResolvedValue(undefined)
  for (const model of [undefined, { providerID: '', modelID: 'model-fast' }]) {
    switchModel.mockClear()
    await client.session.promptAsync({
      sessionID: 'session', model, variant: 'high', parts: [{ type: 'text', text: prompt.text }]
    })
    expect(switchModel).toHaveBeenLastCalledWith({
      sessionID: 'session', model: { providerID: 'test', id: 'model-fast', variant: 'high' }
    }, undefined)
  }
})

describe('OpenCode 2 synchronous prompt results', () => {
  it('returns only an assistant message after the submitted prompt', async () => {
    const { client, raw } = createReleasedOpenCode('http://localhost', process.cwd(), 'test')
    vi.spyOn(raw.session, 'prompt').mockResolvedValue({
      id: prompt.id, type: 'user', sessionID: 'session', time: prompt.time,
      payload: { text: prompt.text }, delivery: 'queue'
    })
    vi.spyOn(raw.experimental.session, 'wait').mockResolvedValue(undefined)
    const listMessages = vi.spyOn(raw.message, 'list')
    for (const [history, expected] of [
      [[prompt, previous], undefined],
      [[reply, prompt, previous], 'reply'],
      [[previous], undefined]
    ] as const) {
      listMessages.mockResolvedValue({ data: [...history], cursor: {} })
      const result = await client.session.prompt({ sessionID: 'session', parts: [{ type: 'text', text: 'new question' }] })
      expect(result.data?.info.id).toBe(expected)
    }
  })
})

it('returns the whole transcript in chronological order when history spans pages', async () => {
  const { client, raw } = createReleasedOpenCode('http://localhost', process.cwd(), 'test')
  const recent = Array.from({ length: 100 }, (_, index) => ({
    ...reply, id: `reply-${index}`, time: { created: index + 3 }
  }))
  vi.spyOn(raw.message, 'list').mockImplementation(async ({ cursor, order }) => {
    if (cursor && order) throw new Error('Cursor cannot be combined with order')
    if (cursor === 'older') return { data: [prompt, previous], cursor: {} }
    return { data: [...recent].reverse(), cursor: { next: 'older' } }
  })

  const result = await client.session.messages({ sessionID: 'session' })
  expect(result.data?.map((message) => message.info.id)).toEqual([previous.id, prompt.id, ...recent.map(({ id }) => id)])
})

it('preserves interrupted tool output without reporting a cancelled step as a session failure', async () => {
  const { raw } = createReleasedOpenCode('http://localhost', process.cwd(), 'test')
  const interrupted = { type: 'aborted', message: 'Step interrupted' }
  const message: SessionMessageInfo = {
    ...reply,
    time: { created: 3, completed: 4 },
    finish: 'error',
    error: interrupted,
    content: [{ type: 'tool', id: 'shell', name: 'shell', state: {
      status: 'error', input: { command: 'sleep 10' }, error: { ...interrupted, message: 'Tool execution interrupted: shell' }
    } }]
  }
  vi.spyOn(raw.session.message, 'get').mockResolvedValue(message)
  const failure = { type: 'aborted', message: 'The session could not resume after restarting' }
  const events: OpenCodeEvent[] = [
    {
      id: 'step', created: 4, durable: { aggregateID: 'session', seq: 1, version: 1 },
      type: 'session.step.failed', data: { sessionID: 'session', assistantMessageID: message.id, error: interrupted }
    },
    {
      id: 'execution', created: 5, durable: { aggregateID: 'session', seq: 2, version: 1 },
      type: 'session.execution.failed', data: { sessionID: 'session', error: failure }
    }
  ]
  const stream = { async *[Symbol.asyncIterator]() { yield* events } }
  const translated = await Array.fromAsync(v2Events(raw, stream, process.cwd()))
  expect(translated).toMatchObject([
    { type: 'message.updated', properties: { info: { error: undefined, time: { completed: 4 } } } },
    { type: 'message.part.updated', properties: { part: { state: { status: 'error', error: 'Tool execution interrupted: shell' } } } },
    { type: 'session.error', properties: { error: { name: 'aborted', data: { message: failure.message } } } },
    { type: 'session.idle', properties: { sessionID: 'session' } }
  ])
  expect(v2Message('session', { ...message, error: { type: 'unknown', message: 'Provider unavailable' } })?.info.error)
    .toMatchObject({ name: 'unknown', data: { message: 'Provider unavailable' } })
})

describe('OpenCode 2 MCP sign-in', () => {
  function setup() {
    const location = { directory: process.cwd() }
    const { client, raw } = createReleasedOpenCode('http://localhost', location.directory, 'test')
    const { signIn } = client.mcp
    if (!signIn) throw new Error('OpenCode 2 MCP sign-in is unavailable.')
    const integrationID = 'server-integration'
    const now = Date.now()
    const attempt: IntegrationAttempt = {
      attemptID: 'attempt', url: 'https://example.com/authorize', mode: 'auto',
      instructions: 'Approve in your browser.', time: { created: now, expires: now + 60_000 }
    }
    const list = vi.spyOn(raw.mcp, 'list').mockResolvedValue({ location, data: [
      { name: 'wiki', status: { status: 'needs_auth', error: 'Unauthorized' }, integrationID },
      { name: 'starting', status: { status: 'pending' }, integrationID: 'starting-integration' },
      { name: 'disabled', status: { status: 'disabled' } }
    ] })
    vi.spyOn(raw.integration, 'get').mockResolvedValue({ location, data: {
      id: integrationID, name: 'wiki', connections: [],
      methods: [{ type: 'oauth', id: 'oauth-method', label: 'Sign in' }]
    } })
    const connect = vi.spyOn(raw.integration.oauth, 'connect').mockResolvedValue({ location, data: attempt })
    const status = vi.spyOn(raw.integration.oauth, 'status')
    const cancel = vi.spyOn(raw.integration.oauth, 'cancel').mockResolvedValue(undefined)
    return { client, signIn, location, integrationID, attempt, list, connect, status, cancel }
  }

  it('uses the selected server integration and keeps pending connections distinct from missing auth', async () => {
    const { client, signIn, location, integrationID, attempt, list, connect, status, cancel } = setup()
    expect((await client.mcp.status({ directory: location.directory })).data).toEqual({
      wiki: { status: 'needs_auth', canSignIn: true, error: 'Unauthorized' },
      starting: { status: 'pending' },
      disabled: { status: 'disabled' }
    })
    status.mockResolvedValue({ location, data: { status: 'complete', time: attempt.time } })
    const openBrowser = vi.fn(async () => {
      list.mockResolvedValue({ location, data: [{ name: 'wiki', status: { status: 'connected' }, integrationID }] })
    })
    await signIn({ name: 'wiki', ...location }, {
      signal: new AbortController().signal, openBrowser, keepAlive: vi.fn()
    })
    expect(connect).toHaveBeenCalledWith({ location, integrationID, methodID: 'oauth-method' }, expect.anything())
    expect(openBrowser).toHaveBeenCalledExactlyOnceWith(attempt.url)
    expect(cancel).toHaveBeenCalledWith({ location, integrationID, attemptID: attempt.attemptID }, expect.anything())
  })

  it.each([
    ['rejected', 'Authorization rejected'],
    ['cancelled', 'aborted'],
    ['cancelled during setup', 'aborted'],
    ['blocked by the browser', 'Browser unavailable'],
    ['expired', 'expired']
  ])('cleans up when sign-in is %s', async (outcome, expected) => {
    const { signIn, location, attempt, connect, status, cancel } = setup()
    const controller = new AbortController()
    if (outcome === 'cancelled during setup') {
      connect.mockImplementation(async (_input, options) => {
        controller.abort()
        options?.signal?.throwIfAborted()
        return { location, data: attempt }
      })
    }
    status.mockImplementation(async (_input, options) => {
      options?.signal?.throwIfAborted()
      const { time } = attempt
      if (outcome === 'expired') return { location, data: { status: 'expired', time } }
      return { location, data: { status: 'failed', message: 'Authorization rejected', time } }
    })
    const openBrowser = vi.fn(async () => {
      if (outcome === 'cancelled') controller.abort()
      if (outcome === 'blocked by the browser') throw new Error('Browser unavailable')
    })
    await expect(signIn({ name: 'wiki', ...location }, {
      signal: controller.signal, openBrowser, keepAlive: vi.fn()
    })).rejects.toThrow(expected)
    if (outcome === 'cancelled during setup') expect(openBrowser).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('explains a rejected loopback callback without opening the browser or hiding other failures', async () => {
    const { signIn, location, connect, cancel } = setup()
    const openBrowser = vi.fn()
    const options = { signal: new AbortController().signal, openBrowser, keepAlive: vi.fn() }
    const rejection = new Error('Dynamic Client Registration rejected (HTTP 400): {"error":"invalid_client_metadata","error_description":"Redirect URI not allowed: http://127.0.0.1:53550/callback."}')
    connect.mockRejectedValueOnce(rejection)
    await expect(signIn({ name: 'wiki', ...location }, options)).rejects.toThrow('administrator must allow this callback')
    expect(openBrowser).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()

    const unavailable = new Error('Authorization server unavailable')
    connect.mockRejectedValueOnce(unavailable)
    await expect(signIn({ name: 'wiki', ...location }, options)).rejects.toBe(unavailable)
  })
})

describe('OpenCode 2 tool events', () => {
  it('streams tool progress and outcomes without fetching the message', async () => {
    const { raw } = createReleasedOpenCode('http://localhost', process.cwd(), 'test')
    const getMessage = vi.spyOn(raw.session.message, 'get').mockRejectedValue(new Error('Message endpoint unavailable'))
    const data = { sessionID: 'session', assistantMessageID: 'assistant', id: 'call' }
    const base = { id: 'event', created: 1, durable: { aggregateID: 'session', seq: 1, version: 1 as const } }
    const events: OpenCodeEvent[] = [
      { ...base, type: 'session.tool.input.started', data: { ...data, name: 'write' } },
      { ...base, type: 'session.tool.called', data: { ...data, input: { path: 'hello.txt' }, executed: true } },
      { ...base, type: 'session.tool.progress', data: { ...data, metadata: { sessionId: 'child' } } },
      { ...base, durable: { ...base.durable, version: 2 }, type: 'session.tool.success', data: {
        ...data, content: [{ type: 'text', text: 'written' }], executed: true
      } },
      { ...base, type: 'session.tool.input.started', data: { ...data, id: 'failed', name: 'read' } },
      { ...base, type: 'session.tool.called', data: { ...data, id: 'failed', input: { path: 'missing' }, executed: true } },
      { ...base, durable: { ...base.durable, version: 2 }, type: 'session.tool.failed', data: {
        ...data, id: 'failed', error: { type: 'unknown', message: 'not found' }, executed: true
      } }
    ]
    const translated = []
    for await (const event of v2Events(raw, { async *[Symbol.asyncIterator]() { yield* events } }, process.cwd())) {
      translated.push(event)
    }
    expect(getMessage).not.toHaveBeenCalled()
    expect(translated[2]).toMatchObject({ type: 'message.part.updated', properties: { part: {
      tool: 'write', state: { status: 'running', input: { path: 'hello.txt' }, metadata: { sessionId: 'child' } }
    } } })
    expect(translated[3]).toMatchObject({ type: 'message.part.updated', properties: { part: {
      tool: 'write', state: { status: 'completed', input: { path: 'hello.txt' }, output: 'written', metadata: { sessionId: 'child' } }
    } } })
    expect(translated.at(-1)).toMatchObject({ type: 'message.part.updated', properties: { part: {
      tool: 'read', state: { status: 'error', input: { path: 'missing' }, error: 'not found' }
    } } })
  })

  it('displays shell output before completion and stops reading once the shell is gone', async () => {
    const directory = process.cwd()
    const { raw } = createReleasedOpenCode('http://localhost', directory, 'test')
    const data = { sessionID: 'session', assistantMessageID: 'assistant', id: 'call' }
    const base = { id: 'event', created: 1, durable: { aggregateID: 'session', seq: 1, version: 1 as const } }
    const finished = Promise.withResolvers<void>()
    const shellOutput = vi.spyOn(raw.shell, 'output')
      .mockResolvedValueOnce({ location: { directory }, data: { output: 'first line\n', cursor: 11, size: 11, truncated: false } })
      .mockResolvedValueOnce({ location: { directory }, data: { output: 'second line\n', cursor: 23, size: 23, truncated: false } })
      .mockRejectedValueOnce({ _tag: 'ShellNotFoundError' })
    const source: AsyncIterable<OpenCodeEvent> = { async *[Symbol.asyncIterator]() {
      yield { ...base, type: 'session.tool.input.started', data: { ...data, name: 'shell' } }
      yield { ...base, type: 'session.tool.called', data: { ...data, input: { command: 'shell command' }, executed: true } }
      yield { ...base, type: 'session.tool.progress', data: { ...data, metadata: { shellID: 'shell-1' } } }
      await finished.promise
      yield { ...base, durable: { ...base.durable, version: 2 }, type: 'session.tool.success', data: {
        ...data, content: [{ type: 'text', text: 'first line\nsecond line\nfinal line\n' }], executed: true
      } }
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    } }
    const events = v2Events(raw, source, directory)
    vi.useFakeTimers()
    try {
      for (let index = 0; index < 3; index++) await events.next()
      const first = events.next()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(shellOutput).toHaveBeenCalledTimes(1)
      expect((await first).value).toMatchObject({ type: 'message.part.updated', properties: { part: {
        tool: 'shell', state: { status: 'running', output: 'first line\n', input: { command: 'shell command' } }
      } } })

      const second = events.next()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(shellOutput).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'shell-1', cursor: 11 }), expect.anything())
      expect((await second).value).toMatchObject({ properties: { part: { state: { output: 'first line\nsecond line\n' } } } })

      const terminal = events.next()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(shellOutput).toHaveBeenCalledTimes(3)
      finished.resolve()
      expect((await terminal).value).toMatchObject({ properties: { part: { state: {
        status: 'completed', output: 'first line\nsecond line\nfinal line\n'
      } } } })
      const end = events.next()
      await vi.advanceTimersByTimeAsync(5_000)
      expect((await end).done).toBe(true)
      expect(shellOutput).toHaveBeenCalledTimes(3)
    } finally {
      finished.resolve()
      const returned = events.return()
      await vi.runAllTimersAsync()
      await returned
      vi.useRealTimers()
    }
  })
})
