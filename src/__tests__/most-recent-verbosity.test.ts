// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DetailDrawer, ToolGroupBubble } from '../renderer/src/components/DetailDrawer'
import { CollapsibleSubagentProgress, ToolsUsage, type ToolCall } from '../renderer/src/components/ToolsUsage'
import { EventLog, type EventEntry } from '../renderer/src/components/EventLog'
import { saveAgentOutputVerbosity } from '../renderer/src/data/agentSettings'
import { createDemoApi } from '../renderer/src/demoApi'
import { mapToolState } from '../renderer/src/lib/subagent-progress'
import type { AgentRuntime, Message } from '../renderer/src/types'

vi.mock('../renderer/src/hooks/useModelOptions', () => ({
  useModelOptions: () => ({ options: [], loading: false, providerData: {} })
}))

const agent: AgentRuntime = {
  id: 'agent', sessionId: 'session', name: 'Agent', projectId: 'project',
  projectName: 'Project', branchName: 'branch', isWorktree: true,
  workspaceName: 'workspace', taskSummary: 'Task', status: 'idle',
  labelIds: [], model: 'model', prUrl: null, lastActivityAt: 'now', lastActivityAtMs: 1
}

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  window.api = createDemoApi()
  localStorage.clear()
  saveAgentOutputVerbosity('session', 'recent')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('Most recent output visibility', () => {
  it('shows the latest message time on a tool group and each tool time when expanded', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(600_000)
    let message: Message = {
      id: 'tools', role: 'tool-group', content: '2 tool calls', timestamp: '1m ago',
      toolCalls: [
        { id: 'read', name: 'read', state: 'running', timestamp: 420_000 },
        { id: 'bash', name: 'bash', state: 'completed', timestamp: 540_000 }
      ]
    }
    const render = async () => act(async () => root.render(createElement(ToolGroupBubble, { message })))
    try {
      await render()
      const groupButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
      expect(groupButton.textContent).toContain('1m ago')
      expect(container.textContent).not.toContain('3m ago')

      message = { ...message, timestamp: '2m ago' }
      vi.mocked(Date.now).mockReturnValue(660_000)
      await render()
      expect(groupButton.textContent).toContain('2m ago')

      await act(async () => groupButton.click())
      expect(container.textContent).toContain('4m ago')
      expect(container.textContent?.match(/2m ago/g)).toHaveLength(2)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('shows only the latest call in a group and lets earlier calls expand', async () => {
    const shell: ToolCall = { id: 'test', name: 'shell', state: mapToolState('shell', 'pending', true), timestamp: 2 }
    let message: Message = {
      id: 'tools', role: 'tool-group', content: '2 tool calls', timestamp: 'now',
      toolCalls: [
        { id: 'lint', name: 'bash', state: 'completed', timestamp: 1, input: '{"command":"npm run lint"}', output: 'Lint passed' },
        shell
      ]
    }
    const render = async (verbosity: 'recent' | 'all' = 'recent') => {
      saveAgentOutputVerbosity('session', verbosity)
      await act(async () => root.render(createElement(DetailDrawer, {
        key: verbosity, agent, messages: [message], onClose: () => {}
      })))
    }
    const outputs = () => [...container.querySelectorAll('pre')].map((element) => element.textContent)
    await render()
    expect(container.textContent).toContain('Preparing')
    expect(outputs()).toEqual([])

    message = { ...message, toolCalls: [message.toolCalls![0], {
      ...shell, state: 'running', input: '{"command":"npm test"}', output: 'Tests running'
    }] }
    await render()
    expect(outputs()).toEqual(['$ npm test', 'Tests running'])
    const olderButton = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')]
      .find((button) => button.textContent?.includes('npm run lint'))!
    expect(olderButton.getAttribute('aria-expanded')).toBe('false')
    await act(async () => olderButton.click())
    expect(outputs()).toEqual(['$ npm run lint', 'Lint passed', '$ npm test', 'Tests running'])
    message = { ...message, toolCalls: message.toolCalls!.map((tool) => tool.id === shell.id
      ? { ...tool, state: 'completed', output: 'Tests passed' }
      : { ...tool, output: `${tool.output} updated` }) }
    await render()
    expect(outputs()).toEqual(['$ npm run lint', 'Lint passed updated', '$ npm test', 'Tests passed'])
    const groupButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    await act(async () => groupButton.click())
    expect(outputs()).toEqual([])
    message = { ...message, toolCalls: [...message.toolCalls!, {
      id: 'build', name: 'bash', state: 'completed', timestamp: 3, input: '{"command":"npm run build"}', output: 'Build passed'
    }] }
    await render()
    expect(groupButton.getAttribute('aria-expanded')).toBe('true')
    expect(outputs()).toEqual(['$ npm run lint', 'Lint passed updated', '$ npm run build', 'Build passed'])
    await render('all')
    expect(outputs()).toHaveLength(6)
  })

  it('shows thinking after a tool completes until the agent settles', async () => {
    let currentAgent = { ...agent, status: 'running' as AgentRuntime['status'] }
    let messages: Message[] = [{
      id: 'tools', role: 'tool-group', content: '1 tool call', timestamp: 'now',
      toolCalls: [{ id: 'test', name: 'bash', state: 'running', timestamp: 1, output: 'Tests running' }]
    }]
    const render = async () => {
      await act(async () => root.render(createElement(DetailDrawer, {
        agent: currentAgent, messages, onClose: () => {}
      })))
    }
    const activity = () => container.querySelector('[data-agent-activity]')
    await render()
    expect(activity()?.textContent).toBe('Agent is working…')
    messages = [{ ...messages[0], toolCalls: [{ ...messages[0].toolCalls![0], state: 'completed', output: 'Tests passed' }] }]
    await render()
    expect(activity()?.textContent).toBe('Agent is thinking…')
    expect(activity()?.classList.contains('text-kumo-subtle')).toBe(true)
    const lastCard = container.querySelector('pre')!
    expect(lastCard.compareDocumentPosition(activity()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    currentAgent = { ...currentAgent, status: 'completed' }
    await render()
    expect(activity()).toBeNull()
    currentAgent = { ...currentAgent, status: 'running' }
    messages = [{ ...messages[0], toolCalls: [{ ...messages[0].toolCalls![0], state: 'running' }] }, {
      id: 'follow-up', role: 'user', content: 'Next task', timestamp: 'now'
    }]
    await render()
    expect(activity()?.textContent).toBe('Agent is thinking…')
  })

  it('keeps a group visible when a tool inside it was manually opened', async () => {
    const messages: Message[] = [{
      id: 'tools', role: 'tool-group', content: 'Earlier tools', timestamp: 'now',
      toolCalls: [
        { id: 'older', name: 'read', state: 'completed', timestamp: 1, output: 'Pinned output' },
        { id: 'newer', name: 'read', state: 'completed', timestamp: 2, output: 'Automatic output' }
      ]
    }]
    const render = async () => act(async () => root.render(createElement(DetailDrawer, {
      agent, messages: [...messages], onClose: () => {}
    })))
    await render()
    const older = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement
    await act(async () => older.click())
    messages.push({ id: 'text', role: 'assistant', content: 'New response', timestamp: 'now' })
    await render()
    expect(container.textContent).toContain('Pinned output')
    messages.push({
      id: 'latest', role: 'tool-group', content: 'Latest tools', timestamp: 'now',
      toolCalls: [{ id: 'latest-tool', name: 'read', state: 'completed', timestamp: 3, output: 'Latest output' }]
    })
    await render()
    expect(container.textContent).toContain('Pinned output')
    expect(container.textContent).toContain('Latest output')
    const group = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')]
      .find((button) => button.textContent?.includes('Earlier tools'))!
    await act(async () => group.click())
    expect(container.textContent).not.toContain('Pinned output')
  })

  it.each(['tools', 'subagent'] as const)('keeps running %s details collapsed at None across state and visibility changes', async (kind) => {
    let tool: ToolCall = {
      id: 'task', name: 'task', state: 'running', timestamp: 1,
      input: 'task input', childTranscript: [{ id: 'child', kind: 'tool', label: 'bash', toolState: 'running', toolOutput: 'live child output' }]
    }
    const render = async (verbosity: 'none' | 'all' = 'none') => {
      await act(async () => root.render(kind === 'tools'
        ? createElement(ToolsUsage, { tools: [tool], verbosity })
        : createElement(CollapsibleSubagentProgress, { tool, verbosity })))
    }
    await render()
    expect(container.querySelector('pre')).toBeNull()
    await render('all')
    expect(container.textContent).toContain('live child output')
    await render()
    expect(container.querySelector('pre')).toBeNull()
    tool = { ...tool, state: 'completed' }
    await render()
    tool = { ...tool, state: 'running' }
    await render()
    expect(container.querySelector('pre')).toBeNull()

    await act(async () => container.querySelector('button[aria-expanded]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    if (kind === 'tools') {
      expect(container.textContent).toContain('task input')
      expect(container.textContent).not.toContain('live child output')
    } else {
      expect(container.textContent).toContain('live child output')
    }
  })

  it('keeps agent messages expanded while following tool output', async () => {
    const messages: Message[] = [
      { id: 'old', role: 'assistant', content: '**Older response**', timestamp: 'now' },
      { id: 'latest', role: 'assistant', content: '**Latest response**', timestamp: 'now' }
    ]
    const render = async () => {
      await act(async () => root.render(createElement(DetailDrawer, { agent, messages: [...messages], onClose: () => {} })))
    }
    const agentMessages = () => [...container.querySelectorAll('.markdown-body')]
      .map((element) => element.textContent)

    await render()
    expect(agentMessages()).toEqual(['Older response', 'Latest response'])
    expect(container.querySelector('button[aria-label$="agent message"]')).toBeNull()
    messages.push({ id: 'user', role: 'user', content: 'Follow up', timestamp: 'now' })
    messages.push({ id: 'compact', role: 'compaction', content: 'Compacted', timestamp: 'now' })
    await render()
    expect(agentMessages()).toEqual(['Older response', 'Latest response'])
    expect(container.textContent).toContain('Follow up')

    messages[1] = { ...messages[1], content: '**Latest response continues streaming**' }
    await render()
    expect(agentMessages()).toEqual(['Older response', 'Latest response continues streaming'])

    messages.push({
      id: 'tools', role: 'tool-group', content: 'Newest tools', timestamp: 'now',
      toolCalls: [{ id: 'read', name: 'read', state: 'running', input: '{"filePath":"new-file"}', timestamp: 1 }]
    })
    await render()
    expect(agentMessages()).toEqual(['Older response', 'Latest response continues streaming'])
    expect(container.textContent).toContain('new-file')

    const toolButton = container.querySelector('button[aria-expanded]') as HTMLButtonElement
    await act(async () => toolButton.click())
    expect(container.querySelector('pre')).toBeNull()
    await act(async () => toolButton.click())
    expect(container.querySelector('pre')?.textContent).toContain('new-file')

    messages.push({ id: 'final', role: 'assistant', content: 'Final response', timestamp: 'now' })
    await render()
    expect(agentMessages()).toEqual(['Older response', 'Latest response continues streaming', 'Final response'])
    expect(container.querySelector('pre')?.textContent).toContain('new-file')
  })

  it.each(['none', 'some', 'recent'] as const)('updates collapsed task activity in place at %s visibility', async (verbosity) => {
    let tool: ToolCall = {
      id: 'task', name: 'task', state: 'running', timestamp: 1,
      input: JSON.stringify({ description: 'Check the build' })
    }
    const render = async () => {
      await act(async () => root.render(createElement(ToolGroupBubble, {
        message: { id: 'tools', role: 'tool-group', content: '1 tool call', timestamp: 'now', toolCalls: [tool] },
        verbosity,
        recentExpanded: false
      })))
    }
    const updateNestedActivity = async (command: string) => {
      tool = { ...tool, childTranscript: [{
        id: 'nested', kind: 'tool', label: 'task', toolState: 'running', toolSummary: 'Run checks',
        childTranscript: [{ id: 'command', kind: 'tool', label: 'bash', toolState: 'running', toolSummary: command }]
      }] }
      await render()
    }

    await render()
    const button = container.querySelector('button')!
    if (verbosity === 'none') await act(async () => button.click())
    if (verbosity !== 'recent') await act(async () => button.click())
    const status = container.querySelector('[role="status"]')!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.contains(status)).toBe(false)
    expect(status.getAttribute('aria-atomic')).toBe('true')
    expect(status.textContent).toContain('Runningtask · Check the build')

    await updateNestedActivity('$ npm run build')
    expect(container.querySelector('[role="status"]')).toBe(status)
    expect(status.textContent).toContain('task · bash · $ npm run build')
    await updateNestedActivity('$ npm run lint')
    expect(status.textContent).toContain('task · bash · $ npm run lint')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('pre')).toBeNull()

    tool = { ...tool, state: 'completed' }
    await render()
    expect(status.textContent).toContain('Completedtask · Check the build')
    expect(status.querySelector('.animate-spin')).toBeNull()
    tool = { ...tool, state: 'running' }
    await render()
    expect(button.getAttribute('aria-expanded')).toBe('false')
    tool = { ...tool, state: 'failed' }
    await render()
    expect(status.textContent).toContain('Failed')
    expect(status.querySelector('.animate-spin')).toBeNull()
  })

  it.each(['tools', 'events'] as const)('opens only the newest %s entry, including after updates and mode changes', async (kind) => {
    const entries = [
      { id: 'newer', timestamp: 2, name: 'read', state: 'running', input: 'newer input', type: 'tool', summary: 'Newer event', data: 'newer data' },
      { id: 'older', timestamp: 1, name: 'read', state: 'running', input: 'older input', type: 'tool', summary: 'Older event', data: 'older data' }
    ]
    const render = async (verbosity: 'recent' | 'all' = 'recent') => {
      await act(async () => root.render(kind === 'tools'
        ? createElement(ToolsUsage, { tools: [...entries] as ToolCall[], verbosity })
        : createElement(EventLog, { events: [...entries] as EventEntry[], verbosity })))
    }
    const details = () => [...container.querySelectorAll('pre')].map((element) =>
      kind === 'events' ? JSON.parse(element.textContent!) : element.textContent
    )
    const suffix = kind === 'tools' ? 'input' : 'data'

    await render()
    expect(details()).toEqual([`newer ${suffix}`])
    entries.push({ ...entries[0], id: 'newest', timestamp: 3, input: 'newest input', data: 'newest data' })
    await render()
    expect(details()).toEqual([`newest ${suffix}`])
    await render('all')
    expect(details()).toHaveLength(3)
    await render()
    expect(details()).toEqual([`newest ${suffix}`])
  })

  it('follows fresh output from an older running task in the Tools view', async () => {
    const tools: ToolCall[] = [
      { id: 'task', name: 'task', state: 'running', timestamp: 1, input: 'task input' },
      { id: 'read', name: 'read', state: 'completed', timestamp: 2, input: 'read input' }
    ]
    const render = async () => {
      await act(async () => root.render(createElement(ToolsUsage, { tools: [...tools], verbosity: 'recent' })))
    }
    await render()
    expect(container.querySelector('pre')?.textContent).toBe('read input')
    tools[0] = { ...tools[0], childActivityAt: 3 }
    await render()
    expect(container.querySelector('pre')?.textContent).toBe('task input')
    tools[0] = { ...tools[0], state: 'completed' }
    await render()
    expect(container.querySelector('pre')?.textContent).toBe('read input')
  })

  it.each(['tools', 'events'] as const)('keeps manually opened %s entries across new output until closed', async (kind) => {
    const entries = [
      { id: 'older', timestamp: 1, name: 'read', state: 'completed', input: 'older input', type: 'tool', summary: 'Older event', data: 'older data' },
      { id: 'newer', timestamp: 2, name: 'read', state: 'completed', input: 'newer input', type: 'tool', summary: 'Newer event', data: 'newer data' }
    ]
    const render = async (verbosity: 'recent' | 'all' = 'recent') => {
      await act(async () => root.render(kind === 'tools'
        ? createElement(ToolsUsage, { tools: [...entries] as ToolCall[], verbosity })
        : createElement(EventLog, { events: [...entries] as EventEntry[], verbosity })))
    }
    const details = () => [...container.querySelectorAll('pre')].map((element) =>
      kind === 'events' ? JSON.parse(element.textContent!) : element.textContent
    )
    const suffix = kind === 'tools' ? 'input' : 'data'
    await render()
    const older = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement
    await act(async () => older.click())
    entries.push({ ...entries[1], id: 'newest', timestamp: 3, input: 'newest input', data: 'newest data' })
    await render()
    expect(details()).toEqual(expect.arrayContaining([`older ${suffix}`, `newest ${suffix}`]))
    expect(details()).not.toContain(`newer ${suffix}`)
    await act(async () => older.click())
    entries.push({ ...entries[2], id: 'final', timestamp: 4, input: 'final input', data: 'final data' })
    await render()
    expect(details()).toEqual([`final ${suffix}`])
    await render('all')
    await render()
    expect(details()).toEqual([`final ${suffix}`])
  })
})
