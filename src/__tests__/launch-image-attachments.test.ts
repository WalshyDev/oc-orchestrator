// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LaunchModal } from '../renderer/src/components/LaunchModal'
import { App } from '../renderer/src/App'
import { createDemoApi } from '../renderer/src/demoApi'
import { SETTINGS_STORAGE_KEY } from '../renderer/src/data/settings'

vi.mock('../renderer/src/components/WorkspaceView', () => ({ WorkspaceView: () => null }))
vi.mock('../renderer/src/components/DetailDrawer', () => ({
  DetailDrawer: ({ agent, onSendMessage, initialPromptDraft }: import('react').ComponentProps<typeof import('../renderer/src/components/DetailDrawer').DetailDrawer>) =>
    createElement('section', { 'data-testid': 'drawer', 'data-agent': agent.id },
      createElement('button', { onClick: () => onSendMessage?.('Still here') }, 'Send from drawer'),
      initialPromptDraft?.text,
      initialPromptDraft?.attachments?.map((attachment) => attachment.filename)
    )
}))
vi.mock('../renderer/src/hooks/useModelOptions', async (importOriginal) => {
  const original = await importOriginal<typeof import('../renderer/src/hooks/useModelOptions')>()
  return {
    ...original,
    useModelOptions: () => ({ options: [{ value: 'auto', label: 'Default' }], loading: false, providerData: {} })
  }
})

let root: Root
let container: HTMLDivElement
const sessions = [
  { id: 'source-a', title: 'Session A', directory: '/tmp/repo', updatedAt: 2, createdAt: 1 },
  { id: 'source-b', title: 'Session B', directory: '/tmp/repo', updatedAt: 1, createdAt: 1 }
]

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  localStorage.clear()
  window.api = {
    ...createDemoApi(),
    listAgents: vi.fn().mockResolvedValue({ ok: true, data: [] }),
    listProjects: vi.fn().mockResolvedValue({ ok: true, data: [{ id: 'project', name: 'Repo', repo_root: '/tmp/repo' }] }),
    getPreference: vi.fn().mockResolvedValue({ ok: true, data: '/tmp/repo' }),
    listSessionsByProject: vi.fn().mockResolvedValue({ ok: true, data: sessions }),
    getProviders: vi.fn().mockResolvedValue({ ok: true, data: { providers: [], default: {} } }),
    sendMessage: vi.fn().mockResolvedValue({ ok: true }),
    sendMessageWithModel: vi.fn().mockResolvedValue({ ok: true })
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function settle(ms = 0) {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })
}

async function clickButton(text: string, scope: ParentNode = document) {
  const button = Array.from(scope.querySelectorAll('button')).find((element) => element.textContent?.trim() === text)
  expect(button, `button ${text}`).toBeDefined()
  await act(async () => button!.click())
}

