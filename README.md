# OC Orchestrator

Desktop app for running and supervising 10+ concurrent [OpenCode](https://github.com/nichochar/opencode) agents across multiple local projects.

![Fleet overview](.github/screenshot.png)

## Features

- **Fleet table** — see all agents at a glance with status, task, branch, model, and activity
- **Detail drawer** — messages, tool calls, file changes, and event log for each agent
- **Permission handling** — approve or deny tool calls across all agents from one place
- **Question handling** — respond to agent questions and input requests inline
- **Worktree isolation** — each agent gets its own git worktree so work runs in parallel without branch conflicts
- **Labels & workflow tags** — mark agents as In Review, Blocked, Done, or Draft to track progress
- **Filter & search** — filter by status, label, or project; search by name or task; state persists across restarts
- **Interrupt banner** — blocked and errored agents surface at the top for quick triage
- **Session browser** lets you restore sessions removed from the fleet, including QuickStart sessions. Search by title, date, directory, or first prompt, and load older sessions.
- **Model picker** — switch models on the fly per agent with provider selection
- **MCP management** — view, connect, and disconnect MCP servers per agent. Sign in to OAuth servers with OpenCode 2.
- **`/new`** — reset an agent's conversation and branch without leaving the fleet table
- **`/model`** — switch models on the fly per agent
- **Auto PR** supports one click PR creation and editable links. Agents can set the session's PR link by writing `Set OCO PR Link for this session to PR_URL`
- **Image attachments** — attach images to agent messages
- **Command palette** — quick access to all actions via `Cmd+K`
- Reload OpenCode instructions and runtime config from **View > Force Reload**
- **Desktop notifications** — configurable alerts for blocked, errored, and completed agents
- **Auto-update** — notifies when a new version is available on npm

## Install

```bash
npm install -g oc-orchestrator
```

Requires [OpenCode](https://github.com/anomalyco/opencode) 1 or 2.

Stopping background jobs on OpenCode 2 requires version 2.6.6 or later. Older versions still interrupt active execution, but Stop reports an upgrade error if background jobs remain.

### OpenCode versions

OCO checks the versions reported by `opencode` and `opencode2`. Set `OPENCODE_PATH` or `OPENCODE_V2_PATH` to use a specific executable. OCO also looks for `opencode-v2` if it reports a 2.x version. When both versions are installed, **Default OpenCode version** in General Settings selects the version for new sessions. It starts on OpenCode 1. Choose **OpenCode version** in **Launch Agent** to override it for that launch. If only one version is installed, OCO uses that version for new sessions. Each agent keeps its version across restarts, and agents can use both versions in the same directory.

OCO checks message persistence on the OpenCode 1 API without calling a model. If the runtime drops message parts, OCO installs the `oco_message_part_compat_v1` SQLite trigger, restarts the runtime with event journaling enabled, and keeps prompt requests open in the background. This also applies to preview builds that use the OpenCode 1 API.

On a fresh setup, OCO uses `opencode.db` for OpenCode 2 and `opencode-v1.db` for OpenCode 1 if both versions are installed. If `opencode.db` is already an OpenCode 1 database or `opencode-v2.db` already exists, OCO uses `opencode-v2.db` for OpenCode 2. When OCO first creates that separate database, it snapshots the OpenCode 1 database if there is one, including committed changes in the SQLite write ahead log, and lets OpenCode 2 migrate it. Later OpenCode 1 turns and sessions don't sync into an existing OpenCode 2 database. Sign in to OAuth backed MCP servers again in OpenCode 2 if they report that they need authentication.

Session sharing, tool ID lists, in app runtime config edits, and the session todo list are available in OCO on OpenCode 1. For OpenCode 2, edit the OpenCode config file and use **View > Force Reload**.

#### Use `opencode.db` for OpenCode 2

Apps that read the standard path can see your OpenCode 2 activity after you move `opencode-v2.db` to `opencode.db`. If both files contain OpenCode 2 history, keep both until you've decided which history to use.

1. Quit OCO, OpenCode, and any app with either database open. In `~/.local/share/opencode` (or `$XDG_DATA_HOME/opencode`), check that neither database has a `-wal`, `-shm`, or `-journal` file. If sidecars remain, open the database in SQLite and run `PRAGMA journal_mode=DELETE;` to checkpoint it. Check again before moving either file
2. Back up `opencode-v2.db` under a different name, such as `opencode-v2.backup.db`. If `opencode.db` holds OpenCode 1 history, check that `opencode-v1.db` doesn't already exist, then rename `opencode.db` to `opencode-v1.db`. Rename `opencode-v2.db` to `opencode.db`
3. Launch OCO normally. Set **Default OpenCode version** to OpenCode 2 if you want new agents to use it

If you've already moved to `opencode.db` and kept the old `opencode-v2.db` as a backup, rename the backup before a normal launch. For standalone OpenCode 1 commands, use `OPENCODE_DB=opencode-v1.db`. If you use an older OCO build with this layout, set both `OPENCODE_DB=opencode-v1.db` and `OPENCODE_V2_DB=opencode.db` when launching OCO.

## Run

```bash
oc-orchestrator
```

## Restore a session

Press `R` from the fleet, or choose **Restore / Resume Session** in the command palette.
The browser opens **Home / QuickStart** by default. Choose another directory to find
its sessions, then search by title, first prompt, or date (`YYYY-MM-DD`).
Search covers the sessions loaded so far. Choose **Load more sessions** for older results.
Select **Restore** to bring the original conversation back into the fleet.
First prompt previews stop after 50 message pages or 15 seconds. If a preview
can't load, the browser reports that prompt search is incomplete for that session.

To move a tracked OpenCode 1 session to OpenCode 2, open the agent's **Config** tab and choose **Switch to OpenCode 2**. You can also select OpenCode 2 in the browser and choose **Switch to OpenCode 2** on the migrated session. The switch keeps the session ID, migrated history, and fleet row. Let the OpenCode 1 session finish first and release any external lease. OCO checks the OpenCode 1 session even if its server has stopped. If either copy has changed since the snapshot, keep using the OpenCode 1 row.

OCO lists sessions through the OpenCode server. The session and its directory must
still exist. Removing a worktree session can also remove its worktree, so this
picker can't recover deleted worktree files or sessions deleted from OpenCode.

## Current session identity

OCO loads a session identity plugin into each managed OpenCode runtime. Shell
tools receive `OPENCODE_SESSION_ID` and `OCO_SESSION_ID` from the executing
session, even when several sessions share a directory and server. Model context
also includes the current ID on each turn, including slash commands and turns
after compaction. Restart existing OCO runtimes to load the plugin.

Before changing your own fleet row, match the exact session ID and session
directory against the live registry. Stop if the row is missing, stale, or
ambiguous. A child session has its own ID and may have no fleet row. Don't use a
workspace name, title, or another session's ID from an imported transcript.

## Development

```bash
git clone https://github.com/WalshyDev/oc-orchestrator.git
cd oc-orchestrator
npm install
npm run dev
```

### Commands

| Command | Description |
|---------|-------------|
| `npm run dev` | Start Electron dev server with hot reload |
| `npm run build` | Production build |
| `npm run build:mac` | Build macOS `.app` and `.dmg` artifacts in `dist/` |
| `npm run build:mac:app` | Build only the macOS `.app` artifact in `dist/` |
| `npm run lint` | ESLint |
| `npm run typecheck` | Type check both main and renderer |
| `npm test` | Run unit tests |

### macOS App

```bash
npm run build:mac:app
open dist
```

Copy `OC Orchestrator.app` from the generated `dist/mac*` folder into `/Applications`.

### Releases

Release scripts now prepare the version bump locally and publishing happens automatically from GitHub Actions when that version lands on `main`.

```bash
npm run release        # patch
npm run release:minor  # minor
npm run release:major  # major
git push origin <branch>
```

Each release script requires a clean git working tree, runs typecheck and tests, updates the version files, and creates the release commit locally without creating a git tag on your branch.

Open a PR and merge it into `main` to publish that version to npm. The publish workflow runs only after the change lands on `main`, not on the PR itself. It publishes when the current `main` version is not yet on npm, so a failed publish can be retried by merging a follow-up fix without bumping the version again.

After a successful publish, GitHub Actions creates the matching `vX.Y.Z` tag on the resulting `main` commit. This works with rebase merges because the tag is created after the rewritten commit exists on `main`.

Configure a trusted publisher for this package on npm using repository `WalshyDev/oc-orchestrator` and workflow filename `publish.yml`. No `NPM_TOKEN` secret is needed for publishing.

This repo currently installs dependencies with `legacy-peer-deps=true` via `.npmrc` because `@typescript-eslint/parser@8.57.2` does not accept TypeScript 6 peer ranges yet.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENCODE_PATH` | system PATH | Path to opencode binary |
| `OPENCODE_V2_PATH` | `opencode2` on PATH | Path to the OpenCode 2 binary |
| `OPENCODE_V2_DB` | `opencode-v2.db` in the OpenCode data directory | OpenCode 2 database. Use a different file from `OPENCODE_DB` |
| `OC_ORCHESTRATOR_OPENCODE_V2_CANONICAL_DB` | — | Set to `1` to use a prepared `opencode.db` for OpenCode 2 and `opencode-v1.db` for OpenCode 1, overriding both database variables |
| `OC_ORCHESTRATOR_DB_PATH` | `~/.oc-orchestrator/data.db` | SQLite database location |
| `OC_ORCHESTRATOR_WORKTREE_ROOT` | `~/.oc-orchestrator/worktrees` | Worktree root directory |
| `OC_ORCHESTRATOR_LOG_LEVEL` | `info` | Log level (debug, info, warn, error) |
| `OC_ORCHESTRATOR_DEMO_MODE` | — | Enable demo mode with mock data (for screenshots) |
| `OC_ORCHESTRATOR_RUNTIME_IDLE_TIMEOUT_MS` | `300000` | Idle timeout before stopping unused runtimes |

### Logs

The main process writes the current launch's logs to `~/.oc-orchestrator/latest.log`, overwriting that file each time the app starts.

## Architecture

Electron + React + TypeScript. SQLite for local persistence. OCO uses `@opencode-ai/sdk` for OpenCode 1 and `@opencode/client` for OpenCode 2.

- **Main process** — runtime management, agent controller, event bridge, database
- **Renderer** — React 19 with TailwindCSS 4, central state via `useSyncExternalStore`

## External HTTP API

OCO exposes a localhost HTTP API for external tools to launch and control agents. The intended use case is bridging external triggers (voice prompts, hotkeys, scripts) into OCO's fleet, with the option to attach the OpenCode TUI to the same session OCO created. Both clients then see the same SSE event stream.

The server binds to `127.0.0.1` only and is gated by a per-launch random token (see Discovery below). Don't expose the port off the loopback interface — the auth model is "anyone with read access to your home directory can drive OCO," not "anyone on the machine."

### Discovery

On startup, OCO writes the listening port and a per-run auth token to a JSON file inside Electron's `userData` directory. The exact path depends on how OCO is running:

- macOS: `~/Library/Application Support/oc-orchestrator/api.json`
- Linux: `~/.config/oc-orchestrator/api.json`
- Windows: `%APPDATA%\oc-orchestrator\api.json`

```json
{
  "port": 54321,
  "pid": 12345,
  "startedAt": 1731112233000,
  "version": "1.2.3",
  "token": "a1b2c3..."
}
```

Always check `pid` is alive before using `port` — the file isn't cleaned up on hard crash. The `token` is regenerated each launch and required for every mutating request via `Authorization: Bearer <token>`.

### Endpoints

Every request except `GET /health` requires `Authorization: Bearer <token>` where the token comes from the discovery file. The public contract is keyed on `sessionId`, not OCO's internal `agentId`, so the same identifier flows directly into `opencode attach --session <id>` without translation.

| Method | Path | Body | Returns |
|--------|------|------|---------|
| `GET` | `/health` | — | `{ ok, version, pid }` |
| `POST` | `/sessions` | `{ dir, prompt?, model?, modelVariant?, runtimeMajor?, title?, resume?, folderId? }` | `{ agentId, sessionId, runtimeUrl, directory, folderId, leaseId, leaseExpiresAt, initialPromptError? }` |
| `GET` | `/sessions` | — | `{ sessions: [{ agentId, sessionId, directory, title, folderId }] }` |
| `GET` | `/folders` | — | `{ folders: [{ id, name, sortOrder }] }` |
| `POST` | `/folders` | `{ name }` | `{ id, name, sortOrder }` (201) |
| `PATCH` | `/folders/:folderId` | `{ name }` | `{ id, name, sortOrder }` |
| `DELETE` | `/folders/:folderId` | — | `{ ok }` |
| `GET` | `/sessions/:sessionId/folder` | — | `{ sessionId, directory, folderId, folder }` |
| `PUT` | `/sessions/:sessionId/folder` | `{ folderId: string \| null }` | `{ sessionId, directory, folderId, folder }` |
| `DELETE` | `/sessions/:sessionId/folder` | — | `{ sessionId, directory, folderId: null, folder: null }` |
| `POST` | `/sessions/:sessionId/prompt` | `{ text, model? }` | `{ ok }` |
| `POST` | `/sessions/:sessionId/abort` | — | `{ ok }` |
| `PATCH` | `/sessions/:sessionId` | `{ prUrl?, addLabelId?: "done", clearLabels?: true }` | `{ ok, labelIds }` when updating labels; `{ ok, prUrl }` for `prUrl` only |
| `POST` | `/leases/:leaseId/refresh` | — | `{ ok, expiresAt }` |
| `DELETE` | `/leases/:leaseId` | — | `{ ok }` |

`POST /sessions` requires `dir` to be a git repository — non-git paths are rejected with `400 not_a_git_repo`. The directory is normalized to its canonical repo root before any agent or project work happens, and that canonical root is what gets returned in the response (and is what you should pass to `opencode attach --dir`).

Set `runtimeMajor` to `1` or `2`. If you omit it, OCO uses the tracked row's version on resume and the General Settings default for new sessions. Pass `runtimeMajor: 2` with `resume` to switch a tracked session to its migrated copy.

Check `initialPromptError` even when `POST /sessions` succeeds. If present, the session was created but OCO couldn't confirm the initial prompt submission. Attach to the returned session and check its transcript before sending the prompt again. Creating another session or automatically resending may duplicate work.

Combining `resume` with `prompt`, `model`, or `modelVariant` returns `400 bad_request`. To resume and then send a message, call `POST /sessions { dir, resume }` followed by `POST /sessions/:sessionId/prompt { text }`.

### Folder assignment for handoffs

Folders group fleet rows. Each agent belongs to one folder or the top level. Folder changes persist
across app restarts and appear in the Fleet table immediately. Existing folders migrate from local
storage when the Fleet table first loads.

Read `GET /sessions/:parentSessionId/folder` and verify that its `directory` matches the parent
session's directory. Pass the returned `folderId` to `POST /sessions` when launching the child.
`null` places the child at the top level. Omitting `folderId` preserves an existing assignment when
resuming. You can also move an existing child with `PUT /sessions/:childSessionId/folder`.

Deleting a folder moves its agents to the top level. Deleting a session's folder assignment removes
only its membership. Unknown sessions or folders return 404, and invalid names or folder IDs return
400. A folder deleted while a launch is in progress leaves the new agent at the top level; the
launch response reports its final `folderId`.

Folder lookups and assignments return 409 if multiple fleet rows track the same session. Resuming
an already tracked session reuses its row, and a mismatched directory returns 400.

### Session labels and PR links

`PATCH /sessions/:sessionId` with `{"addLabelId":"done"}` returns `200 {"ok":true,"labelIds":[...]}` with the full resulting label list. It appends Done only if absent, preserves every other label ID and its order, and persists the result. Repeated calls keep Done without adding a duplicate. Omitting `prUrl` preserves the existing PR link. You can supply both fields; the response then includes `labelIds`. PR updates retain their HTTP/HTTPS URL validation, trim surrounding whitespace, and return `{"ok":true,"prUrl":"..."}` when used alone.

To remove every label, send `{"clearLabels":true}`. To replace every label with Done, send `{"clearLabels":true,"addLabelId":"done"}`. Clearing applies before adding Done, and OCO saves and broadcasts the final label set once. The response contains `labelIds: []` or `labelIds: ["done"]`. These requests also accept `prUrl`. OCO's closing label uses the ID `done`.

The session must be tracked under that exact `sessionId`. An unknown session or an internal `agentId` returns `404 {"error":"session_not_found"}`. If multiple fleet rows track the same session, updating labels returns `409 {"error":"session_ambiguous"}` without writes. Missing or invalid authentication returns `401 {"error":"unauthorized"}`. Invalid JSON, a missing update field, any `addLabelId` other than `"done"`, any supplied `clearLabels` value other than `true`, or an invalid supplied PR URL returns `400 {"error":"bad_request","message":"..."}` without writes. Unknown fields are ignored, including `labelIds`.

### Source attribution

Send `X-OCO-Source: <label>` to identify the calling tool. The label appears in the desktop notification ("Voice prompt attached → my-project") and in the row flash on the FleetTable. Falls back to "External" if absent. The notification can be toggled in **Settings → Notify When → External Session Attached**.

### Lease model

`POST /sessions` returns a `leaseId` with a 30-minute TTL. While the lease is active, OCO's idle reaper won't reap the runtime even if there's no other activity. Refresh every ~5 minutes via `POST /leases/:leaseId/refresh`. Release with `DELETE /leases/:leaseId` when done. Expired leases are pruned lazily.

Refreshing a lease whose underlying session has been removed from OCO returns `410 session_gone` and drops the lease — that prevents a forgotten refresher from pinning a runtime alive after its session has gone away.

### Example: voice prompt with OCO and the OpenCode 1 TUI

```bash
#!/usr/bin/env bash
DISCOVERY="$HOME/Library/Application Support/oc-orchestrator/api.json"

PORT=$(jq -r .port "$DISCOVERY")
TOKEN=$(jq -r .token "$DISCOVERY")
PID=$(jq -r .pid "$DISCOVERY")
kill -0 "$PID" 2>/dev/null || { echo "OCO is not running"; exit 1; }

AUTH=(-H "Authorization: Bearer $TOKEN")

# Create the session in OCO.  resume + prompt are mutually exclusive — to
# pick up an existing session and then send a message, do two requests.
RESP=$(curl -fs -X POST "http://127.0.0.1:$PORT/sessions" \
  "${AUTH[@]}" \
  -H "Content-Type: application/json" \
  -H "X-OCO-Source: voice-prompt" \
  -d "$(jq -n --arg dir "$WORKDIR" --arg prompt "$PROMPT" '{dir:$dir,prompt:$prompt}')")

RUNTIME_URL=$(echo "$RESP" | jq -r .runtimeUrl)
SESSION_ID=$(echo "$RESP" | jq -r .sessionId)
LEASE_ID=$(echo "$RESP"   | jq -r .leaseId)

# Refresh the lease in the background, release on exit.
( while sleep 300; do
    curl -fs -X POST "${AUTH[@]}" "http://127.0.0.1:$PORT/leases/$LEASE_ID/refresh" >/dev/null || break
  done ) &
REFRESHER=$!
trap "kill $REFRESHER 2>/dev/null; \
      curl -fs -X DELETE \"${AUTH[@]}\" \"http://127.0.0.1:$PORT/leases/$LEASE_ID\" >/dev/null" EXIT

# Attach the OpenCode TUI to OCO's runtime, on the just-created session.
# Both clients now share SSE events: typing in the TUI shows in OCO,
# approving permissions in OCO unblocks prompts the TUI sent.
exec opencode attach "$RUNTIME_URL" --session "$SESSION_ID" --dir "$WORKDIR"
```

For OpenCode 2, start OCO with `OPENCODE_PASSWORD` set and pass the same value when running `opencode2 --server "$RUNTIME_URL" --session "$SESSION_ID" "$WORKDIR"`. OCO generates a private password if you leave `OPENCODE_PASSWORD` unset.

## License

MIT
