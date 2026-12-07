import { describe, expect, it, vi } from 'vitest'
import type { OpenCodeEvent, SessionMessageInfo } from '@opencode/client'
import { createReleasedOpenCode } from '../main/services/opencode-v2'
import { v2Events } from '../main/services/opencode-v2-events'

const previous: SessionMessageInfo = {
  id: 'previous', type: 'assistant', time: { created: 1 }, agent: 'build',
  model: { providerID: 'test', id: 'model' }, content: [{ type: 'text', text: 'old answer' }]
}
const prompt: SessionMessageInfo = { id: 'prompt', type: 'user', text: 'new question', time: { created: 2 } }
const reply: SessionMessageInfo = { ...previous, id: 'reply', time: { created: 3 } }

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
