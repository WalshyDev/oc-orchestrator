export default {
  id: 'oco.session-identity',
  async setup(ctx) {
    for (const hook of ['context', 'compaction', 'generate', 'title']) {
      await ctx.session.hook(hook, (event) => {
        event.system.push({ type: 'text', text: [
          `Your current OpenCode session ID is ${JSON.stringify(event.sessionID)}.`,
          'Shell tools expose this as OPENCODE_SESSION_ID and OCO_SESSION_ID.',
          'To address your own OCO fleet row, verify this exact session ID and the session directory against the live registry.',
          'If the row is missing, stale, or ambiguous, stop rather than choosing another session by workspace, title, or activity.',
          'An imported or forked transcript may contain an old session ID. Use the current ID above.'
        ].join('\n') })
      })
    }

    await ctx.tool.hook('execute.before', async (event) => {
      if (event.tool !== 'bash' && event.tool !== 'shell') return
      const { OPENCODE_PASSWORD } = process.env
      const variables = { ...process.env, OPENCODE_SESSION_ID: event.sessionID, OCO_SESSION_ID: event.sessionID }
      delete variables.OPENCODE_PASSWORD
      delete variables.OPENCODE_SERVER_PASSWORD
      const response = await fetch(`${ctx.options.server}/api/session/${encodeURIComponent(event.sessionID)}/environment`, {
        method: 'PUT',
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${OPENCODE_PASSWORD}`).toString('base64')}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ variables }),
        signal: AbortSignal.timeout(5_000),
        redirect: 'error'
      })
      if (!response.ok) throw new Error(`OpenCode session environment update returned HTTP ${response.status}`)
    })
  }
}
