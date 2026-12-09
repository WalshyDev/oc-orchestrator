import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeClient } from '../main/services/runtime-client'

const mocks = vi.hoisted(() => ({
  sessionCreate: vi.fn(),
  sessionGet: vi.fn(),
  sessionMessages: vi.fn(),
  sessionCommand: vi.fn(),
  sessionPrompt: vi.fn(),
  sessionPromptAsync: vi.fn(),
  sessionStatus: vi.fn(),
  sessionTodo: vi.fn(),
  sessionAbort: vi.fn(),
  sessionSummarize: vi.fn(),
  configUpdate: vi.fn(),
  configProviders: vi.fn(),
  configGet: vi.fn(),
  mcpStatus: vi.fn(),
  touchRuntimeActivity: vi.fn(),
  sendToRenderer: vi.fn(),
  setPreference: vi.fn(),
  bridgeEvent: undefined as ((event: { type: string; properties: unknown }) => void) | undefined,
}))

const persistedAgents = [
  {
    id: 'agent-1',
    sessionId: 'existing-session',
    directory: '/tmp/project',
    prompt: '',
    title: 'Existing session',
    modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    variantOverride: 'high',
  },
  {
    id: 'agent-2',
    sessionId: 'bare-model-session',
    directory: '/tmp/project',
    prompt: '',
    title: 'Bare model session',
    modelOverride: { providerID: '', modelID: 'local-model' },
  },
  {
    id: 'agent-3',
    sessionId: 'default-model-session',
    directory: '/tmp/project',
    prompt: '',
    title: 'Default model session',
  },
  {
    id: 'agent-4',
    sessionId: 'attached-client-session',
    directory: '/tmp/project',
    prompt: '',
    title: 'Attached client session',
    modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-terra' },
    variantOverride: 'high',
  },
  {
    id: 'agent-5',
    sessionId: 'max-effort-session',
    directory: '/tmp/project',
    prompt: '',
    title: 'Max effort session',
    modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    variantOverride: 'max',
  },
  {
    id: 'agent-6',
    sessionId: 'command-model-session',
    directory: '/tmp/project',
    prompt: '',
    title: 'Command model session',
    modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    variantOverride: 'max',
  },
  {
    id: 'agent-7',
    sessionId: 'long-command-session',
    directory: '/tmp/project',
    prompt: '',
    title: 'Long command session',
    modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
  },
  {
    id: 'agent-8',
    sessionId: 'polled-command-session',
    directory: '/tmp/project',
    prompt: '',
    title: 'Polled command session',
    modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
  },
  {
    id: 'agent-9',
    sessionId: 'overlapping-command-session',
    directory: '/tmp/project',
    prompt: '',
    title: 'Overlapping command session',
    modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
  },
]

const runtime = {
  id: 'runtime-1',
  directory: '/tmp/project',
  lastActivityAt: 0,
  client: {
    session: {
      create: mocks.sessionCreate,
      get: mocks.sessionGet,
      messages: mocks.sessionMessages,
      command: mocks.sessionCommand,
      prompt: mocks.sessionPrompt,
      promptAsync: mocks.sessionPromptAsync,
      status: mocks.sessionStatus,
      todo: mocks.sessionTodo,
      abort: mocks.sessionAbort,
      summarize: mocks.sessionSummarize,
    },
    config: {
      update: mocks.configUpdate,
      providers: mocks.configProviders,
      get: mocks.configGet,
    },
    mcp: { status: mocks.mcpStatus },
  },
}

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: mocks.sendToRenderer },
    }],
  },
}))

vi.mock('../main/services/runtime-manager', () => ({
  runtimeManager: {
    ensureRuntime: vi.fn().mockResolvedValue(runtime),
    getRuntime: vi.fn().mockReturnValue(runtime),
    getAllRuntimes: () => [runtime],
    touchRuntimeActivity: mocks.touchRuntimeActivity,
  },
}))

vi.mock('../main/services/event-bridge', () => ({
  EventBridge: class {
    constructor(
      _runtimeId: string,
      _directory: string,
      _client: unknown,
      onEvent?: (event: { type: string; properties: unknown }) => void
    ) {
      mocks.bridgeEvent = onEvent
    }
    async start(): Promise<void> {}
    async ensureStreaming(): Promise<void> {}
  },
}))

vi.mock('../main/services/notification-service', () => ({
  notificationService: {},
}))

vi.mock('../main/services/database', () => ({
  database: {
    getPreference: () => JSON.stringify(persistedAgents),
    setPreference: mocks.setPreference,
  },
}))

vi.mock('../main/services/workspace-manager', () => ({
  workspaceManager: {
    getDirectoryContext: () => ({
      repoName: 'project',
      branchName: 'main',
      isWorktree: false,
      workspaceName: 'project',
    }),
  },
}))

vi.mock('../main/services/lease-registry', () => ({
  leaseRegistry: { hasActiveLeaseForDirectory: () => false },
}))