async function selectSession(title = 'Session A') {
  await clickButton('Import Session')
  await settle()
  const dropdown = Array.from(document.querySelectorAll('button')).find((element) => element.textContent?.includes('Select a session'))!
  await act(async () => dropdown.click())
  const entry = Array.from(document.querySelectorAll('div')).find((element) => element.textContent === title)!
  await act(async () => entry.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
}

async function launchNewAgentWithDraft() {
  await clickButton('Launch Agent')
  await settle(550)
  await pasteScreenshot()
  const textarea = document.querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Check this screenshot')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const buttons = Array.from(document.querySelectorAll('button')).filter((button) => button.textContent?.trim() === 'Launch Agent')
  await act(async () => buttons.at(-1)!.click())
}

async function pasteScreenshot(deferDecode = false) {
  const textarea = document.querySelector('textarea')!
  const event = new Event('paste', { bubbles: true, cancelable: true })
  const file = new File(['screenshot'], 'Screenshot.png', { type: 'image/png' })
  Object.defineProperty(event, 'clipboardData', { value: { items: [{ type: file.type, getAsFile: () => file }] } })
  let finishDecode: (() => void) | undefined
  vi.stubGlobal('Image', class {
    naturalWidth = 100
    naturalHeight = 100
    onload?: () => void
    set src(_value: string) {
      finishDecode = () => this.onload?.()
      if (!deferDecode) queueMicrotask(finishDecode)
    }
  })
  await act(async () => textarea.dispatchEvent(event))
  await settle(20)
  expect(event.defaultPrevented).toBe(true)
  if (!deferDecode) expect(document.querySelector('img[alt="Screenshot.png"]')).not.toBeNull()
  expect(finishDecode).toBeDefined()
  return finishDecode!
}

async function renderModal() {
  const onLaunch = vi.fn()
  await act(async () => root.render(createElement(LaunchModal, {
    onClose: vi.fn(), onLaunch, onSelectDirectory: vi.fn().mockResolvedValue(null)
  })))
  await settle(550)
  return onLaunch
}

function versionPicker(label: string): HTMLSelectElement {
  const control = Array.from(document.querySelectorAll('label')).find((element) => element.textContent === label)?.control
  if (!(control instanceof HTMLSelectElement)) throw new Error(`Missing version picker: ${label}`)
  return control
}

async function selectVersion(picker: HTMLSelectElement, version: '1' | '2') {
  await act(async () => {
    picker.value = version
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

describe('OpenCode launch selection', () => {
  beforeEach(() => {
    window.api.listOpenCodeInstallations = vi.fn().mockResolvedValue({ ok: true, data: [
      { major: 2, version: '2.4.5' }, { major: 1, version: '1.18.35' }
    ] })
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ defaultRuntimeMajor: 2 }))
  })

  it('launches on the chosen version and leaves the default intact', async () => {
    vi.useFakeTimers()
    window.api.launchAgent = vi.fn().mockResolvedValue({ ok: true })
    await act(async () => root.render(createElement(App)))
    await clickButton('Launch Agent')
    await act(async () => vi.runOnlyPendingTimersAsync())
    const picker = versionPicker('OpenCode version')
    expect(picker.value).toBe('2')
    await selectVersion(picker, '1')
    await clickButton('New Worktree (recommended)')
    await clickButton('Use Current Directory')
    const dialog = document.querySelector('[role="dialog"][aria-label="Launch Agent"]')
    if (!dialog) throw new Error('Launch dialog did not open')
    await clickButton('Launch Agent', dialog)
    expect(window.api.launchAgent).toHaveBeenCalledWith(expect.objectContaining({ directory: '/tmp/repo', runtimeMajor: 1 }))
    await clickButton('Launch Agent')
    expect(versionPicker('OpenCode version').value).toBe('2')
  })

  it('selects the import source and target independently', async () => {
    const onLaunch = await renderModal()
    await clickButton('Import Session')
    await selectVersion(versionPicker('Source OpenCode version'), '1')
    expect(versionPicker('Target OpenCode version').value).toBe('2')
    expect(window.api.listSessionsByProject).toHaveBeenLastCalledWith('/tmp/repo', 1)
    await selectSession()
    await clickButton('Fork & Launch')
    expect(onLaunch.mock.calls[0][8]).toEqual(expect.objectContaining({ sessionId: 'source-a', sourceRuntimeMajor: 1 }))
    expect(onLaunch.mock.calls[0][11]).toBe(2)
  })
})

describe('launch prompt screenshot attachments', () => {
  it('keeps the fleet usable during workspace startup and recovers the draft on either side of session creation', async () => {
    const existingSession = { id: 'existing-agent', runtimeId: 'runtime', sessionId: 'existing-session', directory: '/tmp/repo', title: 'Existing conversation', prompt: '' }
    window.api.listAgents = vi.fn().mockResolvedValue({ ok: true, data: [existingSession] })
    let finishWorktree!: (value: { ok: true; data: { worktreePath: string; branchName: string } }) => void
    window.api.createWorktree = vi.fn(() => new Promise((resolve) => { finishWorktree = resolve }))
    let finishRuntime!: (value: { ok: false; error: string; retryable: true }) => void
    const launch = vi.fn<typeof window.api.launchAgent>()
      .mockImplementationOnce(() => new Promise((resolve) => { finishRuntime = resolve }))
      .mockResolvedValueOnce({
        ok: true, initialPromptError: 'Lost the prompt response', data: {
          ...existingSession, id: 'new-agent', sessionId: 'new-session', directory: '/tmp/slow-worktree',
          title: 'Check this screenshot', prompt: 'Check this screenshot'
        }
      })
    window.api.launchAgent = launch
    await act(async () => root.render(createElement(App)))
    await launchNewAgentWithDraft()
    expect(window.api.createWorktree).toHaveBeenCalledTimes(1)
    expect(launch).not.toHaveBeenCalled()

    const existing = Array.from(document.querySelectorAll('tr')).find((row) => row.textContent?.includes('Existing conversation'))!
    await act(async () => existing.click())
    await clickButton('Send from drawer')
    expect(window.api.sendMessage).toHaveBeenCalledWith('existing-agent', 'Still here', undefined, undefined)

    await act(async () => finishWorktree({ ok: true, data: { worktreePath: '/tmp/slow-worktree', branchName: 'worktree' } }))
    expect(document.querySelector('[data-testid="drawer"]')?.getAttribute('data-agent')).toBe('existing-agent')
    await clickButton('Send from drawer')
    expect(window.api.sendMessage).toHaveBeenCalledTimes(2)
    await act(async () => finishRuntime({ ok: false, error: 'Workspace initialization timed out', retryable: true }))
    expect(document.body.textContent).toContain('Workspace initialization timed out')

    await clickButton('Retry launch')
    expect(launch).toHaveBeenCalledTimes(2)
    expect(launch.mock.calls[1]).toEqual(launch.mock.calls[0])
    expect(window.api.createWorktree).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-testid="drawer"]')?.getAttribute('data-agent')).toBe('new-agent')
    expect(document.querySelector('[data-testid="drawer"]')?.textContent).toContain('Check this screenshotScreenshot.png')
    expect(window.api.sendMessage).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).not.toContain('Retry launch')
  })

  it('does not offer a launch retry when the session creation outcome is unknown', async () => {
    window.api.launchAgent = vi.fn().mockRejectedValue(new Error('IPC connection lost'))
    await act(async () => root.render(createElement(App)))
    await launchNewAgentWithDraft()
    expect(document.body.textContent).toContain('Check the Session Browser')
    expect(document.body.textContent).not.toContain('Retry launch')
    expect(window.api.launchAgent).toHaveBeenCalledTimes(1)
  })

  it.each(['', 'Check this screenshot'])('forwards import screenshots with prompt %j', async (prompt) => {
    const onLaunch = await renderModal()
    await selectSession()
    await pasteScreenshot()
    if (prompt) {
      const textarea = document.querySelector('textarea')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, prompt)
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await clickButton('Fork & Launch')
    expect(onLaunch).toHaveBeenCalledWith(
      '/tmp/repo', prompt || undefined, 'Session A (fork)', expect.any(String), undefined,
      'new-worktree', [expect.objectContaining({ filename: 'Screenshot.png', mime: 'image/png' })],
      undefined, expect.objectContaining({ sessionId: 'source-a' }), undefined, undefined, undefined
    )
  })

  it('clears import screenshots on tab reset while keeping the new prompt draft', async () => {
    const onLaunch = await renderModal()
    await pasteScreenshot()
    await selectSession()
    expect(document.querySelector('img[alt="Screenshot.png"]')).toBeNull()
    await pasteScreenshot()
    await clickButton('New Agent')
    expect(document.querySelector('img[alt="Screenshot.png"]')).not.toBeNull()
    await selectSession('Session B')
    expect(document.querySelector('img[alt="Screenshot.png"]')).toBeNull()
    await clickButton('Fork & Launch')
    expect(onLaunch.mock.calls[0][6]).toBeUndefined()
    expect(onLaunch.mock.calls[0][8]).toEqual(expect.objectContaining({ sessionId: 'source-b' }))
  })

  it('sends a screenshot without text after the app imports a session', async () => {
    await act(async () => root.render(createElement(App)))
    await clickButton('Launch Agent')
    await settle(550)
    await selectSession()
    await pasteScreenshot()
    await clickButton('Fork & Launch')
    await settle()
    expect(window.api.sendMessage).toHaveBeenCalledWith(
      'demo-imported', '', undefined,
      [expect.objectContaining({ filename: 'Screenshot.png', mime: 'image/png' })]
    )
  })

  it('discards an import screenshot that finishes decoding after its draft resets', async () => {
    const onLaunch = await renderModal()
    await selectSession()
    const finishDecode = await pasteScreenshot(true)
    await clickButton('New Agent')
    await act(async () => finishDecode())
    await selectSession('Session B')
    expect(document.querySelector('img[alt="Screenshot.png"]')).toBeNull()
    await clickButton('Fork & Launch')
    expect(onLaunch.mock.calls[0][6]).toBeUndefined()
  })
})

