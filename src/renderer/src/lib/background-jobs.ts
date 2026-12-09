import type { JobInfo } from '@opencode/client'
import type { LiveMessage, LiveMessagePart } from '../hooks/useAgentStore'

export interface BackgroundShell {
  agentId: string
  shellID: string
}

const toolNames = {
  shell: 'shell',
  subagent: 'subagent',
  codemode: 'execute',
  image: 'generate_image',
  video: 'generate_video'
}

function toolKey(part: LiveMessagePart): string | undefined {
  return part.toolName === 'subagent' ? part.childSessionId : part.jobId
}

function jobKey(job: JobInfo): string {
  if (job.kind === 'subagent') return job.childSessionID
  return job.kind === 'shell' ? job.shellID : job.id
}

function backgroundPart(key: string, kind: keyof typeof toolNames): LiveMessagePart {
  return {
    id: `background-job:${key}`,
    type: 'tool',
    toolName: toolNames[kind],
    ...(kind === 'subagent' ? { childSessionId: key } : { jobId: key }),
    synthetic: true
  }
}

export function backgroundJobMessage(job: JobInfo, agentId: string): LiveMessage {
  const key = jobKey(job)
  const part = backgroundPart(key, job.kind)
  part.toolState = 'running'
  part.toolTitle = job.title
  if (job.kind === 'shell') {
    part.toolInput = JSON.stringify({ command: job.command })
    part.backgroundShell = { agentId, shellID: job.shellID }
  } else if (job.kind === 'subagent') {
    part.toolInput = JSON.stringify({ description: job.description })
  } else if ('path' in job) {
    part.text = job.path
  }
  return { id: part.id, role: 'user', sessionId: job.sessionID, createdAt: job.time.started, parts: [part] }
}

const backgroundResultPattern = /^<background-result kind="(shell|subagent|codemode|image|video)" (?:id|sessionID)="([^"\s]+)" state="(completed|error|cancelled|running)"(?: (?:command|description)="([\s\S]*?)")?>\n([\s\S]*)\n<\/background-result>$/

function readBackgroundResult(part: LiveMessagePart): { key: string; tool: LiveMessagePart } | undefined {
  if (part.type !== 'text' || !part.synthetic || !part.text?.startsWith('<background-result ')) return
  const match = backgroundResultPattern.exec(part.text)
  if (!match) return

  const [, kind, key, status, description, output] = match
  return {
    key,
    tool: {
      ...backgroundPart(key, kind as keyof typeof toolNames),
      toolState: status === 'error' || status === 'cancelled' ? 'failed' : 'completed',
      toolTitle: description,
      text: output
    }
  }
}

export function withBackgroundJobs(messages: LiveMessage[], jobs: JobInfo[], agentId: string): LiveMessage[] {
  const toolParts = new Map<string, LiveMessagePart>()
  const resultsByCall = new Map<LiveMessagePart, LiveMessagePart>()
  const unmatchedByKey = new Map<string, LiveMessagePart>()
  const resultParts = new Map<LiveMessagePart, LiveMessagePart | undefined>()
  for (const message of messages) {
    for (const part of message.parts) {
      const result = readBackgroundResult(part)
      if (result) {
        const call = toolParts.get(result.key)
        if (call) {
          resultsByCall.set(call, result.tool)
          resultParts.set(part, undefined)
        } else {
          const previous = unmatchedByKey.get(result.key)
          if (previous) resultParts.set(previous, undefined)
          unmatchedByKey.set(result.key, part)
          resultParts.set(part, result.tool)
        }
      } else if (part.type === 'tool') {
        const key = toolKey(part)
        if (key) toolParts.set(key, part)
      }
    }
  }
  if (!jobs.length && !resultParts.size) return messages

  const running = new Map(jobs.map((job) => [jobKey(job), job]))
  const transcript = messages.map((message) => ({
    ...message,
    parts: message.parts.flatMap((part) => {
      if (resultParts.has(part)) {
        const resultPart = resultParts.get(part)
        return resultPart ? [resultPart] : []
      }

      const key = toolKey(part)
      const job = key && toolParts.get(key) === part ? running.get(key) : undefined
      const result = resultsByCall.get(part)
      if (!job && !result) return [part]
      return [{
        ...part,
        toolTitle: job?.title ?? part.toolTitle,
        toolState: job ? part.toolState : result?.toolState ?? part.toolState,
        text: result?.text ?? part.text,
        backgroundShell: job?.kind === 'shell' && !result ? { agentId, shellID: job.shellID } : undefined
      }]
    })
  }))
  for (const [key, job] of running) {
    if (!toolParts.has(key) && !unmatchedByKey.has(key)) transcript.push(backgroundJobMessage(job, agentId))
  }
  return transcript
}