const { agentController } = await import('../main/services/agent-controller')
const { runtimeManager } = await import('../main/services/runtime-manager')

describe('AgentController.executeCommand', () => {
  beforeAll(async () => {
    await agentController.restorePersistedAgents()
  })

  beforeEach(() => {
    mocks.sessionCommand.mockReset()
    mocks.sessionCommand.mockResolvedValue({ data: undefined })
    mocks.sessionGet.mockReset()
    mocks.sessionGet.mockResolvedValue({ data: { title: 'Source session' } })
    mocks.sessionMessages.mockReset()
    mocks.sessionMessages.mockResolvedValue({ data: [] })
    mocks.sessionPrompt.mockReset()
    mocks.sessionPrompt.mockResolvedValue({ data: undefined })
    mocks.sessionPromptAsync.mockReset()
    mocks.sessionPromptAsync.mockResolvedValue({ data: undefined })
    mocks.sessionCreate.mockReset()
    mocks.sessionCreate.mockResolvedValue({ data: { id: 'new-session' } })
    mocks.sessionGet.mockReset()
    mocks.sessionGet.mockResolvedValue({ data: { title: 'Source session' } })
    mocks.sessionMessages.mockReset()
    mocks.sessionMessages.mockResolvedValue({ data: [] })
    mocks.sessionPrompt.mockReset()
    mocks.sessionPrompt.mockResolvedValue({ data: undefined })
    mocks.sessionStatus.mockReset()
    mocks.sessionStatus.mockResolvedValue({ data: {} })
    mocks.sessionTodo.mockReset()
    mocks.sessionTodo.mockResolvedValue({ data: [] })
    mocks.sessionAbort.mockReset()
    mocks.sessionAbort.mockResolvedValue({ data: undefined })
    mocks.sessionSummarize.mockReset()
    mocks.sessionSummarize.mockResolvedValue({ data: true })
    mocks.configUpdate.mockReset()
    mocks.configUpdate.mockResolvedValue({ data: undefined })
    mocks.configGet.mockReset()
    mocks.configGet.mockResolvedValue({ data: {} })
    mocks.sendToRenderer.mockReset()
    mocks.setPreference.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps idle runtimes alive while jobs run or their status cannot be checked', async () => {
    const client = runtime.client as unknown as RuntimeClient
    const listRunningJobs = vi.fn<NonNullable<RuntimeClient['listRunningJobs']>>()
    const stopRuntime = vi.spyOn(agentController, 'stopRuntime').mockResolvedValue()
    client.listRunningJobs = listRunningJobs
    const directory = runtime.directory
    runtime.directory = process.cwd()
    mocks.sessionGet.mockResolvedValue({ data: { directory: runtime.directory } })
    vi.stubEnv('OC_ORCHESTRATOR_RUNTIME_IDLE_TIMEOUT_MS', '1')
    try {
      listRunningJobs.mockResolvedValue([{
        id: 'script', kind: 'codemode', sessionID: 'existing-session', status: 'running', time: { started: 1 }
      }])
      await agentController['stopIdleRuntimes']()
      expect(stopRuntime).not.toHaveBeenCalled()

      listRunningJobs.mockRejectedValue(new Error('Job status unavailable'))
      await agentController['stopIdleRuntimes']()
      expect(stopRuntime).not.toHaveBeenCalled()

      listRunningJobs.mockImplementationOnce(async () => {
        runtime.lastActivityAt = Date.now()
        return []
      })
      await agentController['stopIdleRuntimes']()
      expect(stopRuntime).not.toHaveBeenCalled()
      runtime.lastActivityAt = 0

      listRunningJobs.mockResolvedValue([])
      await agentController['stopIdleRuntimes']()
      expect(stopRuntime).toHaveBeenCalledExactlyOnceWith(runtime.id)

      stopRuntime.mockClear()
      listRunningJobs.mockResolvedValue([{
        id: 'other', kind: 'codemode', sessionID: 'other-session', status: 'running', time: { started: 1 }
      }])
      mocks.sessionGet.mockResolvedValue({ data: { directory: '/other-project' } })
      await agentController['stopIdleRuntimes']()
      expect(stopRuntime).toHaveBeenCalledExactlyOnceWith(runtime.id)

      stopRuntime.mockClear()
      mocks.sessionGet.mockRejectedValue(new Error('Session unavailable'))
      await agentController['stopIdleRuntimes']()
      expect(stopRuntime).not.toHaveBeenCalled()
    } finally {
      runtime.directory = directory
      delete client.listRunningJobs
      stopRuntime.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('uses the selected model for an existing session with an unavailable previous model', async () => {
    const unavailablePreviousModel = 'anthropic/claude-opus-5'
    mocks.sessionCommand.mockImplementation(async (request: { model?: string }) => {
      if ((request.model ?? unavailablePreviousModel) === unavailablePreviousModel) {
        throw new Error(`Model not found: ${unavailablePreviousModel}`)
      }
      return { data: undefined }
    })

    await agentController.executeCommand('agent-1', 'pull-request', '')

    expect(mocks.sessionCommand).toHaveBeenCalledWith({
      sessionID: 'existing-session',
      directory: '/tmp/project',
      command: 'pull-request',
      arguments: '',
      model: 'openai/gpt-5.6-sol',
      variant: 'high',
    })
  })

  it('loads providers and defaults from the selected launch project, including custom speed variants', async () => {
    const directory = '/tmp/selected-project'
    const providers = {
      providers: [{
        id: 'custom',
        name: 'Custom',
        models: { model: { id: 'model', name: 'Model', variants: { fast: {}, turbo: {} } } },
      }],
    }
    const config = { model: 'custom/model' }
    mocks.configProviders.mockResolvedValue({ data: providers })
    mocks.configGet.mockResolvedValue({ data: config })

    expect(await agentController.getProvidersFromAnyRuntime(directory)).toBe(providers)
    expect(await agentController.getConfigFromAnyRuntime(directory)).toBe(config)
    expect(mocks.configProviders).toHaveBeenLastCalledWith({ directory })
    expect(mocks.configGet).toHaveBeenLastCalledWith({ directory })
  })

  it('preserves a bare selected model ID', async () => {
    await agentController.executeCommand('agent-2', 'review', 'src/main.ts')

    expect(mocks.sessionCommand).toHaveBeenCalledWith(expect.objectContaining({
      model: 'local-model',
    }))
  })

  it.each([
    ['model defaults', { model: 'anthropic/claude-sonnet-5-5' }, undefined],
    ['an agent default', { agent: 'reviewer' }, undefined],
    ['explicit effort', { variant: 'medium' }, 'medium'],
    ['model defaults with invalid effort', { model: 'anthropic/claude-sonnet-5-5', variant: 42 }, undefined],
  ])('uses %s from the command instead of the pinned effort', async (_name, config, variant) => {
    mocks.configGet.mockResolvedValueOnce({ data: { command: { review: { template: 'Review', ...config } } } })

    await agentController.executeCommand('agent-6', 'review', '')

    expect(mocks.sessionCommand).toHaveBeenCalledWith({
      sessionID: 'command-model-session',
      directory: '/tmp/project',
      command: 'review',
      arguments: '',
      model: 'openai/gpt-5.6-sol',
      ...(variant && { variant }),
    })
  })

  it('does not execute a command when its config cannot be read', async () => {
    mocks.configGet.mockRejectedValueOnce(new Error('Config unavailable'))

    await expect(agentController.executeCommand('agent-6', 'review', '')).rejects.toThrow('Config unavailable')

    expect(mocks.sessionCommand).not.toHaveBeenCalled()
  })

  it('broadcasts external PR-link updates to the renderer', () => {
    agentController.setAgentPrUrl('agent-1', 'https://github.com/example/repo/pull/1')

    expect(mocks.sendToRenderer).toHaveBeenCalledWith('agent:pr-url-updated', {
      id: 'agent-1',
      prUrl: 'https://github.com/example/repo/pull/1',
    })
    const persisted = JSON.parse(mocks.setPreference.mock.lastCall?.[1] as string) as Array<{ id: string; prUrl?: string }>
    expect(persisted.find((agent) => agent.id === 'agent-1')?.prUrl)
      .toBe('https://github.com/example/repo/pull/1')
  })

  it('changes one agent model without updating the shared directory config', async () => {
    await agentController.updateConfig('agent-3', {
      model: 'anthropic/claude-sonnet-4-6',
      variant: 'high',
    })
    await agentController.executeCommand('agent-3', 'review', '')
    await agentController.executeCommand('agent-2', 'review', '')

    expect(mocks.configUpdate).not.toHaveBeenCalled()
    expect(mocks.sessionCommand).toHaveBeenNthCalledWith(1, expect.objectContaining({
      model: 'anthropic/claude-sonnet-4-6',
      variant: 'high',
    }))
    expect(mocks.sessionCommand).toHaveBeenNthCalledWith(2, expect.objectContaining({
      model: 'local-model',
    }))
  })

  it('sends the selected effort on the next prompt', async () => {
    await agentController.updateConfig('agent-3', {
      model: 'opencode/luna',
      variant: 'max',
    })

    await agentController.sendMessage('agent-3', 'Use maximum effort')

    expect(mocks.sessionPromptAsync).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'default-model-session',
      model: { providerID: 'opencode', modelID: 'luna' },
      variant: 'max',
    }), expect.objectContaining({ signal: expect.any(AbortSignal), throwOnError: true }))
  })

  it('launches a selected model without updating the shared directory config', async () => {
    const handle = await agentController.launchAgent({
      directory: '/tmp/project',
      model: 'openai/gpt-5.6-sol',
      modelVariant: 'high',
    })

    expect(handle.modelOverride).toEqual({ providerID: 'openai', modelID: 'gpt-5.6-sol' })
    expect(handle.variantOverride).toBe('high')
    expect(mocks.sendToRenderer).toHaveBeenCalledWith('agent:launched', expect.objectContaining({
      modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variantOverride: 'high',
    }))
    expect(mocks.configUpdate).not.toHaveBeenCalled()
  })

  it('returns the created session when initial prompt delivery cannot be confirmed', async () => {
    mocks.sessionPromptAsync.mockRejectedValueOnce(new Error('Connection closed'))
    const handle = await agentController.launchAgent({ directory: '/tmp/project', prompt: 'Keep this draft' })

    expect(mocks.sessionCreate).toHaveBeenCalledTimes(1)
    expect(mocks.sessionPromptAsync).toHaveBeenCalledTimes(1)
    expect(handle.initialPromptError).toContain('Connection closed')
    expect(agentController.getAgent(handle.id)?.sessionId).toBe(handle.sessionId)
    expect(mocks.sendToRenderer).toHaveBeenCalledWith('agent:launched', expect.objectContaining({
      id: handle.id, sessionId: handle.sessionId, prompt: 'Keep this draft'
    }))
  })

  it('bounds prompt submission without resending after the deadline', async () => {
    vi.useFakeTimers()
    mocks.sessionPromptAsync.mockImplementationOnce((_params, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason))
    }))
    const send = agentController.sendMessage('agent-1', 'Keep this draft').catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await send).toMatchObject({ message: 'OpenCode prompt submission timed out after 30s' })
    expect(mocks.sessionPromptAsync).toHaveBeenCalledTimes(1)
  })

  it('does not submit a prompt when session creation cannot be confirmed', async () => {
    mocks.sessionCreate.mockRejectedValueOnce(new Error('Connection closed'))
    await expect(agentController.launchAgent({ directory: '/tmp/project', prompt: 'Keep this draft' }))
      .rejects.toThrow('OpenCode may have created the session')
    expect(mocks.sessionCreate).toHaveBeenCalledTimes(1)
    expect(mocks.sessionPromptAsync).not.toHaveBeenCalled()
  })

  it('includes selected model and effort in an imported session launch event', async () => {
    await agentController.importSession({
      sourceSessionId: 'source-session',
      sourceDirectory: '/tmp/project',
      targetDirectory: '/tmp/project',
      model: 'opencode/luna',
      modelVariant: 'max',
    })

    expect(mocks.sendToRenderer).toHaveBeenCalledWith('agent:launched', expect.objectContaining({
      modelOverride: { providerID: 'opencode', modelID: 'luna' },
      variantOverride: 'max',
    }))
  })

  it('keeps the previous override when another config update fails', async () => {
    mocks.configUpdate.mockRejectedValueOnce(new Error('config write failed'))

    await expect(agentController.updateConfig('agent-1', {
      model: 'anthropic/claude-opus-5',
      theme: 'dark',
    })).rejects.toThrow('config write failed')
    await agentController.executeCommand('agent-1', 'review', '')

    expect(mocks.sessionCommand).toHaveBeenCalledWith(expect.objectContaining({
      model: 'openai/gpt-5.6-sol',
      variant: 'high',
    }))
  })

  it('reports sessions omitted from a successful status snapshot as idle', async () => {
    mocks.sessionStatus.mockResolvedValue({
      data: {
        'existing-session': { type: 'busy' },
      },
    })

    const statuses = await agentController.getSessionStatuses()

    expect(statuses).toMatchObject({
      'existing-session': { agentId: 'agent-1', status: { type: 'busy' } },
      'bare-model-session': { agentId: 'agent-2', status: { type: 'idle' } },
      'default-model-session': { agentId: 'agent-3', status: { type: 'idle' } },
    })
  })

  it('notifies the renderer when a direct prompt changes the model override', async () => {
    await agentController.sendMessageWithModel(
      'agent-1',
      'Use the new model',
      'anthropic',
      'claude-opus-5'
    )

    expect(mocks.sendToRenderer).toHaveBeenCalledWith('agent:model-changed', {
      id: 'agent-1',
      modelOverride: { providerID: 'anthropic', modelID: 'claude-opus-5' },
      variantOverride: 'high',
    })
  })

  it('uses a model selected by an attached client without clearing pinned effort', async () => {
    mocks.bridgeEvent?.({
      type: 'message.updated',
      properties: {
        info: {
          id: 'selected-model-message',
          sessionID: 'attached-client-session',
          role: 'user',
          model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
          time: { created: 200 },
        },
      },
    })
    mocks.bridgeEvent?.({
      type: 'message.updated',
      properties: {
        info: {
          id: 'delayed-terra-message',
          sessionID: 'attached-client-session',
          role: 'user',
          model: { providerID: 'openai', modelID: 'gpt-5.6-terra' },
          variant: 'high',
          time: { created: 100 },
        },
      },
    })

    await agentController.sendMessage('agent-4', 'Continue from OCO')

    expect(mocks.sessionPromptAsync).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'attached-client-session',
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variant: 'high',
    }), expect.anything())
    expect(agentController.getAgent('agent-4')).toMatchObject({
      modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variantOverride: 'high',
    })
    const persisted = JSON.parse(mocks.setPreference.mock.lastCall?.[1] as string)
    const persistedAgent = persisted.find((agent: { id: string }) => agent.id === 'agent-4')
    expect(persistedAgent).toMatchObject({
      modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variantOverride: 'high',
    })
    expect(mocks.sendToRenderer).toHaveBeenCalledWith('agent:model-changed', {
      id: 'agent-4',
      modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variantOverride: 'high',
    })
  })

  it('preserves the selected effort when a same-model user message omits the variant', async () => {
    mocks.bridgeEvent?.({
      type: 'message.updated',
      properties: {
        info: {
          id: 'max-effort-message',
          sessionID: 'max-effort-session',
          role: 'user',
          model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
          time: { created: 200 },
        },
      },
    })

    await agentController.sendMessage('agent-5', 'Continue with max effort')

    expect(mocks.sessionPromptAsync).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'max-effort-session',
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variant: 'max',
    }), expect.anything())
    expect(agentController.getAgent('agent-5')).toMatchObject({
      modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variantOverride: 'max',
    })
  })

  it('keeps the pinned model and effort after a command or compaction uses another model', async () => {
    mocks.configGet.mockResolvedValueOnce({ data: { command: { review: {
      template: 'Review',
      model: 'opencode/luna',
      variant: 'medium',
    } } } })
    const commandMessage = {
      id: 'command-model-message',
      sessionID: 'command-model-session',
      role: 'user',
      model: { providerID: 'opencode', modelID: 'luna' },
      variant: 'medium',
      time: { created: 200 },
    }
    mocks.sessionCommand.mockImplementationOnce(async () => {
      mocks.bridgeEvent?.({ type: 'message.updated', properties: { info: commandMessage } })
      return { data: undefined }
    })
    mocks.sessionSummarize.mockImplementationOnce(async () => {
      mocks.bridgeEvent?.({
        type: 'message.updated',
        properties: {
          info: {
            id: 'compaction-message',
            sessionID: 'command-model-session',
            role: 'user',
            model: { providerID: 'anthropic', modelID: 'claude-opus-5' },
            time: { created: 300 },
          },
        },
      })
      return { data: true }
    })

    await agentController.executeCommand('agent-6', 'review', '')
    expect(mocks.configGet).toHaveBeenCalledWith({ directory: '/tmp/project' }, {
      throwOnError: true,
      signal: expect.any(AbortSignal),
    })
    expect(mocks.sessionCommand).toHaveBeenCalledWith(expect.objectContaining({ variant: 'medium' }))
    // OpenCode emits message.updated again when it adds the turn summary.
    mocks.bridgeEvent?.({ type: 'message.updated', properties: { info: commandMessage } })
    await agentController.compactSession('agent-6')
    await agentController.sendMessage('agent-6', 'Back to the pinned model')

    expect(mocks.sessionPromptAsync).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'command-model-session',
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variant: 'max',
    }), expect.anything())
    expect(agentController.getAgent('agent-6')).toMatchObject({
      modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variantOverride: 'max',
    })
    expect(mocks.sendToRenderer).not.toHaveBeenCalledWith('agent:model-changed', expect.anything())
  })

  it.each([
    ['an idle event', 'agent-7', 'long-command-session', async (sessionId: string) => {
      mocks.bridgeEvent?.({
        type: 'session.status',
        properties: { sessionID: sessionId, status: { type: 'idle' } },
      })
    }],
    ['status polling', 'agent-8', 'polled-command-session', async () => {
      await agentController.getSessionStatuses()
    }],
  ])('keeps the pinned model after a failed command request until %s', async (_name, agentId, sessionId, release) => {
    const lunaMessage = (id: string, created: number) => ({
      type: 'message.updated',
      properties: {
        info: {
          id,
          sessionID: sessionId,
          role: 'user',
          model: { providerID: 'openai', modelID: 'gpt-6-luna' },
          time: { created },
        },
      },
    })
    mocks.sessionCommand.mockResolvedValueOnce({ error: { name: 'HeadersTimeoutError' } })
    mocks.sessionStatus.mockResolvedValueOnce({ error: { name: 'TypeError' } })

    await agentController.executeCommand(agentId, 'pull-request', '')
    await vi.waitFor(() => expect(mocks.sessionStatus).toHaveBeenCalledOnce())
    // OpenCode auto compaction adds a user message with the command model.
    mocks.bridgeEvent?.(lunaMessage('auto-compaction-message', 200))
    await agentController.sendMessage(agentId, 'Back to the pinned model')

    expect(mocks.sessionPromptAsync).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: sessionId,
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    }), expect.anything())
    expect(mocks.sendToRenderer).not.toHaveBeenCalledWith('agent:model-changed', expect.anything())

    mocks.sessionStatus.mockResolvedValueOnce({ data: { [sessionId]: { type: 'busy' } } })
    await agentController.getSessionStatuses()
    mocks.bridgeEvent?.(lunaMessage('mid-turn-message', 300))
    expect(agentController.getAgent(agentId)?.modelOverride)
      .toEqual({ providerID: 'openai', modelID: 'gpt-5.6-sol' })

    await release(sessionId)
    mocks.bridgeEvent?.(lunaMessage('attached-client-message', 400))

    expect(agentController.getAgent(agentId)?.modelOverride)
      .toEqual({ providerID: 'openai', modelID: 'gpt-6-luna' })
  })

  it('ignores an idle snapshot from before a newer command request failed', async () => {
    let resolveStaleStatus: ((value: unknown) => void) | undefined
    mocks.sessionCommand.mockResolvedValue({ error: { name: 'HeadersTimeoutError' } })
    mocks.sessionStatus
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleStatus = resolve }))
      .mockResolvedValueOnce({ data: { 'overlapping-command-session': { type: 'busy' } } })

    await agentController.executeCommand('agent-9', 'review', '')
    await agentController.executeCommand('agent-9', 'pull-request', '')
    expect(mocks.sessionStatus).toHaveBeenCalledTimes(2)
    resolveStaleStatus?.({ data: {} })
    await new Promise((resolve) => setTimeout(resolve, 0))
    mocks.bridgeEvent?.({
      type: 'message.updated',
      properties: {
        info: {
          id: 'overlapping-compaction-message',
          sessionID: 'overlapping-command-session',
          role: 'user',
          model: { providerID: 'openai', modelID: 'gpt-6-luna' },
          time: { created: 200 },
        },
      },
    })

    expect(agentController.getAgent('agent-9')?.modelOverride)
      .toEqual({ providerID: 'openai', modelID: 'gpt-5.6-sol' })
  })

  it('adopts the effort an attached client stores on the message model', async () => {
    mocks.bridgeEvent?.({
      type: 'message.updated',
      properties: {
        info: {
          id: 'attached-luna-max-message',
          sessionID: 'bare-model-session',
          role: 'user',
          model: { providerID: 'opencode', modelID: 'luna', variant: 'max' },
          time: { created: 200 },
        },
      },
    })

    expect(agentController.getAgent('agent-2')).toMatchObject({
      modelOverride: { providerID: 'opencode', modelID: 'luna' },
      variantOverride: 'max',
    })
  })

  it('keeps the selected model while seeding an imported session', async () => {
    mocks.sessionCreate.mockResolvedValueOnce({ data: { id: 'imported-session' } })

    await agentController.importSession({
      sourceSessionId: 'source-session',
      sourceDirectory: '/tmp/project',
      targetDirectory: '/tmp/project',
      model: 'openai/gpt-5.6-sol',
      modelVariant: 'high',
    })

    expect(mocks.sessionPrompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'imported-session',
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variant: 'high',
      noReply: true,
    }))
    expect(mocks.sendToRenderer).toHaveBeenCalledWith('agent:launched', expect.objectContaining({
      sessionId: 'imported-session',
      modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
      variantOverride: 'high',
    }))
  })

  it('restores the latest model used while OCO was stopped', async () => {
    mocks.sessionMessages.mockResolvedValueOnce({
      data: [
        { info: {
          id: 'historical-terra-message',
          sessionID: 'historical-session',
          role: 'user',
          model: { providerID: 'openai', modelID: 'gpt-5.6-terra' },
          time: { created: 100 },
        } },
        { info: {
          id: 'historical-sol-message',
          sessionID: 'historical-session',
          role: 'user',
          model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
          time: { created: 200 },
        } },
      ],
    })

    const handle = await agentController.resumeAgent({
      directory: '/tmp/project',
      sessionId: 'historical-session',
    })
    await agentController.sendMessage(handle.id, 'Continue after restart')

    expect(mocks.sessionPromptAsync).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'historical-session',
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    }), expect.anything())
    expect(mocks.sendToRenderer).toHaveBeenCalledWith('agent:launched', expect.objectContaining({
      sessionId: 'historical-session',
      modelOverride: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    }))
  })

  it('fetches the persisted Todo list for an agent session', async () => {
    const todos = [{ content: 'Run checks', status: 'in_progress', priority: 'high' }]
    mocks.sessionTodo.mockResolvedValue({ data: todos })

    await expect(agentController.getTodos('agent-1')).resolves.toEqual(todos)
    expect(mocks.sessionTodo).toHaveBeenCalledWith({
      sessionID: 'existing-session',
      directory: '/tmp/project',
    })
  })

  it('aborts a running stalled request before sending the recovery prompt', async () => {
    mocks.sessionStatus
      .mockResolvedValueOnce({ data: { 'existing-session': { type: 'busy' } } })
      .mockResolvedValueOnce({ data: {} })

    const result = await agentController.recoverStalledAgent(
      'agent-1',
      'Continue from the stalled request.',
      Date.now()
    )

    expect(result).toBe('recovered')
    expect(mocks.sessionAbort).toHaveBeenCalledWith({
      sessionID: 'existing-session',
      directory: '/tmp/project',
    })
    expect(mocks.sessionPromptAsync).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'existing-session',
      parts: [{ type: 'text', text: 'Continue from the stalled request.' }],
    }))
    expect(mocks.sessionAbort.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.sessionPromptAsync.mock.invocationCallOrder[0]
    )
  })

  it('resumes a retryable failed session after it has settled to idle', async () => {
    mocks.sessionStatus.mockResolvedValueOnce({ data: {} })

    const result = await agentController.recoverStalledAgent(
      'agent-1',
      'Continue after the retryable API error.',
      Date.now(),
      true
    )

    expect(result).toBe('recovered')
    expect(mocks.sessionAbort).not.toHaveBeenCalled()
    expect(mocks.sessionPromptAsync).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'existing-session',
      parts: [{ type: 'text', text: 'Continue after the retryable API error.' }],
    }))
  })

  it('lets activity during stream reconnection supersede idle recovery', async () => {
    mocks.sessionStatus.mockResolvedValueOnce({ data: {} })
    const handle = agentController.getAgent('agent-1')!
    vi.spyOn(handle.bridge!, 'ensureStreaming').mockImplementationOnce(async () => {
      mocks.bridgeEvent?.({
        type: 'message.part.delta',
        properties: { part: { sessionID: 'existing-session' } }
      })
    })

    const result = await agentController.recoverStalledAgent(
      'agent-1',
      'Do not send stale recovery.',
      Date.now(),
      true
    )

    expect(result).toBe('superseded')
    expect(mocks.sessionAbort).not.toHaveBeenCalled()
    expect(mocks.sessionPromptAsync).not.toHaveBeenCalled()
  })

  it('lets a user action within one second supersede recovery', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    await agentController.sendMessage('agent-1', 'New user prompt')
    mocks.sessionPromptAsync.mockClear()

    const result = await agentController.recoverStalledAgent(
      'agent-1',
      'Do not send stale recovery.',
      9_500,
      true
    )

    expect(result).toBe('superseded')
    expect(mocks.sessionStatus).not.toHaveBeenCalled()
    expect(mocks.sessionPromptAsync).not.toHaveBeenCalled()
  })

  it('lets provider activity within one second supersede recovery', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    mocks.sessionCreate.mockResolvedValueOnce({ data: { id: 'activity-session' } })
    const agent = await agentController.launchAgent({ directory: '/tmp/project' })
    mocks.bridgeEvent?.({
      type: 'message.part.delta',
      properties: { part: { sessionID: 'activity-session' } }
    })

    const result = await agentController.recoverStalledAgent(
      agent.id,
      'Do not send stale recovery.',
      9_500,
      true
    )

    expect(result).toBe('superseded')
    expect(mocks.sessionStatus).not.toHaveBeenCalled()
    expect(mocks.sessionPromptAsync).not.toHaveBeenCalled()
  })

  it('lets a real prompt supersede recovery without aborting that prompt', async () => {
    let releaseAbort: (() => void) | undefined
    mocks.sessionAbort.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseAbort = resolve
    }))

    mocks.sessionStatus.mockResolvedValueOnce({
      data: { 'existing-session': { type: 'busy' } }
    })
    const recovery = agentController.recoverStalledAgent(
      'agent-1',
      'Synthetic recovery prompt',
      Date.now()
    )
    await vi.waitFor(() => expect(mocks.sessionAbort).toHaveBeenCalledOnce())

    const realPrompt = agentController.sendMessage('agent-1', 'Real user prompt')
    expect(mocks.sessionPromptAsync).not.toHaveBeenCalled()
    releaseAbort?.()

    await expect(recovery).resolves.toBe('superseded')
    await realPrompt
    expect(mocks.sessionPromptAsync).toHaveBeenCalledOnce()
    expect(mocks.sessionPromptAsync).toHaveBeenCalledWith(expect.objectContaining({
      parts: [{ type: 'text', text: 'Real user prompt' }],
    }), expect.anything())
  })

  it('cancels recovery while checking session status', async () => {
    let releaseStatus: (() => void) | undefined
    mocks.sessionStatus.mockImplementationOnce(() => new Promise((resolve) => {
      releaseStatus = () => resolve({ data: { 'existing-session': { type: 'busy' } } })
    }))

    const recovery = agentController.recoverStalledAgent('agent-1', 'Synthetic recovery prompt', Date.now())
    await vi.waitFor(() => expect(mocks.sessionStatus).toHaveBeenCalledOnce())

    const realPrompt = agentController.sendMessage('agent-1', 'Real user prompt')
    expect(mocks.sessionPromptAsync).not.toHaveBeenCalled()
    releaseStatus?.()

    await expect(recovery).resolves.toBe('superseded')
    await realPrompt
    expect(mocks.sessionAbort).not.toHaveBeenCalled()
    expect(mocks.sessionPromptAsync).toHaveBeenCalledOnce()
  })

  it('does not abort when provider activity arrives during the recovery check', async () => {
    let releaseStatus: (() => void) | undefined
    mocks.sessionStatus.mockImplementationOnce(() => new Promise((resolve) => {
      releaseStatus = () => resolve({ data: { 'existing-session': { type: 'busy' } } })
    }))

    const recovery = agentController.recoverStalledAgent('agent-1', 'Synthetic recovery prompt', Date.now())
    await vi.waitFor(() => expect(mocks.sessionStatus).toHaveBeenCalledOnce())
    mocks.bridgeEvent?.({
      type: 'message.part.delta',
      properties: { part: { sessionID: 'existing-session' } }
    })
    releaseStatus?.()

    await expect(recovery).resolves.toBe('superseded')
    expect(mocks.sessionAbort).not.toHaveBeenCalled()
    expect(mocks.sessionPromptAsync).not.toHaveBeenCalled()
  })

  it('does not abort when a Task child resumes during the recovery check', async () => {
    mocks.bridgeEvent?.({
      type: 'session.created',
      properties: { info: { id: 'child-session', parentID: 'existing-session' } }
    })
    let releaseStatus: (() => void) | undefined
    mocks.sessionStatus.mockImplementationOnce(() => new Promise((resolve) => {
      releaseStatus = () => resolve({ data: { 'existing-session': { type: 'busy' } } })
    }))

    const recovery = agentController.recoverStalledAgent('agent-1', 'Synthetic recovery prompt', Date.now())
    await vi.waitFor(() => expect(mocks.sessionStatus).toHaveBeenCalledOnce())
    mocks.bridgeEvent?.({
      type: 'message.part.delta',
      properties: { part: { sessionID: 'child-session' } }
    })
    releaseStatus?.()

    await expect(recovery).resolves.toBe('superseded')
    expect(mocks.sessionAbort).not.toHaveBeenCalled()
  })

  it('bounds recovery when the abort request never resolves', async () => {
    vi.useFakeTimers()
    mocks.sessionStatus.mockResolvedValueOnce({ data: {
      'existing-session': { type: 'busy' }
    } })
    let releaseAbort: (() => void) | undefined
    mocks.sessionAbort.mockReturnValueOnce(new Promise<void>((resolve) => {
      releaseAbort = resolve
    }))

    const recovery = agentController.recoverStalledAgent('agent-1', 'Synthetic recovery prompt', Date.now())
    await vi.advanceTimersByTimeAsync(12_001)

    await expect(recovery).resolves.toBe('timeout')
    await expect(agentController.sendMessage('agent-1', 'Real user prompt')).rejects.toThrow(
      'Stall recovery is still stopping the previous request'
    )
    expect(mocks.sessionPromptAsync).not.toHaveBeenCalled()

    releaseAbort?.()
    await vi.advanceTimersByTimeAsync(0)
    await agentController.sendMessage('agent-1', 'Real user prompt')
    expect(mocks.sessionPromptAsync).toHaveBeenCalledOnce()
  })

  it('times out an unresponsive MCP status request and can load status on retry', async () => {
    vi.useFakeTimers()
    const statuses = { 'google-workspace': { status: 'connected' } }
    mocks.mcpStatus.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce({ data: statuses })

    const onError = vi.fn()
    const pending = agentController.getMcpStatus('agent-1').catch(onError)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onError).toHaveBeenCalledWith(new Error('OpenCode timed out while waiting for an MCP response.'))
    expect(mocks.mcpStatus).toHaveBeenNthCalledWith(1, { directory: '/tmp/project' }, {
      signal: expect.objectContaining({ aborted: true }),
      throwOnError: true
    })
    await pending

    await expect(agentController.getMcpStatus('agent-1')).resolves.toEqual(statuses)
  })

  it.each([
    ['idle', 'idle'],
    ['waiting', 'blocked'],
    ['completed', 'completed']
  ])('does not abort or resume a %s session', async (sessionStatus, expectedResult) => {
    mocks.sessionStatus.mockResolvedValueOnce({ data: {
      'existing-session': { type: sessionStatus }
    } })
    const result = await agentController.recoverStalledAgent(
      'agent-1',
      'Do not send this',
      Date.now() + 60_000
    )

    expect(result).toBe(expectedResult)
    expect(mocks.sessionAbort).not.toHaveBeenCalled()
    expect(mocks.sessionPromptAsync).not.toHaveBeenCalled()
  })

  it('reconnects a resumed session without replacing its fleet row', async () => {
    const existing = agentController.getAgent('agent-1')!
    const count = agentController.getAllAgents().length
    vi.mocked(runtimeManager.ensureRuntime).mockResolvedValueOnce({ ...runtime, id: 'restarted-runtime' } as never)
    const resumed = await agentController.resumeAgent({ directory: existing.directory, sessionId: existing.sessionId })
    expect(resumed).toBe(existing)
    expect(resumed.runtimeId).toBe('restarted-runtime')
    expect(agentController.getAllAgents()).toHaveLength(count)
    expect(mocks.setPreference).toHaveBeenCalledWith('active_agents', expect.stringContaining('agent-1'))
  })
})