describe('launch directory validation', () => {
  it('respects the current directory strategy for Git imports', async () => {
    const onLaunch = await renderModal()
    await selectSession()
    await clickButton('New Worktree (recommended)')
    await clickButton('Use Current Directory')
    await clickButton('Fork & Launch')
    expect(onLaunch.mock.calls[0][5]).toBe('current-directory')
  })

  it('imports a home session without creating a Git worktree', async () => {
    const home = '/Users/example'
    const homeSession = { ...sessions[0], id: 'source-home', title: 'Home session', directory: home }
    window.api.getHomeDirectory = vi.fn().mockResolvedValue({ ok: true, data: home })
    window.api.validateDirectory = vi.fn().mockResolvedValue({ ok: true, data: true })
    window.api.validateGitRepo = vi.fn().mockResolvedValue({ ok: true, data: false })
    window.api.getRepoRoot = vi.fn().mockResolvedValue({ ok: false, error: 'Not a Git repository' })
    window.api.createWorktree = vi.fn()
    window.api.importSession = vi.fn().mockResolvedValue({
      ok: true, data: { id: 'home-import', sessionId: 'home-session', directory: home, status: 'idle' }
    })
    window.api.listSessionsByProject = vi.fn(async (directory) => ({
      ok: true, data: directory === home ? [homeSession] : sessions
    }))
    await act(async () => root.render(createElement(App)))
    await clickButton('Launch Agent')
    await clickButton('Import Session')
    await settle(550)
    await selectSession()
    const directoryButton = Array.from(document.querySelectorAll('button')).find((element) => element.textContent?.includes('/tmp/repo'))!
    await act(async () => directoryButton.click())
    const homeButton = Array.from(document.querySelectorAll('button')).find((element) => element.textContent === 'Home / QuickStart (~)')!
    await act(async () => homeButton.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    await settle(550)
    expect(window.api.validateDirectory).toHaveBeenCalledWith(home)
    expect(window.api.validateGitRepo).not.toHaveBeenCalled()
    expect(window.api.listSessionsByProject).toHaveBeenLastCalledWith(home, undefined)
    expect(document.body.textContent).toContain('Use Current Directory')
    await selectSession(homeSession.title)
    await clickButton('Fork & Launch')
    await settle()
    expect(window.api.importSession).toHaveBeenCalledWith(expect.objectContaining({
      sourceSessionId: homeSession.id, sourceDirectory: home, targetDirectory: home
    }))
    expect(window.api.createWorktree).not.toHaveBeenCalled()
  })

  it('blocks missing directories before listing sessions', async () => {
    const onLaunch = vi.fn()
    await act(async () => root.render(createElement(LaunchModal, {
      onClose: vi.fn(), onLaunch, onSelectDirectory: vi.fn().mockResolvedValue(null),
      onValidateDirectory: vi.fn().mockResolvedValue(false)
    })))
    await clickButton('Import Session')
    await settle(550)
    expect(document.body.textContent).toContain('This directory does not exist or is not a folder.')
    expect(window.api.listSessionsByProject).not.toHaveBeenCalled()
    const launchButton = Array.from(document.querySelectorAll('button')).find((element) => element.textContent === 'Launch Agent')!
    expect(launchButton.disabled).toBe(true)
    await act(async () => launchButton.click())
    expect(onLaunch).not.toHaveBeenCalled()
  })
})
