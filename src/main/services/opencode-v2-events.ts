import type {
  FormInfo, ModelRef, OpenCodeClient, OpenCodeEvent, PermissionRequest, SessionInfo,
  SessionMessageAssistantTool, SessionMessageInfo, SessionStructuredError, ToolContent
} from '@opencode/client'
import { SHELL_OUTPUT_LIMIT } from '../../shared/opencode'
import type { RuntimeEvent, RuntimeMessage, RuntimeModel, RuntimePart, RuntimeSession, RuntimeToolPart } from './runtime-client'

const SHELL_POLL_INTERVAL_MS = 1_000

export function v2Model(model: ModelRef): RuntimeModel {
  return { providerID: model.providerID, modelID: model.id, variant: model.variant }
}

export function v2Session(session: SessionInfo): RuntimeSession {
  return { ...session, directory: session.location.directory, model: session.model && v2Model(session.model) }
}

export function v2Permission(request: PermissionRequest) {
  return {
    id: request.id,
    sessionID: request.sessionID,
    permission: request.action,
    patterns: request.resources,
    always: request.save ?? [],
    metadata: request.metadata ?? {},
    tool: request.source && { messageID: request.source.messageID, callID: request.source.id }
  }
}

export function v2Question(form: FormInfo) {
  if (form.metadata?.kind !== 'question') return undefined
  const tool = form.metadata.tool
  return {
    id: form.id,
    sessionID: form.sessionID,
    tool: tool && typeof tool === 'object' && 'messageID' in tool && 'id' in tool &&
      typeof tool.messageID === 'string' && typeof tool.id === 'string'
      ? { messageID: tool.messageID, callID: tool.id } : undefined,
    questions: form.fields.map((field) => ({
      header: field.title ?? form.title,
      question: field.description ?? field.title ?? field.key,
      options: field.type === 'string' || field.type === 'multiselect'
        ? (field.options ?? []).map((option) => ({ label: option.label ?? option.value, description: option.description ?? '' }))
        : [],
      multiple: field.type === 'multiselect',
      custom: (field.type === 'string' || field.type === 'multiselect') && field.custom === true
    }))
  }
}

function v2Error(error: SessionStructuredError) {
  return { name: error.type, data: { message: error.message } }
}

function toolOutput(content: ToolContent[]): string {
  return content.filter((item) => item.type === 'text').map((item) => item.text).join('\n')
}

function partKey(messageID: string, type: string, id: number | string): string {
  return `${messageID}:${type}:${id}`
}

function v2Tool(sessionID: string, messageID: string, content: SessionMessageAssistantTool): RuntimeToolPart {
  let state: RuntimeToolPart['state']
  switch (content.state.status) {
    case 'streaming':
      state = { status: 'pending', input: {}, raw: content.state.input }
      break
    case 'completed':
      state = { ...content.state, output: toolOutput(content.state.content) }
      break
    case 'error':
      state = { ...content.state, error: content.state.error.message }
      break
    default:
      state = content.state
  }
  return { sessionID, messageID, id: partKey(messageID, 'tool', content.id), callID: content.id,
    type: 'tool', tool: content.name, state }
}

export function v2Message(sessionID: string, message: SessionMessageInfo): RuntimeMessage | undefined {
  const { id: messageID, time } = message
  const base = { sessionID, messageID }
  if (message.type === 'user' || message.type === 'synthetic') {
    const parts: RuntimePart[] = [{
      ...base, id: partKey(messageID, 'text', 0), type: 'text', text: message.text, synthetic: message.type === 'synthetic'
    }]
    if (message.type === 'user') {
      for (const [index, file] of (message.files ?? []).entries()) {
        parts.push({ ...base, id: partKey(messageID, 'file', index), type: 'file',
          mime: file.mime, filename: file.name, url: `data:${file.mime};base64,${file.data}` })
      }
    }
    return { info: { id: messageID, sessionID, role: 'user', time, ...(message.type === 'synthetic' && { synthetic: true }) }, parts }
  }
  if (message.type === 'compaction' && message.status === 'completed') {
    return {
      info: { id: messageID, sessionID, role: 'assistant', time: { ...time, completed: time.created }, finish: 'stop' },
      parts: [{ ...base, id: partKey(messageID, 'text', 0), type: 'text', text: message.summary }]
    }
  }
  if (message.type !== 'assistant') return undefined

  const { providerID, modelID } = v2Model(message.model)
  const ordinals = { text: 0, reasoning: 0 }
  // An interrupted step stays in the transcript. Execution failures arrive separately
  const error = message.error?.type === 'aborted' ? undefined : message.error
  return {
    info: {
      id: messageID, sessionID, role: 'assistant', time, agent: message.agent, providerID, modelID,
      model: v2Model(message.model), finish: message.finish, cost: message.cost, tokens: message.tokens,
      error: error && v2Error(error)
    },
    parts: message.content.map((content): RuntimePart => {
      if (content.type === 'tool') return v2Tool(sessionID, messageID, content)
      return { ...base, id: partKey(messageID, content.type, ordinals[content.type]++), type: content.type,
        text: content.text, time: { start: time.created } }
    })
  }
}

