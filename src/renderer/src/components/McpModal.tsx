import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react'
import { X, CircleNotch, Plug, PlugsConnected, Warning, Lock } from '@phosphor-icons/react'

interface McpServerInfo {
  name: string
  status: 'connected' | 'pending' | 'disabled' | 'failed' | 'needs_auth' | 'needs_client_registration'
  error?: string
  canSignIn?: boolean
}

interface McpModalProps {
  agentId: string
  onClose: () => void
}

const STATUS_CONFIG: Record<McpServerInfo['status'], { label: string; color: string; icon: typeof Plug }> = {
  connected: { label: 'Connected', color: 'text-kumo-success', icon: PlugsConnected },
  pending: { label: 'Connecting', color: 'text-kumo-subtle', icon: Plug },
  disabled: { label: 'Disabled', color: 'text-kumo-subtle', icon: Plug },
  failed: { label: 'Failed', color: 'text-kumo-danger', icon: Warning },
  needs_auth: { label: 'Needs Auth', color: 'text-amber-400', icon: Lock },
  needs_client_registration: { label: 'Needs Registration', color: 'text-amber-400', icon: Lock }
}

function isMcpStatus(value: unknown): value is Omit<McpServerInfo, 'name'> {
  return value !== null && typeof value === 'object'
    && 'status' in value && typeof value.status === 'string'
    && Object.prototype.hasOwnProperty.call(STATUS_CONFIG, value.status)
    && (!('error' in value) || value.error === undefined || typeof value.error === 'string')
    && (!('canSignIn' in value) || value.canSignIn === undefined || typeof value.canSignIn === 'boolean')
}

