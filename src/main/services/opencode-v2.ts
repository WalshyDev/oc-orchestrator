import { OpenCode, type ModelRef, type OpenCodeClient } from '@opencode/client'
import { realpathSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { SHELL_OUTPUT_LIMIT } from '../../shared/opencode'
import type { RuntimeClient, RuntimeMcpSignInOptions, RuntimeMessage, RuntimeRequestOptions, RuntimeSession } from './runtime-client'
import { v2Events, v2Message, v2Permission, v2Question, v2Session } from './opencode-v2-events'

type Prompt = Parameters<RuntimeClient['session']['prompt']>[0]
const PAGE_SIZE = 100
const MCP_OAUTH_REQUEST_TIMEOUT_MS = 60_000
const MCP_OAUTH_POLL_INTERVAL_MS = 1_000

export function v2Authorization(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
}

export async function waitForV2Migration(client: OpenCodeClient): Promise<void> {
  const signal = AbortSignal.timeout(120_000)
  try {
    while (!signal.aborted) {
      const migration = await client.experimental.migration.v1.status({ signal })
      if (migration.status === 'completed') return
      if (migration.status === 'error') throw new Error(`OpenCode 2 history migration failed: ${migration.error}`)
      await delay(250, undefined, { signal })
    }
    signal.throwIfAborted()
  } catch (error) {
    if (signal.aborted) throw new Error('OpenCode 2 history migration timed out')
    throw error
  }
}

export function createReleasedOpenCode(baseUrl: string, directory: string, password: string) {
  const raw = OpenCode.make({ baseUrl, headers: { authorization: v2Authorization(password) },
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }) })
  const checkHealth = async () => {
    const { version } = await raw.server.info({ signal: AbortSignal.timeout(5_000) })
    if (!/^2\./.test(version)) throw new Error('OpenCode returned an invalid /api/info response')
    return version
  }
  return { raw, checkHealth, client: adaptV2(raw, directory) }
}