const event = (type: string, properties: unknown): RuntimeEvent => ({ type, properties })
const partEvent = (part: RuntimePart): RuntimeEvent => event('message.part.updated', { part })

function messageEvents(message: RuntimeMessage | undefined): RuntimeEvent[] {
  if (!message) return []
  return [event('message.updated', { info: message.info }), ...message.parts.map(partEvent)]
}

async function* withShellPolls(stream: AsyncIterable<OpenCodeEvent>, hasShells: () => boolean) {
  const iterator = stream[Symbol.asyncIterator]()
  let wake: (() => void) | undefined
  let next: { result: IteratorResult<OpenCodeEvent> } | { error: unknown } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let pollDue = false
  const readNext = () => {
    void iterator.next().then(
      (result) => { next = { result }; wake?.() },
      (error) => { next = { error }; wake?.() }
    )
  }
  try {
    readNext()
    while (true) {
      if (hasShells()) {
        timer ??= setTimeout(() => {
          pollDue = true
          wake?.()
        }, SHELL_POLL_INTERVAL_MS)
      } else if (timer) {
        clearTimeout(timer)
        timer = undefined
        pollDue = false
      }

      if (!next && !pollDue) {
        await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
      }
      if (next && 'error' in next) throw next.error
      if (next?.result.done) return
      if (pollDue) {
        timer = undefined
        pollDue = false
        yield null
      } else if (next) {
        const { value } = next.result
        next = undefined
        yield value
        readNext()
      }
    }
  } finally {
    clearTimeout(timer)
    await iterator.return?.()
  }
}

