# AGENTS.md

This file provides guidance to AI Agents when working with code in this repository.

## Project Overview

OC Orchestrator is an Electron + React + TypeScript desktop app for running and supervising 10+ concurrent OpenCode agents across multiple local projects. It uses SQLite through sql.js for local persistence, `@opencode-ai/sdk` for OpenCode 1, and `@opencode/client` for OpenCode 2.

## Commands

```bash
npm install               # Install dependencies
npm run dev               # Start Electron dev server with hot reload
npm run build             # Production build via electron-vite
npm run lint              # ESLint
npm run typecheck         # Type check both node and web targets
npm run typecheck:node    # Type check Electron main + preload only
npm run typecheck:web     # Type check React frontend only
npm test                  # Run all unit tests (Vitest)
npm run test:integration  # Integration tests (requires OPENCODE_INTEGRATION=1)
```

Run a single test file: `npx vitest run src/__tests__/database.test.ts`

Test both installed versions with:

```bash
OPENCODE_INTEGRATION=1 OPENCODE_PATH=/path/to/opencode OPENCODE_V2_PATH=/path/to/opencode2 \
  OPENCODE_EXPECT_COMPAT=0 OPENCODE_EXPERIMENTAL_CODE_MODE=0 \
  npx vitest run src/__tests__/integration/opencode-compat.test.ts src/__tests__/integration/session-identity.test.ts
```

Use `OPENCODE_PATH=/path/to/opencode2` and omit `OPENCODE_V2_PATH` to exercise the OpenCode 2 prompt and identity paths on their own. Set `OPENCODE_EXPECT_COMPAT=1` to check a legacy API preview that requires the persistence trigger. These tests use temporary OpenCode databases and a local model fixture.

## Architecture

### Process Model

**Main process** (`src/main/`) — Electron backend with seven service singletons:

- **RuntimeManager** starts one OpenCode server per directory and major version, maintains client connections, and checks health every 30s
  - `opencode-compat.ts` checks `/global/health` and saved message parts on the OpenCode 1 API. If OpenCode drops parts, it installs the `oco_message_part_compat_v1` SQLite event trigger and restarts with `OPENCODE_DB` pinned to that database and `OPENCODE_EXPERIMENTAL_WORKSPACES=1`. This path also adapts async prompts through the synchronous endpoint
  - `opencode-v2.ts` adapts the OpenCode 2 API to the controller's `RuntimeClient` contract. Startup checks `/api/info` and waits for the history migration. `opencode-v2-database.ts` creates a snapshot of the v1 database if the v2 database doesn't exist
- **AgentController** — manages agent sessions (launch, send message, respond to permission, reply to questions, abort)
- **EventBridge** — bridges SSE events from OpenCode servers to the renderer via `opencode:event` IPC
- **Database** — sql.js keeps SQLite in memory and saves the whole image with a rollback journal header, writing a temporary file and renaming it so readers never see a partial save. Other processes should use the external API rather than reading this file. Tables: projects, workspaces, runtimes, sessions, events, rule_sets, preferences. Migrations run in `init()`
- **WorkspaceManager** — creates git worktrees (`oco-{hash}`) stored in `~/.oc-orchestrator/worktrees` by default
- **NotificationService** — desktop notifications for configurable agent status changes (blocked, errored, completed)
- **UpdateChecker** — checks npm registry for new versions, notifies renderer via IPC

**Preload** (`src/preload/`) — context bridge exposing `window.api` to renderer.

**Renderer** (`src/renderer/`) — React 19 frontend with TailwindCSS 4:

- **useAgentStore** — central state via `useSyncExternalStore`, processes OpenCode events, derives agent statuses
- **useModelOptions** — fetches and caches provider/model lists from runtimes
- **FleetTable** — main agent grid with sorting/filtering, context menus, inline rename
- **DetailDrawer** — side panel showing messages, tool calls, file changes, events for selected agent
- **FilterBar** — status/label/project filter tabs with persistent state
- **InterruptBanner** — surfaces blocked/errored agents at the top for quick triage
- **StatusBar** — bottom bar with runtime health, agent count, version info
- **TopBar** — header with global status summary, command palette trigger, launch button
- **LaunchModal** — agent launch with project selection, worktree creation, model choice
- **SessionBrowser** — find and restore sessions outside the fleet, including QuickStart, with first prompt previews and search
- **CommandPalette** — quick access to all actions via `Cmd+K`
- **ModelPickerModal** — per-agent model switching with provider selection
- **McpModal** — view, connect, and disconnect MCP servers per agent, with OAuth sign-in and cancellation on OpenCode 2
- **SettingsModal** — app settings and notification preferences, including the default OpenCode version for new sessions
- **LabelDropdown** — workflow label picker (In Review, Blocked, Done, Draft)
- **PrBadge** — editable PR link display with external open

### IPC Communication

- **Invoke** (request-response): `{resource}:{action}` pattern (e.g. `agent:launch`, `workspace:create`)
- **On** (broadcast): `opencode:event`, `agent:launched`, reconnection status

### Data Flow

1. User launches agent → `AgentController` ensures runtime via `RuntimeManager` → creates OpenCode session
2. OpenCode server emits SSE events → `EventBridge` forwards via IPC → `useAgentStore` updates state → React re-renders
3. Permission requests surface as `needs_approval` status → user approves/denies → `AgentController` responds → session resumes

### Agent Status States

`starting`, `running`, `idle`, `completed`, `errored`, `disconnected`, `stopping`, `needs_input`, `needs_approval` (blocked states sort to top)

## Code Style

- ESLint enforces single quotes and warns on unused vars/console
- TypeScript strict mode enabled
- Path alias: `@` → `src/renderer/src` (web config only)
- Services are module-level singletons
- Prepared statements prefixed with `stmt`

## Environment Variables

- `OPENCODE_PATH` — path to opencode binary (defaults to system PATH)
- `OPENCODE_V2_PATH` selects the OpenCode 2 binary (defaults to `opencode2` on PATH)
- `OPENCODE_V2_DB` selects the OpenCode 2 database (defaults to `opencode-v2.db` in the OpenCode data directory)
- `OC_ORCHESTRATOR_DB_PATH` — SQLite location (defaults to `~/.oc-orchestrator/data.db`)
- `OC_ORCHESTRATOR_WORKTREE_ROOT` — worktree root (defaults to `~/.oc-orchestrator/worktrees`)
- `OC_ORCHESTRATOR_LOG_LEVEL` — debug, info, warn, error (default: info)
- `OC_ORCHESTRATOR_DEMO_MODE` — enable demo mode with mock data for screenshots
- `OC_ORCHESTRATOR_RUNTIME_IDLE_TIMEOUT_MS` — idle timeout before stopping unused runtimes (default: 300000)
