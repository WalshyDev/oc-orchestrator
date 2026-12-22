import type {
  Config, OpencodeClient, Part, PermissionRequest, QuestionRequest, SessionStatus, ToolPart
} from '@opencode-ai/sdk/v2/client'
import type { JobInfo, ShellOutputOutput } from '@opencode/client'

export interface RuntimeRequestOptions {
  signal?: AbortSignal
  throwOnError?: boolean
}

export interface RuntimeMcpSignInOptions {
  signal: AbortSignal
  openBrowser: (url: string) => Promise<void>
  keepAlive: () => void
}

type Input<F extends (...args: never[]) => unknown> = Parameters<F>[0]

type Op<F extends (...args: never[]) => unknown, Data = unknown> = undefined extends Input<F>
  ? (input?: Input<F>, options?: RuntimeRequestOptions) => Promise<{ data?: Data; error?: unknown; response?: Response }>
  : (input: Input<F>, options?: RuntimeRequestOptions) => Promise<{ data?: Data; error?: unknown; response?: Response }>

export interface RuntimeModel {
  providerID: string
  modelID: string
  variant?: string
}

export interface RuntimeSession {
  id: string
  parentID?: string
  directory?: string
  title?: string
  time?: { created?: number; updated?: number }
  model?: RuntimeModel
}

export interface RuntimeMessageInfo {
  id: string
  sessionID: string
  role: 'user' | 'assistant'
  synthetic?: boolean
  time: { created: number; completed?: number }
  model?: RuntimeModel
  providerID?: string
  modelID?: string
  agent?: string
  finish?: string
  error?: unknown
  cost?: number
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
}

export type RuntimeToolPart = Omit<ToolPart, 'state'> & {
  state: { input: Record<string, unknown>; metadata?: Record<string, unknown> } & (
    | { status: 'pending' | 'running'; raw?: string; output?: string }
    | { status: 'completed'; output: string; title?: string }
    | { status: 'error'; error: string }
  )
}

export type RuntimePart = Exclude<Part, ToolPart> | RuntimeToolPart
export interface RuntimeMessage { info: RuntimeMessageInfo; parts: RuntimePart[] }
export interface RuntimeEvent { type: string; properties: unknown }

type Session = OpencodeClient['session']

export interface RuntimeClient {
  session: {
    create: Op<Session['create'], RuntimeSession>
    get: Op<Session['get'], RuntimeSession>
    update: Op<Session['update']>
    delete: Op<Session['delete']>
    list: Op<Session['list'], RuntimeSession[]>
    listByProject?: (input: { directory: string; limit: number }, options?: RuntimeRequestOptions) => Promise<{ data: RuntimeSession[] }>
    status: Op<Session['status'], Record<string, SessionStatus>>
    children: Op<Session['children'], RuntimeSession[]>
    fork: Op<Session['fork'], RuntimeSession>
    messages: (input: Input<Session['messages']>, options?: RuntimeRequestOptions) => Promise<{
      data?: RuntimeMessage[]; error?: unknown; nextCursor?: string | null
    }>
    message: Op<Session['message'], RuntimeMessage>
    prompt: Op<Session['prompt'], RuntimeMessage>
    promptAsync: Op<Session['promptAsync']>
    command: Op<Session['command']>
    summarize: Op<Session['summarize']>
    abort: (input: Input<Session['abort']> & { cancelJobs?: boolean }, options?: RuntimeRequestOptions) => ReturnType<Op<Session['abort']>>
    share: Op<Session['share']>
    todo: Op<Session['todo']>
  }
  event: {
    subscribe: (input: Input<OpencodeClient['event']['subscribe']>, options?: RuntimeRequestOptions) =>
      Promise<{ stream: AsyncIterable<RuntimeEvent> }>
  }
  listRunningJobs?: (options?: RuntimeRequestOptions) => Promise<JobInfo[]>
  getBackgroundShellOutput?: (input: { sessionID: string; shellID: string; cursor: number }, options?: RuntimeRequestOptions) =>
    Promise<ShellOutputOutput['data'] | undefined>
  permission: {
    list: Op<OpencodeClient['permission']['list'], PermissionRequest[]>
    reply: Op<OpencodeClient['permission']['reply']>
  }
  question: {
    list: Op<OpencodeClient['question']['list'], QuestionRequest[]>
    reply: Op<OpencodeClient['question']['reply']>
    reject: Op<OpencodeClient['question']['reject']>
  }
  config: {
    get: Op<OpencodeClient['config']['get'], Config>
    providers: Op<OpencodeClient['config']['providers']>
    update: Op<OpencodeClient['config']['update']>
  }
  mcp: {
    status: Op<OpencodeClient['mcp']['status']>
    connect: Op<OpencodeClient['mcp']['connect']>
    disconnect: Op<OpencodeClient['mcp']['disconnect']>
    signIn?: (input: { name: string; directory: string }, options: RuntimeMcpSignInOptions) => Promise<void>
  }
  tool: { ids: Op<OpencodeClient['tool']['ids']> }
  instance: { dispose: Op<OpencodeClient['instance']['dispose']> }
  project: { list: Op<OpencodeClient['project']['list']> }
  app: { agents: Op<OpencodeClient['app']['agents']> }
  command: { list: Op<OpencodeClient['command']['list']> }
}