export async function* v2Events(
  client: OpenCodeClient,
  stream: AsyncIterable<OpenCodeEvent>,
  directory: string,
  signal?: AbortSignal
): AsyncGenerator<RuntimeEvent> {
  const tools = new Map<string, RuntimeToolPart>()
  const shells = new Map<string, { id: string; cursor: number; pollFailed?: boolean }>()
  const forgetTool = (key: string) => {
    tools.delete(key)
    shells.delete(key)
  }
  const forgetSessionTools = (sessionID: string) => {
    for (const [key, part] of tools) {
      if (part.sessionID === sessionID) forgetTool(key)
    }
  }
  const readMessage = async (sessionID: string, messageID: string) => {
    try {
      const timeout = AbortSignal.timeout(10_000)
      return v2Message(sessionID, await client.session.message.get({ sessionID, messageID }, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      }))
    } catch (error) {
      if (!signal?.aborted) console.warn('[OpenCode 2] Could not refresh a streamed message', { sessionID, messageID, error })
    }
  }

  for await (const item of withShellPolls(stream, () => shells.size > 0 && !signal?.aborted)) {
    if (item === null) {
      // Shell progress carries an ID. The output endpoint provides the new text
      const timeout = AbortSignal.timeout(SHELL_POLL_INTERVAL_MS)
      const pollSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      const updates = await Promise.all([...shells].map(async ([key, shell]) => {
        const part = tools.get(key)
        if (part?.state.status !== 'running') return
        try {
          const { data } = await client.shell.output({
            id: shell.id, location: { directory }, cursor: shell.cursor, limit: SHELL_OUTPUT_LIMIT
          }, { signal: pollSignal })
          shell.pollFailed = false
          shell.cursor = data.cursor
          if (!data.output) return
          const previous = data.truncated ? '' : part.state.output ?? ''
          const output = (previous + data.output).slice(-SHELL_OUTPUT_LIMIT)
          const updated = { ...part, state: { ...part.state, output } }
          tools.set(key, updated)
          return partEvent(updated)
        } catch (error) {
          // A finished shell may disappear before its tool result arrives
          if (error && typeof error === 'object' && '_tag' in error && error._tag === 'ShellNotFoundError') {
            shells.delete(key)
          } else if (!signal?.aborted && !shell.pollFailed) {
            shell.pollFailed = true
            console.warn('[OpenCode 2] Could not read shell output', { shellID: shell.id, sessionID: part.sessionID, error })
          }
        }
      }))
      for (const update of updates) if (update) yield update
      continue
    }
    if (item.type !== 'experimental.job.updated' && item.location && item.location.directory !== directory) continue
    switch (item.type) {
      case 'session.created':
        yield event(item.type, { info: { ...item.data, id: item.data.sessionID, directory: item.data.location.directory } })
        break
      case 'session.renamed':
        yield event('session.updated', { info: { id: item.data.sessionID, title: item.data.title } })
        break
      case 'session.deleted':
        forgetSessionTools(item.data.sessionID)
        yield event(item.type, { info: { id: item.data.sessionID } })
        break
      case 'session.idle':
      case 'session.status':
      case 'permission.replied':
      case 'server.connected':
      case 'model.updated':
      case 'command.updated':
      case 'experimental.job.updated':
        yield event(item.type, item.data)
        break
      case 'session.execution.started':
        yield event('session.status', { sessionID: item.data.sessionID, status: { type: 'busy' } })
        break
      case 'session.execution.succeeded':
      case 'session.execution.interrupted':
        forgetSessionTools(item.data.sessionID)
        yield event('session.idle', { sessionID: item.data.sessionID })
        break
      case 'session.retry.scheduled':
        yield event('session.status', { sessionID: item.data.sessionID, status: {
          type: 'retry', attempt: item.data.attempt, next: item.data.at, message: item.data.error.message
        } })
        break
      case 'session.execution.failed':
        forgetSessionTools(item.data.sessionID)
        yield event('session.error', { sessionID: item.data.sessionID, error: v2Error(item.data.error) })
        yield event('session.idle', { sessionID: item.data.sessionID })
        break
      case 'session.inbox.delivered':
        yield* messageEvents(await readMessage(item.data.sessionID, item.data.inboxID))
        break
      case 'session.step.started': {
        const { assistantMessageID: id, sessionID, agent, model, started } = item.data
        yield event('message.updated', { info: { id, sessionID, role: 'assistant', agent, ...v2Model(model), time: { created: started } } })
        break
      }
      case 'session.text.started':
      case 'session.text.ended':
      case 'session.reasoning.started':
      case 'session.reasoning.ended': {
        const { sessionID, assistantMessageID: messageID, ordinal } = item.data
        const type = item.type.startsWith('session.text.') ? 'text' : 'reasoning'
        yield partEvent({ sessionID, messageID, id: partKey(messageID, type, ordinal), type,
          text: 'text' in item.data ? item.data.text : '', time: { start: item.created } })
        break
      }
      case 'session.text.delta':
      case 'session.reasoning.delta': {
        const { sessionID, assistantMessageID: messageID, ordinal, delta } = item.data
        const type = item.type === 'session.text.delta' ? 'text' : 'reasoning'
        yield event('message.part.delta', { sessionID, messageID, partID: partKey(messageID, type, ordinal), field: 'text', delta })
        break
      }
      case 'session.tool.input.started': {
        const { sessionID, assistantMessageID: messageID, id, name } = item.data
        const key = partKey(messageID, 'tool', id)
        const part: RuntimeToolPart = { sessionID, messageID, id: key, callID: id, type: 'tool', tool: name,
          state: { status: 'pending', input: {} } }
        tools.set(key, part)
        yield partEvent(part)
        break
      }
      case 'session.tool.called':
      case 'session.tool.progress':
      case 'session.tool.success':
      case 'session.tool.failed': {
        const { sessionID, assistantMessageID, id } = item.data
        const key = partKey(assistantMessageID, 'tool', id)
        let part = tools.get(key)
        if (!part && item.type === 'session.tool.progress'
          && typeof item.data.metadata.shellID !== 'string' && typeof item.data.metadata.sessionID !== 'string') break
        if (!part) {
          const message = await readMessage(sessionID, assistantMessageID)
          part = message?.parts.find((candidate): candidate is RuntimeToolPart => candidate.type === 'tool' && candidate.callID === id)
        }
        if (!part) break
        const { input, metadata } = part.state
        switch (item.type) {
          case 'session.tool.called':
            part = { ...part, state: { status: 'running', input: item.data.input, metadata } }
            break
          case 'session.tool.progress':
            part = { ...part, state: { ...part.state, metadata: { ...metadata, ...item.data.metadata } } }
            break
          case 'session.tool.success':
            part = { ...part, state: { status: 'completed', input, output: toolOutput(item.data.content), metadata: item.data.metadata ?? metadata } }
            break
          case 'session.tool.failed':
            part = { ...part, state: { status: 'error', input, error: item.data.error.message, metadata: item.data.metadata ?? metadata } }
            break
        }
        if (item.type === 'session.tool.success' || item.type === 'session.tool.failed') {
          forgetTool(key)
        } else {
          tools.set(key, part)
          const shellID = part.state.metadata?.shellID
          if (part.tool === 'shell' && part.state.status === 'running' && typeof shellID === 'string' && shells.get(key)?.id !== shellID) {
            shells.set(key, { id: shellID, cursor: 0 })
          }
        }
        yield partEvent(part)
        break
      }
      case 'session.step.ended':
      case 'session.step.failed':
        for (const [key, part] of tools) {
          if (part.messageID === item.data.assistantMessageID) forgetTool(key)
        }
        yield* messageEvents(await readMessage(item.data.sessionID, item.data.assistantMessageID))
        break
      case 'session.compaction.ended':
        yield event('session.compacted', { sessionID: item.data.sessionID })
        break
      case 'permission.asked':
        yield event(item.type, v2Permission(item.data))
        break
      case 'form.created': {
        const request = v2Question(item.data.form)
        if (request) yield event('question.asked', request)
        break
      }
      case 'form.replied':
        yield event('question.replied', { ...item.data, requestID: item.data.id })
        break
      case 'form.cancelled':
        yield event('question.rejected', { ...item.data, requestID: item.data.id })
        break
    }
  }
}
