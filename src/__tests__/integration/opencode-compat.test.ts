import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { openCodeEventFields, openCodeEventId } from '../../shared/opencode'
import { SETTINGS_STORAGE_KEY } from '../../shared/settings'
import type { RuntimeClient } from '../../main/services/runtime-client'

vi.mock('electron', () => ({
  app: { getAppPath: () => process.cwd(), getPath: () => tmpdir(), setBadgeCount: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: class {
    show(): void {}
    static isSupported(): boolean {
      return false
    }
  }
}))
vi.mock('../../main/services/database', () => {
  const prefs = new Map<string, string>()
  return { database: { getPreference: (key: string) => prefs.get(key), setPreference: (key: string, value: string) => prefs.set(key, value) } }
})

const { runtimeManager } = await import('../../main/services/runtime-manager')
const { agentController } = await import('../../main/services/agent-controller')
const { database } = await import('../../main/services/database')
const { EventBridge } = await import('../../main/services/event-bridge')

interface ModelMessage {
  role: string
  content: unknown
  tool_call_id?: string
}

async function until(check: () => boolean | Promise<boolean>, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('Timed out waiting for OpenCode')
}

describe.skipIf(!process.env.OPENCODE_INTEGRATION)('OpenCode conversation compatibility (integration)', () => {
  let root: string
  let directory: string
  let bridge: InstanceType<typeof EventBridge> | undefined
  let runtimeMajor: 1 | 2
  const requests: ModelMessage[][] = []
  const modelOptions: Array<{ model: string; reasoning_effort?: string }> = []
  const events: Array<{ type: string; properties: unknown }> = []
  const held = new Set<ServerResponse>()
  const model = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
    }
    const body = JSON.parse(raw) as { messages: ModelMessage[]; model: string; reasoning_effort?: string }
    requests.push(body.messages)
    modelOptions.push({ model: body.model, reasoning_effort: body.reasoning_effort })
    const user = body.messages.filter((message) => message.role === 'user').at(-1)
    const text = JSON.stringify(user?.content ?? '')
    const completed = (id: string): boolean =>
      body.messages.some((message) => message.role === 'tool' && message.tool_call_id === id)
    const tool = (() => {
      if (text.includes('compat-permission') && !completed('call_permission')) {
        return {
          id: 'call_permission',
          name: 'write',
          arguments: JSON.stringify({
            [runtimeMajor === 2 ? 'path' : 'filePath']: join(directory, 'hello.txt'),
            content: 'hello world'
          })
        }
      }
      if (text.includes('compat-question') && !completed('call_question')) {
        return {
          id: 'call_question',
          name: 'question',
          arguments: JSON.stringify({
            questions: [{
              question: 'Pick a color',
              header: 'Color',
              options: [{ label: 'Blue', description: 'Blue' }]
            }]
          })
        }
      }
      if (text.includes('compat-background')) {
        const job = ['first', 'second'].find((name) => !completed(`call_${name}`))
        if (job) {
          return {
            id: `call_${job}`,
            name: 'shell',
            arguments: JSON.stringify({
              command: `printf '${job} started\\n'; while [ ! -f .finish-${job} ]; do sleep 0.1; done; printf '${job} finished\\n'`,
              workdir: directory,
              background: true,
              timeout: 30_000
            })
          }
        }
      }
      return undefined
    })()
    const answer = (() => {
      if (text.includes('compat-permission')) return 'PERMISSION_OK'
      if (text.includes('compat-question')) return 'QUESTION_OK'
      if (text.includes('compat-resume')) return 'RESUME_OK'
      if (text.includes('compat-background')) return 'BACKGROUND_OK'
      return 'STREAM_OK'
    })()
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const chunk = (delta?: unknown, finish: string | null = null): void => {
      const data = {
        id: 'completion_1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'compat',
        choices: delta === undefined ? [] : [{ index: 0, delta, finish_reason: finish }],
        usage: delta === undefined ? { prompt_tokens: 17, completion_tokens: 5, total_tokens: 22 } : undefined
      }
      res.write(`data: ${JSON.stringify(data)}\n\n`)
    }
    chunk({ role: 'assistant' })
    if (text.includes('compat-hang')) {
      held.add(res)
      res.on('close', () => held.delete(res))
      return
    }
    if (tool) {
      chunk({
        tool_calls: [{
          index: 0,
          id: tool.id,
          type: 'function',
          function: { name: tool.name, arguments: tool.arguments }
        }]
      })
      chunk({}, 'tool_calls')
    } else {
      chunk({ content: answer })
      chunk({}, 'stop')
    }
    chunk()
    res.end('data: [DONE]\n\n')
  })

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'oco-compat-')))
    directory = join(root, 'project')
    mkdirSync(directory)
    for (const [key, path] of Object.entries({
      HOME: root,
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_DATA_HOME: join(root, 'data'),
      XDG_CACHE_HOME: join(root, 'cache'),
      XDG_STATE_HOME: join(root, 'state'),
      OPENCODE_TEST_HOME: root,
      OPENCODE_DB: join(root, 'opencode.db'),
      OPENCODE_V2_DB: join(root, 'opencode-v2.db'),
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
      OPENCODE_EXPERIMENTAL_CODE_MODE: '0'
    })) {
      vi.stubEnv(key, path)
    }
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', undefined)
    vi.stubEnv('OC_ORCHESTRATOR_OPENCODE_V2_CANONICAL_DB', undefined)
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    const address = model.address()
    if (!address || typeof address === 'string') {
      throw new Error('Model stub did not start')
    }
    const config = join(root, 'opencode.json')
    writeFileSync(config, JSON.stringify({
      model: 'compat/compat',
      small_model: 'compat/compat',
      plugin: [],
      permission: { '*': 'allow', edit: 'ask' },
      command: {
        'review-default': { model: 'compat/review', template: 'compat-review-default' },
        'review-medium': { model: 'compat/review', variant: 'medium', template: 'compat-review-medium' }
      },
      provider: {
        compat: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Compatibility test',
          options: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'dummy' },
          models: {
            compat: {
              name: 'Compatibility test',
              tool_call: true,
              limit: { context: 32000, output: 4096 },
              variants: { max: { reasoningEffort: 'high' } }
            },
            review: {
              name: 'Command test',
              tool_call: true,
              limit: { context: 32000, output: 4096 },
              options: { reasoningEffort: 'medium' },
              variants: { medium: { reasoningEffort: 'medium' }, max: { reasoningEffort: 'high' } }
            }
          }
        }
      }
    }))
    vi.stubEnv('OPENCODE_CONFIG', config)
  })

  afterAll(async () => {
    bridge?.stop()
    agentController.stopAll()
    for (const res of held) {
      res.destroy()
    }
    model.closeAllConnections()
    await new Promise<void>((resolve) => model.close(() => resolve()))
    vi.unstubAllEnvs()
    if (root) {
      rmSync(root, { recursive: true, force: true })
    }
  })

  const messages = async (client: RuntimeClient, sessionID: string) => {
    const result = await client.session.messages({ sessionID }, { throwOnError: true })
    return result.data ?? []
  }
  const hasAnswer = async (client: RuntimeClient, sessionID: string, text: string) => {
    const sessionMessages = await messages(client, sessionID)
    return sessionMessages.some((message) =>
      message.info.role === 'assistant' &&
      message.parts.some((part) => part.type === 'text' && part.text === text)
    )
  }

  it('uses command effort and model defaults without changing the session selection', { timeout: 60_000 }, async () => {
    const runtime = await runtimeManager.ensureRuntime(directory)
    const agent = await agentController.launchAgent({ directory, title: 'Command effort', model: 'compat/compat', modelVariant: 'max' })

    for (const [command, variant] of [['review-default', undefined], ['review-medium', 'medium']] as const) {
      modelOptions.length = 0
      const result = await agentController.executeCommand(agent.id, command, '') as {
        info: { providerID: string; modelID: string; variant?: string }
      }
      expect(result.info).toMatchObject({ providerID: 'compat', modelID: 'review' })
      expect(result.info.variant).toBe(variant)
      expect(modelOptions).toContainEqual({ model: 'review', reasoning_effort: 'medium' })
    }

    expect(agentController.getAgent(agent.id)).toMatchObject({
      modelOverride: { providerID: 'compat', modelID: 'compat' },
      variantOverride: 'max'
    })
    await agentController.sendMessage(agent.id, 'compat-resume')
    await until(() => hasAnswer(runtime.client, agent.sessionId, 'RESUME_OK'))
    expect(modelOptions).toContainEqual({ model: 'compat', reasoning_effort: 'high' })
  })

  it('persists prompts, streams replies, handles tools and aborts, and resumes after restart', { timeout: 120_000 }, async () => {
    const runtime = await runtimeManager.ensureRuntime(directory)
    if ((await runtimeManager.installations()).length === 1) {
      await expect(runtimeManager.ensureRuntime(directory, runtime.major === 1 ? 2 : 1)).rejects.toThrow('not found')
    }
    runtimeMajor = runtime.major
    expect(runtime.version).toBeTruthy()
    if (runtime.major === 1) {
      const probe = await runtime.client.session.create({ title: 'Saved prompt' }, { throwOnError: true })
      const probeID = probe.data!.id
      await runtime.client.session.prompt(
        { sessionID: probeID, noReply: true, parts: [{ type: 'text', text: 'saved prompt' }] },
        { throwOnError: true }
      )
      expect((await messages(runtime.client, probeID)).flatMap((message) => message.parts)).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'saved prompt' })])
      )
      await runtime.client.session.delete({ sessionID: probeID }, { throwOnError: true })
    }
    if (process.env.OPENCODE_EXPECT_COMPAT) {
      expect(runtime.messagePersistenceCompat).toBe(process.env.OPENCODE_EXPECT_COMPAT === '1')
    }
    expect(
      (await runtime.client.session.list()).data?.some((session) => session.title === 'OCO compatibility check')
    ).toBe(false)

    bridge = new EventBridge(runtime.id, directory, runtime.client, (event) => events.push(event))
    await bridge.start()
    const stream = await agentController.launchAgent({ directory, model: 'compat/compat', prompt: 'compat-stream' })
    await until(() => hasAnswer(runtime.client, stream.sessionId, 'STREAM_OK'))
    expect(requests.some((request) =>
      request.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('compat-stream'))
    )).toBe(true)
    await until(() => events.some((event) => event.type === 'message.part.delta'))
    await until(() => events.some(({ type, properties }) =>
      type === 'session.idle' && openCodeEventId(openCodeEventFields(properties)?.sessionID) === stream.sessionId
    ), 5_000)

    const permission = await agentController.launchAgent({ directory, model: 'compat/compat', prompt: 'compat-permission' })
    let permissionID: string | undefined
    await until(async () => {
      const result = await runtime.client.permission.list({ directory }, { throwOnError: true })
      permissionID = result.data?.find((request) => request.sessionID === permission.sessionId)?.id
      return !!permissionID
    })
    await agentController.respondToPermission(permission.id, permissionID!, 'once')
    await until(() => hasAnswer(runtime.client, permission.sessionId, 'PERMISSION_OK'))
    expect(readFileSync(join(directory, 'hello.txt'), 'utf8')).toBe('hello world')
    expect((await messages(runtime.client, permission.sessionId)).flatMap((message) => message.parts)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool',
          tool: 'write',
          state: expect.objectContaining({ status: 'completed' })
        })
      ])
    )

    const question = await agentController.launchAgent({ directory, model: 'compat/compat', prompt: 'compat-question' })
    let questionID: string | undefined
    await until(async () => {
      const result = await runtime.client.question.list({ directory }, { throwOnError: true })
      questionID = result.data?.find((request) => request.sessionID === question.sessionId)?.id
      return !!questionID
    })
    await agentController.replyToQuestion(question.id, questionID!, [['Blue']])
    await until(() => hasAnswer(runtime.client, question.sessionId, 'QUESTION_OK'))
    expect(requests.some((request) =>
      request.some((message) => message.role === 'tool' && JSON.stringify(message.content).includes('Blue'))
    )).toBe(true)

    const hang = await agentController.launchAgent({ directory, model: 'compat/compat', prompt: 'compat-hang' })
    await until(() => held.size > 0)
    expect((await runtime.client.session.status()).data?.[hang.sessionId]?.type).toBe('busy')
    await agentController.abortAgent(hang.id)
    await until(async () => (await runtime.client.session.status()).data?.[hang.sessionId]?.type !== 'busy')
    expect(events.filter((event) =>
      event.type === 'session.error' && JSON.stringify(event.properties).includes('MessageAbortedError') === false
    )).toEqual([])

    bridge.stop()
    agentController.removeAgent(stream.id)
    await runtimeManager.stopRuntime(runtime.id)
    const resumed = await agentController.resumeAgent({ directory, sessionId: stream.sessionId })
    const restarted = runtimeManager.getRuntime(resumed.runtimeId)!
    expect(await hasAnswer(restarted.client, stream.sessionId, 'STREAM_OK')).toBe(true)
    await agentController.sendMessage(resumed.id, 'compat-resume')
    await until(() => hasAnswer(restarted.client, stream.sessionId, 'RESUME_OK'))
    expect(requests.some((request) =>
      request.some((message) => message.role === 'assistant' && JSON.stringify(message.content).includes('STREAM_OK')) &&
      request.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('compat-resume'))
    )).toBe(true)
  })

  it.skipIf(!process.env.OPENCODE_V2_PATH)('resumes migrated history in the same fleet row and preserves both runtime choices on restore', { timeout: 120_000 }, async () => {
    expect(await runtimeManager.installations()).toEqual(expect.arrayContaining([
      expect.objectContaining({ major: 1 }), expect.objectContaining({ major: 2 })
    ]))
    const source = await runtimeManager.ensureRuntime(directory, 1)
    runtimeMajor = source.major
    const legacy = await agentController.launchAgent({ directory, title: 'Legacy history', model: 'compat/compat', prompt: 'compat-stream' })
    const remaining = await agentController.launchAgent({ directory, title: 'Stay on OpenCode 1' })
    const sessionId = legacy.sessionId
    const agentId = legacy.id
    agentController.updateAgentMeta(agentId, { taskSummary: 'Kept fleet summary' })
    await until(() => hasAnswer(source.client, sessionId, 'STREAM_OK'))
    await until(async () => (await source.client.session.status()).data?.[sessionId]?.type !== 'busy')

    expect(await runtimeManager.ensureRuntime(directory)).toBe(source)
    database.setPreference(SETTINGS_STORAGE_KEY, JSON.stringify({ defaultRuntimeMajor: 2 }))
    const target = await runtimeManager.ensureRuntime(directory)
    expect(target.major).toBe(2)
    expect(target.id).not.toBe(source.id)
    const sessions = await agentController.listSessions(directory, 100, 2)
    expect(sessions.sessions.find((entry) => entry.id === sessionId)).toMatchObject({
      id: sessionId, directory, title: 'Legacy history', runtimeMajor: 2, upgradeFromV1: true
    })
    expect(await agentController.getSessionFirstPrompt(directory, sessionId, 2)).toBe('compat-stream')
    const resumed = await agentController.resumeAgent({ directory, sessionId, runtimeMajor: 2, expectedAgentId: agentId })
    expect(resumed).toMatchObject({ id: agentId, sessionId, runtimeMajor: 2, taskSummary: 'Kept fleet summary' })
    const requestStart = requests.length
    await agentController.sendMessage(agentId, 'compat-resume')
    await until(() => hasAnswer(target.client, sessionId, 'RESUME_OK'))
    expect(await hasAnswer(source.client, sessionId, 'RESUME_OK')).toBe(false)
    expect(requests.slice(requestStart).some((request) =>
      request.some((message) => message.role === 'assistant' && JSON.stringify(message.content).includes('STREAM_OK')) &&
      request.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('compat-resume'))
    )).toBe(true)

    const newer = await agentController.launchAgent({ directory, title: 'Created after the snapshot', runtimeMajor: 1 })
    await expect(agentController.resumeAgent({ directory, sessionId: newer.sessionId, runtimeMajor: 2 })).rejects.toThrow()
    expect(agentController.getAgent(newer.id)).toMatchObject({ sessionId: newer.sessionId, runtimeMajor: 1, runtimeId: source.id })

    await agentController.sendMessage(remaining.id, 'compat-stream')
    await until(() => hasAnswer(source.client, remaining.sessionId, 'STREAM_OK'))
    await until(async () => (await source.client.session.status()).data?.[remaining.sessionId]?.type !== 'busy')
    await agentController.stopRuntime(source.id)
    await expect(agentController.resumeAgent({ directory, sessionId: remaining.sessionId, runtimeMajor: 2 }))
      .rejects.toThrow('newer than the migrated session')
    expect(agentController.getAgent(remaining.id)).toMatchObject({ runtimeMajor: 1, runtimeId: source.id })

    await Promise.all(runtimeManager.getAllRuntimes().map(({ id }) => agentController.stopRuntime(id)))
    agentController.stopAll()
    await agentController.restorePersistedAgents()
    expect(agentController.getAgent(agentId)).toMatchObject({ id: agentId, sessionId, runtimeMajor: 2, taskSummary: 'Kept fleet summary' })
    expect(agentController.getAgent(remaining.id)).toMatchObject({ sessionId: remaining.sessionId, runtimeMajor: 1 })
    const restored = runtimeManager.getRuntime(agentController.getAgent(agentId)!.runtimeId)!
    expect(await hasAnswer(restored.client, sessionId, 'RESUME_OK')).toBe(true)
  })

  it('reports running shell jobs and stops them after their parent turn is idle', { timeout: 60_000 }, async ({ skip }) => {
    if (!(await runtimeManager.installations()).some(({ major }) => major === 2)) return skip()
    const runtime = await runtimeManager.ensureRuntime(directory, 2)
    const jobEvents: Array<{ type: string; properties: unknown }> = []
    const stream = new EventBridge(runtime.id, directory, runtime.client, (event) => jobEvents.push(event))
    await stream.start()
    try {
      const agent = await agentController.launchAgent({
        directory, runtimeMajor: 2, model: 'compat/compat', prompt: 'compat-background'
      })
      const { sessionId } = agent
      await until(() => hasAnswer(runtime.client, sessionId, 'BACKGROUND_OK'))
      await until(async () => !(await runtime.client.session.status()).data?.[sessionId])
      const shellParts = (await messages(runtime.client, sessionId)).flatMap(({ parts }) => parts).flatMap((part) =>
        part.type === 'tool' && part.tool === 'shell' && part.state.status === 'completed' ? [part] : []
      )
      expect(shellParts).toHaveLength(2)
      const [first, second] = shellParts.map(({ state }) => openCodeEventId(state.metadata?.shellID))
      if (!first || !second) throw new Error('Background commands did not return shell IDs')
      expect(first).not.toBe(second)

      const statuses = async () => (await agentController.getSessionStatuses())[sessionId]
      expect(await statuses()).toMatchObject({
        status: { type: 'idle' },
        runningJobs: expect.arrayContaining([first, second].map((id) =>
          expect.objectContaining({ id, sessionID: sessionId, kind: 'shell', status: 'running' })
        ))
      })
      const sawJob = (id: unknown, status: string) => jobEvents.some((event) => {
        const info = openCodeEventFields(openCodeEventFields(event.properties)?.info)
        return event.type === 'experimental.job.updated' && info?.id === id && info?.status === status
      })
      await until(() => sawJob(first, 'running') && sawJob(second, 'running'))
      await expect(agentController.getBackgroundShellOutput(agent.id, first, 0)).resolves.toMatchObject({
        output: 'first started\n'
      })
      const other = await runtime.client.session.create({ directory, title: 'Other session' })
      expect(other.data).toBeDefined()
      await expect(runtime.client.getBackgroundShellOutput!({
        sessionID: other.data!.id, shellID: first, cursor: 0
      })).resolves.toBeUndefined()

      writeFileSync(join(directory, '.finish-first'), '')
      await until(() => sawJob(first, 'completed'))
      await until(async () => (await messages(runtime.client, sessionId)).some(({ info, parts }) =>
        info.synthetic && parts.some((part) => part.type === 'text' &&
          part.text.includes(`id="${first}"`) && part.text.includes('first finished'))
      ))
      expect(await statuses()).toMatchObject({
        runningJobs: [expect.objectContaining({ id: second, status: 'running' })]
      })
      await until(async () => !(await runtime.client.session.status()).data?.[sessionId])
      const beforeStop = requests.length
      await agentController.abortAgent(agent.id)
      await until(() => sawJob(second, 'cancelled'))
      expect(await statuses()).toMatchObject({ runningJobs: [] })
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(requests).toHaveLength(beforeStop)
      expect((await messages(runtime.client, sessionId)).some(({ info, parts }) =>
        info.synthetic && parts.some((part) => part.type === 'text' && part.text.includes(`id="${second}"`))
      )).toBe(false)
    } finally {
      stream.stop()
      writeFileSync(join(directory, '.finish-first'), '')
      writeFileSync(join(directory, '.finish-second'), '')
    }
  })

  it('limits import history to the selected project or folder', { timeout: 120_000 }, async () => {
    const versions = process.env.OPENCODE_V2_PATH ? [1, 2] as const : [undefined]
    for (const version of versions) {
      const workspace = mkdtempSync(join(root, 'import-'))
      const project = join(workspace, 'project')
      const worktree = join(workspace, 'worktree')
      const folder = join(workspace, 'folder')
      const nestedFolder = join(folder, 'nested')
      mkdirSync(project)
      mkdirSync(nestedFolder, { recursive: true })
      const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' })
      git('init')
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', `Import fixture ${version ?? 'default'}`)
      git('worktree', 'add', '--detach', worktree)

      const { client } = await runtimeManager.ensureRuntime(project, version)
      const create = async (directory: string, title: string) =>
        (await client.session.create({ directory, title }, { throwOnError: true })).data!.id
      const projectSession = await create(project, 'Project history')
      const worktreeSession = await create(worktree, 'Worktree history')
      const folderSession = await create(folder, 'Folder history')
      for (let index = 0; index < 101; index++) {
        await create(nestedFolder, `Nested folder history ${index}`)
      }
      git('worktree', 'remove', worktree)

      const projectHistory = await agentController.listSessionsByProject(project, version)
      expect(new Map(projectHistory.map(({ id, directory }) => [id, directory]))).toEqual(new Map([
        [projectSession, project], [worktreeSession, worktree]
      ]))
      expect(await agentController.listSessionsByProject(folder, version)).toMatchObject([{ id: folderSession, directory: folder }])
    }
  })

  it.skipIf(!process.env.OPENCODE_V2_PATH)('resumes and launches OpenCode 2 sessions at opencode.db while V1 writes separately', { timeout: 120_000 }, async () => {
    const project = mkdtempSync(join(root, 'cutover-project-'))
    const dataHome = join(root, 'cutover-data')
    const data = join(dataHome, 'opencode')
    mkdirSync(data, { recursive: true })
    const previousV1 = join(project, 'opencode.db')
    const splitV2 = join(data, 'opencode-v2.backup.db')
    vi.stubEnv('OPENCODE_DB', previousV1)
    vi.stubEnv('OPENCODE_V2_DB', splitV2)
    const sourceV1 = await runtimeManager.ensureRuntime(project, 1)
    const existing = await agentController.launchAgent({
      directory: project, runtimeMajor: 2, title: 'Existing OpenCode 2 history', model: 'compat/compat', prompt: 'compat-stream'
    })
    const source = runtimeManager.getRuntime(existing.runtimeId)!
    await until(() => hasAnswer(source.client, existing.sessionId, 'STREAM_OK'))
    await until(async () => !(await source.client.session.status()).data?.[existing.sessionId])
    const v1Only = await agentController.launchAgent({ directory: project, runtimeMajor: 1, title: 'OpenCode 1 history after the split' })
    await Promise.all([sourceV1.id, source.id].map((id) => agentController.stopRuntime(id)))

    const canonical = join(data, 'opencode.db')
    const legacy = join(data, 'opencode-v1.db')
    for (const [source, target] of [[splitV2, canonical], [previousV1, legacy]]) {
      const db = new DatabaseSync(source, { readOnly: true })
      try {
        db.prepare('VACUUM INTO ?').run(target)
      } finally {
        db.close()
      }
    }
    vi.stubEnv('XDG_DATA_HOME', dataHome)
    vi.stubEnv('OPENCODE_DB', undefined)
    vi.stubEnv('OPENCODE_V2_DB', undefined)

    const resumed = await agentController.resumeAgent({ directory: project, sessionId: existing.sessionId })
    expect(resumed).toMatchObject({ id: existing.id, runtimeMajor: 2 })
    const v2 = runtimeManager.getRuntime(resumed.runtimeId)!
    expect(await hasAnswer(v2.client, resumed.sessionId, 'STREAM_OK')).toBe(true)
    await agentController.sendMessage(resumed.id, 'compat-resume')
    await until(() => hasAnswer(v2.client, resumed.sessionId, 'RESUME_OK'))
    await until(async () => !(await v2.client.session.status()).data?.[resumed.sessionId])

    const fresh = await agentController.launchAgent({
      directory: project, runtimeMajor: 2, title: 'New OpenCode 2 history', model: 'compat/compat', prompt: 'compat-stream'
    })
    await until(() => hasAnswer(v2.client, fresh.sessionId, 'STREAM_OK'))
    await until(async () => !(await v2.client.session.status()).data?.[fresh.sessionId])

    const v1 = await agentController.launchAgent({ directory: project, runtimeMajor: 1, title: 'New OpenCode 1 history' })
    const read = (path: string, query: string, sessionId: string) => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare(query).get(sessionId)
      } finally {
        db.close()
      }
    }
    const usage = `
      SELECT SUM(json_extract(data, '$.tokens.input')) AS tokens
      FROM session_message WHERE session_id = ? AND type = 'assistant'
    `
    expect(read(canonical, usage, resumed.sessionId)).toEqual({ tokens: 34 })
    expect(read(canonical, usage, fresh.sessionId)).toEqual({ tokens: 17 })
    expect(read(splitV2, usage, resumed.sessionId)).toEqual({ tokens: 17 })
    expect(read(splitV2, usage, fresh.sessionId)).toEqual({ tokens: null })
    const legacySession = 'SELECT id FROM session WHERE id = ?'
    expect(read(legacy, legacySession, v1Only.sessionId)).toEqual({ id: v1Only.sessionId })
    expect(read(canonical, legacySession, v1Only.sessionId)).toBeUndefined()
    expect(read(legacy, legacySession, v1.sessionId)).toEqual({ id: v1.sessionId })
    expect(read(canonical, legacySession, v1.sessionId)).toBeUndefined()
    expect(read(previousV1, legacySession, v1.sessionId)).toBeUndefined()
  })
})