export function McpModal({ agentId, onClose }: McpModalProps) {
  const [servers, setServers] = useState<McpServerInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [toggling, setToggling] = useState<string | null>(null)
  const signIn = useRef<AbortController | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [])

  const fetchStatus = useCallback(async (signal?: AbortSignal, { background = false } = {}) => {
    if (!background) {
      setLoading(true)
      setError(null)
    }
    try {
      const result = await window.api.getMcpStatus(agentId)
      if (signal?.aborted) return
      if (!result.ok || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
        throw new Error(result.error ?? 'Could not load MCP servers.')
      }
      const serverList = Object.entries(result.data)
        .map(([name, info]) => {
          if (!isMcpStatus(info)) throw new Error(`OpenCode returned invalid status for ${name}.`)
          return { ...info, name }
        })
        .sort((left, right) => left.name.localeCompare(right.name))

      setServers(serverList)
    } catch (error) {
      if (!signal?.aborted) setError(error instanceof Error ? error.message : String(error))
    } finally {
      if (!background && !signal?.aborted) setLoading(false)
    }
  }, [agentId])

  useEffect(() => {
    const controller = new AbortController()
    void fetchStatus(controller.signal)
    return () => {
      controller.abort()
      if (signIn.current) {
        signIn.current.abort()
        signIn.current = null
        void window.api.cancelMcpSignIn().catch(() => {})
      }
    }
  }, [fetchStatus])

  useEffect(() => {
    if (error || toggling || !servers.some((server) => server.status === 'pending')) return
    const controller = new AbortController()
    const timer = setTimeout(() => void fetchStatus(controller.signal, { background: true }), 1_000)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [servers, error, toggling, fetchStatus])

  const handleToggle = async (server: McpServerInfo): Promise<void> => {
    const controller = server.canSignIn ? new AbortController() : null
    signIn.current = controller
    setToggling(server.name)

    try {
      let result
      if (controller) {
        result = await window.api.signInMcp(agentId, server.name)
      } else if (server.status === 'connected') {
        result = await window.api.disconnectMcp(agentId, server.name)
      } else {
        result = await window.api.connectMcp(agentId, server.name)
      }
      if (controller?.signal.aborted) return
      if (!result.ok) throw new Error(result.error ?? `Could not update ${server.name}.`)
      await fetchStatus(controller?.signal, { background: true })
    } catch (error) {
      if (!controller?.signal.aborted) setError(error instanceof Error ? error.message : String(error))
    } finally {
      if (!controller?.signal.aborted) {
        signIn.current = null
        setToggling(null)
      }
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-label="MCP Servers"
      className="fixed inset-0 size-full max-h-none max-w-none items-center justify-center bg-transparent text-kumo-default open:flex backdrop:bg-black/60"
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div
        className="w-[480px] max-h-[70vh] bg-kumo-elevated border border-kumo-line rounded-xl shadow-2xl flex flex-col"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-kumo-line">
          <div>
            <h2 className="text-base font-semibold text-kumo-strong">MCP Servers</h2>
            {!loading && !error && (
              <p className="text-[11px] text-kumo-subtle mt-0.5">
                {servers.filter((server) => server.status === 'connected').length} of {servers.length} connected
              </p>
            )}
          </div>
          <button
            aria-label="Close MCP Servers"
            onClick={onClose}
            className="w-7 h-7 flex items-center justify-center rounded-md border border-kumo-line text-kumo-subtle hover:text-kumo-default hover:bg-kumo-fill transition-colors"
          >
            <X size={14} />
          </button>
        </div>

        {/* Server List */}
        <div className="flex-1 overflow-y-auto px-3 py-2">
          {loading ? (
            <div className="flex items-center justify-center py-8 gap-2 text-kumo-subtle text-sm">
              <CircleNotch size={16} className="animate-spin" />
              Loading MCP servers...
            </div>
          ) : error ? (
            <div className="flex flex-col items-center justify-center py-8 gap-2 text-sm">
              <p role="alert" className="text-center text-kumo-danger break-words max-w-full">{error}</p>
              <button
                type="button"
                onClick={() => void fetchStatus()}
                className="px-3 py-1.5 text-xs font-medium text-kumo-subtle border border-kumo-line rounded-md hover:bg-kumo-fill"
              >
                Retry
              </button>
            </div>
          ) : servers.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 gap-2 text-kumo-subtle text-sm">
              <Plug size={24} />
              <span>No MCP servers configured</span>
              <span className="text-[11px]">Add MCP servers in your opencode.json config</span>
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {servers.map((server) => {
                const config = STATUS_CONFIG[server.status]
                const StatusIcon = config.icon
                const isToggling = toggling === server.name
                const isConnected = server.status === 'connected'
                const action = isConnected ? 'Disconnect' : server.canSignIn ? 'Sign in' : 'Connect'

                return (
                  <div
                    key={server.name}
                    className="flex items-center justify-between px-3 py-3 rounded-lg hover:bg-kumo-fill/50 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <StatusIcon size={16} className={config.color} />
                      <div className="flex flex-col gap-0.5 min-w-0">
                        <span className="text-sm font-medium text-kumo-strong truncate">{server.name}</span>
                        <div className="flex items-center gap-1.5">
                          <span className={`text-[11px] font-medium ${config.color}`}>{config.label}</span>
                          {server.error && (
                            <span className="text-[10px] text-kumo-danger truncate max-w-[200px]" title={server.error}>
                              {server.error}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <button
                      onClick={() => void handleToggle(server)}
                      disabled={toggling !== null}
                      className={`shrink-0 px-3 py-1.5 text-[11px] font-medium rounded-md border transition-colors ${
                        isToggling
                          ? 'border-kumo-line text-kumo-subtle cursor-wait'
                          : isConnected
                            ? 'border-kumo-danger/25 text-kumo-danger bg-kumo-danger/8 hover:bg-kumo-danger/15'
                            : 'border-kumo-success/25 text-kumo-success bg-kumo-success/8 hover:bg-kumo-success/15'
                      }`}
                    >
                      {isToggling ? (
                        <span role="status" className="flex items-center gap-1.5">
                          <CircleNotch size={12} className="animate-spin" />
                          {server.canSignIn && 'Signing in…'}
                        </span>
                      ) : action}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end px-5 py-3 border-t border-kumo-line">
          <button
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-kumo-subtle border border-kumo-line rounded-md hover:bg-kumo-fill transition-colors"
          >
            Close
          </button>
        </div>
      </div>
    </dialog>
  )
}