function adaptV2(raw: OpenCodeClient, directory: string): RuntimeClient {
  const canonical = realpathSync(directory)
  const location = (input?: { directory?: string }) => ({ directory: input?.directory ?? canonical })
  const getForm = async (requestID: string, input: { directory?: string }, options?: RuntimeRequestOptions) => {
    const form = (await raw.form.list({ location: location(input) }, options)).data.find((item) => item.id === requestID)
    if (!form || form.metadata?.kind !== 'question') throw new Error(`OpenCode question ${requestID} is no longer pending`)
    return form
  }
  const wait = (sessionID: string, options?: RuntimeRequestOptions) => raw.experimental.session.wait({ sessionID }, options)

  async function signInMcp(
    input: { name: string; directory: string },
    { signal, openBrowser, keepAlive }: RuntimeMcpSignInOptions
  ): Promise<void> {
    const scope = { location: location(input) }
    const requestOptions = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(MCP_OAUTH_REQUEST_TIMEOUT_MS)]) })
    const findServer = async (options: RuntimeRequestOptions) =>
      (await raw.mcp.list(scope, options)).data.find((server) => server.name === input.name)

    const options = requestOptions()
    const server = await findServer(options)
    if (server?.status.status === 'connected') return
    if (!server?.integrationID) throw new Error(`${input.name} does not support OAuth sign-in.`)
    const integration = { ...scope, integrationID: server.integrationID }
    const { data } = await raw.integration.get(integration, options)
    const method = data.methods.find((method) => method.type === 'oauth')
    if (!method) throw new Error(`${input.name} does not support OAuth sign-in.`)

    signal.throwIfAborted()
    // Wait for the attempt ID so closing the modal can cancel it on the server.
    const { data: attempt } = await raw.integration.oauth.connect(
      { ...integration, methodID: method.id },
      { signal: AbortSignal.timeout(MCP_OAUTH_REQUEST_TIMEOUT_MS) }
    ).catch((error: unknown) => {
      if (error instanceof Error && /Redirect URI not allowed: http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/])/i.test(error.message)) {
        throw Object.assign(new Error(
          'The MCP server rejected OpenCode\'s local OAuth callback. Its administrator must allow this callback, ' +
          'or provide an approved MCP endpoint for desktop clients.\n\n' +
          error.message
        ), { cause: error })
      }
      throw error
    })
    const attemptRef = { ...integration, attemptID: attempt.attemptID }
    try {
      if (attempt.mode !== 'auto') throw new Error(`${input.name} requires signing in through OpenCode's /mcps.`)
      signal.throwIfAborted()
      await openBrowser(attempt.url)
      while (true) {
        keepAlive()
        const { data: status } = await raw.integration.oauth.status(attemptRef, requestOptions())
        if (status.status === 'complete') break
        if (status.status === 'failed') throw new Error(status.message)
        if (status.status === 'expired' || Date.now() >= attempt.time.expires) {
          throw new Error(`Sign-in for ${input.name} expired. Try again.`)
        }
        await delay(MCP_OAUTH_POLL_INTERVAL_MS, undefined, { signal })
      }
    } finally {
      await raw.integration.oauth.cancel(attemptRef, { signal: AbortSignal.timeout(5_000) }).catch(() => {
        console.warn('[OpenCode 2] Could not cancel MCP sign-in:', input.name)
      })
    }

    const reconnectDeadline = AbortSignal.timeout(MCP_OAUTH_REQUEST_TIMEOUT_MS)
    const reconnect = { signal: AbortSignal.any([signal, reconnectDeadline]) }
    try {
      while (true) {
        keepAlive()
        const updated = await findServer(reconnect)
        if (updated?.status.status !== 'pending' && updated?.status.status !== 'needs_auth') return
        await delay(MCP_OAUTH_POLL_INTERVAL_MS, undefined, reconnect)
      }
    } catch (error) {
      if (!reconnectDeadline.aborted || signal.aborted) throw error
    }
  }

  async function selectModel(sessionID: string, model: Prompt['model'], variant: string | undefined, options?: RuntimeRequestOptions) {
    if (!model && !variant) return
    const current = (await raw.session.get({ sessionID }, options)).model
    let selected: ModelRef | undefined = model && { providerID: model.providerID, id: model.modelID, variant }
    if (selected && !selected.providerID) {
      const { data } = await raw.model.list({ location: location() }, options)
      const matches = data.filter((item) => item.enabled && item.id === selected?.id)
      if (matches.length !== 1) throw new Error(`Select a provider for OpenCode model ${selected.id}`)
      selected.providerID = matches[0].providerID
    }
    if (!selected && current) selected = { ...current, variant }
    if (!selected) {
      const { data } = await raw.model.default({ location: location() }, options)
      if (!data) throw new Error('Select a model to use a model variant')
      selected = { providerID: data.providerID, id: data.id, variant }
    }
    if (selected.id !== current?.id || selected.providerID !== current?.providerID || selected.variant !== current?.variant) {
      await raw.session.switchModel({ sessionID, model: selected }, options)
    }
  }

  async function prompt(input: Prompt, options?: RuntimeRequestOptions): Promise<string> {
    const { sessionID, parts, noReply, model, variant, agent, messageID: id } = input
    const text = (parts ?? []).flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
    if (agent) await raw.session.switchAgent({ sessionID, agent }, options)
    await selectModel(sessionID, model, variant, options)
    if (noReply && parts?.some((part) => part.type === 'text' && part.synthetic)) {
      return (await raw.session.synthetic({ sessionID, id, text, resume: false }, options)).id
    }
    const files = (parts ?? []).flatMap((part) => part.type === 'file' ? [{ uri: part.url, name: part.filename }] : [])
    return (await raw.session.prompt({ sessionID, id, text, files, resume: !noReply }, options)).id
  }

  async function messages(
    sessionID: string, limit: number | undefined, cursor: string | undefined, options?: RuntimeRequestOptions
  ): Promise<{ data: RuntimeMessage[]; nextCursor: string | null }> {
    const data: RuntimeMessage[] = []
    const size = limit ?? PAGE_SIZE
    do {
      const page = await raw.message.list({ sessionID, limit: size, cursor, order: cursor ? undefined : 'desc' }, options)
      for (const item of page.data) {
        const message = v2Message(sessionID, item)
        if (message) data.push(message)
      }
      const next = page.data.length < size ? undefined : page.cursor.next ?? undefined
      if (next && next === cursor) throw new Error('OpenCode history pagination did not advance')
      cursor = next
    } while (cursor && limit === undefined)
    return { data: data.reverse(), nextCursor: cursor ?? null }
  }

  async function listSessions(
    input: NonNullable<Parameters<typeof raw.session.list>[0]>,
    options?: RuntimeRequestOptions
  ): Promise<RuntimeSession[]> {
    const results: RuntimeSession[] = []
    let cursor: string | undefined
    do {
      const limit = Math.min((input.limit ?? Infinity) - results.length, PAGE_SIZE)
      const page = await raw.session.list({ ...input, limit, cursor, order: 'desc', archived: false }, options)
      results.push(...page.data.map(v2Session))
      if (page.data.length < limit || results.length >= (input.limit ?? Infinity)) break
      const next = page.cursor.next ?? undefined
      if (next && next === cursor) throw new Error('OpenCode session pagination did not advance')
      cursor = next
    } while (cursor)
    return results
  }

  return {
    session: {
      create: async (input, options) => ({ data: v2Session(await raw.session.create({
        location: location(input), title: input?.title, parentID: input?.parentID
      }, options)) }),
      get: async ({ sessionID }, options) => ({ data: v2Session(await raw.session.get({ sessionID }, options)) }),
      update: async ({ sessionID, title, time }, options) => ({ data: await raw.session.update({ sessionID, title,
        archived: time?.archived === undefined ? undefined : time.archived > 0 }, options) }),
      delete: async ({ sessionID }, options) => ({ data: await raw.session.remove({ sessionID }, options) }),
      list: async (input, options) => ({ data: await listSessions({
        directory: input?.directory, search: input?.search, limit: input?.limit, parentID: input?.roots ? null : undefined
      }, options) }),
      listByProject: async (input, options) => {
        const { project } = await raw.location.get({ location: location(input) }, options)
        return { data: await listSessions({ project: project.id, parentID: null, limit: input.limit }, options) }
      },
      children: async ({ sessionID }, options) => ({ data: await listSessions({ parentID: sessionID }, options) }),
      fork: async ({ sessionID, messageID }, options) => ({ data: v2Session(await raw.session.fork({ sessionID, before: messageID }, options)) }),
      status: async (_input, options) => ({ data: Object.fromEntries(
        Object.keys(await raw.session.active(options)).map((sessionID) => [sessionID, { type: 'busy' } as const])
      ) }),
      messages: ({ sessionID, limit, before }, options) => messages(sessionID, limit, before, options),
      message: async ({ sessionID, messageID }, options) => ({ data: v2Message(sessionID,
        await raw.session.message.get({ sessionID, messageID }, options)) }),
      promptAsync: async (input, options) => ({ data: await prompt(input, options) }),
      prompt: async (input, options) => {
        const id = await prompt(input, options)
        if (input.noReply) {
          return { data: v2Message(input.sessionID, await raw.session.message.get({ sessionID: input.sessionID, messageID: id }, options)) }
        }
        await wait(input.sessionID, options)
        let cursor: string | undefined
        let reply: RuntimeMessage | undefined
        do {
          const page = await messages(input.sessionID, PAGE_SIZE, cursor, options)
          for (const message of page.data.reverse()) {
            if (message.info.id === id) return { data: reply }
            if (!reply && message.info.role === 'assistant') reply = message
          }
          cursor = page.nextCursor ?? undefined
        } while (cursor)
        return { data: undefined }
      },
      command: async ({ sessionID, command, arguments: text }, options) => {
        if (!command) throw new Error('Select an OpenCode command')
        await raw.session.command({ sessionID, name: command, text: text ?? '' }, options)
        await wait(sessionID, options)
        return { data: true }
      },
      summarize: async ({ sessionID }, options) => {
        await raw.session.compact({ sessionID }, options)
        await wait(sessionID, options)
        return { data: true }
      },
      abort: async ({ sessionID, cancelJobs }, options) => {
        if (!cancelJobs) return { data: await raw.session.interrupt({ sessionID }, options) }
        const request = { ...options, signal: AbortSignal.any([
          AbortSignal.timeout(30_000), ...(options?.signal ? [options.signal] : [])
        ]) }
        const data = await raw.session.interrupt({ sessionID, resume: false }, request)
        const jobs = await raw.experimental.job.list({ sessionID, status: 'running', descendants: true }, request)
        if (jobs.length) {
          const { version } = await raw.server.info(request)
          const release = /^2\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version)
          const minor = Number(release?.[1])
          const patch = Number(release?.[2])
          if (!release || minor < 6 || (minor === 6 && (patch < 6 || (patch === 6 && release[3])))) {
            throw new Error('Stopping background jobs without resuming the agent requires OpenCode 2.6.6 or later. Upgrade OpenCode and retry Stop.')
          }
          const results = await Promise.allSettled(jobs.map(({ id }) =>
            raw.experimental.job.cancel({ id, quiet: true }, request)
          ))
          const failed = results.find((result) => result.status === 'rejected')
          if (failed?.status === 'rejected') throw failed.reason
        }
        return { data }
      },
      share: async () => { throw new Error('OpenCode 2 does not expose session sharing through its server API') },
      todo: async () => ({ data: [] })
    },
    listRunningJobs: (options) => raw.experimental.job.list({ status: 'running' }, options),
    getBackgroundShellOutput: async ({ sessionID, shellID, cursor }, options) => {
      const jobs = await raw.experimental.job.list({ sessionID, kind: 'shell', status: 'running', descendants: true }, options)
      if (!jobs.some((job) => job.kind === 'shell' && job.shellID === shellID)) return

      try {
        const { data } = await raw.shell.output({ id: shellID, location: location(), cursor, limit: SHELL_OUTPUT_LIMIT }, options)
        return data
      } catch (error) {
        if (error && typeof error === 'object' && '_tag' in error && error._tag === 'ShellNotFoundError') return
        throw error
      }
    },
    event: {
      subscribe: async (_input, options) => {
        const signal = options?.signal
        const stream = raw.event.subscribe({ signal })[Symbol.asyncIterator]()
        const first = await stream.next()
        if (first.done) throw new Error('OpenCode 2 closed the event stream before connecting')
        return { stream: v2Events(raw, { async *[Symbol.asyncIterator]() {
          try {
            yield first.value
            for (let next = await stream.next(); !next.done; next = await stream.next()) yield next.value
          } finally {
            await stream.return?.()
          }
        } }, canonical, signal) }
      }
    },
    permission: {
      list: async (input, options) => ({ data: (await raw.permission.request.list({ location: location(input) }, options)).data.map(v2Permission) }),
      reply: async (input, options) => {
        const { requestID, reply, message } = input
        const { data } = await raw.permission.request.list({ location: location(input) }, options)
        const request = data.find((item) => item.id === requestID)
        if (!request || !reply) throw new Error(`OpenCode permission ${requestID} is no longer pending`)
        return { data: await raw.permission.reply({ sessionID: request.sessionID, requestID, decision: reply, message }, options) }
      }
    },
    question: {
      list: async (input, options) => ({ data: (await raw.form.list({ location: location(input) }, options)).data.flatMap((form) => {
        const question = v2Question(form)
        return question ? [question] : []
      }) }),
      reply: async (input, options) => {
        const form = await getForm(input.requestID, input, options)
        const answers = input.answers ?? []
        const answer = Object.fromEntries(form.fields.flatMap((field, index) => {
          const values = answers[index] ?? []
          if (!values.length) return []
          return [[field.key, field.type === 'multiselect' ? values : values[0]]]
        }))
        return { data: await raw.session.form.reply({ sessionID: form.sessionID, formID: form.id, answer }, options) }
      },
      reject: async (input, options) => {
        const form = await getForm(input.requestID, input, options)
        return { data: await raw.session.form.cancel({ sessionID: form.sessionID, formID: form.id }, options) }
      }
    },
    config: {
      get: async (input, options) => {
        const scope = { location: location(input) }
        const entries = await raw.config.get(scope, options)
        const configured = entries.filter((entry) => entry.type === 'document').reverse().find((entry) => entry.info.model)?.info.model
        let model: string | undefined
        if (typeof configured === 'string') model = configured.split('#')[0]
        else if (configured) model = `${configured.providerID}/${configured.model}`
        const variant = typeof configured === 'string' ? configured.split('#')[1] : configured?.variant
        return { data: { model, variant } }
      },
      providers: async (input, options) => {
        const scope = { location: location(input) }
        const [providers, models] = await Promise.all([raw.provider.list(scope, options), raw.model.list(scope, options)])
        return { data: { providers: providers.data.map(({ id, name }) => ({ id, name,
          models: Object.fromEntries(models.data.filter((model) => model.enabled && model.providerID === id).map((model) => [model.id, {
            id: model.id, name: model.name, limit: model.limit,
            variants: Object.fromEntries(model.variants.map(({ id, body }) => [id, body ?? {}]))
          }]))
        })) } }
      },
      update: async () => { throw new Error('Edit OpenCode 2 configuration in its configuration file') }
    },
    mcp: {
      status: async (input, options) => ({ data: Object.fromEntries((await raw.mcp.list({ location: location(input) }, options)).data
        .map(({ name, status, integrationID }) => [name, status.status === 'needs_auth' && integrationID
          ? { ...status, canSignIn: true } : status])) }),
      connect: async (input, options) => ({ data: await raw.experimental.mcp.connect({ server: input.name, location: location(input) }, options) }),
      disconnect: async (input, options) => ({ data: await raw.experimental.mcp.disconnect({ server: input.name, location: location(input) }, options) }),
      signIn: signInMcp
    },
    instance: { dispose: async (_input, options) => ({ data: await raw.location.reload(options) }) },
    project: { list: async (_input, options) => ({ data: await raw.project.list(undefined, options) }) },
    app: { agents: async (input, options) => ({ data: (await raw.agent.list({ location: location(input) }, options)).data
      .map((agent) => ({ ...agent, name: agent.id })) }) },
    command: { list: async (input, options) => ({ data: (await raw.command.list({ location: location(input) }, options)).data }) },
    tool: { ids: async () => { throw new Error('OpenCode 2 does not expose tool IDs through its server API') } }
  }
}
