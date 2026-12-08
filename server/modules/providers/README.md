# Providers Module Guide

This module owns CLI session indexing, filesystem transcript watching, running-session discovery, and non-cached token collection for FRIDAY 2.0's managed CLI providers.

## Supported Providers

`server/modules/providers/provider.registry.ts` currently registers three active CLI providers:

- `claude` — Claude Code (`~/.claude/projects/**/*.jsonl` + `~/.claude/history.jsonl`)
- `codex` — OpenAI Codex CLI (`~/.codex/sessions/**/*.jsonl` + `~/.codex/session_index.jsonl`)
- `agy` — Antigravity CLI (`~/.gemini/antigravity-cli/conversation_summaries.db` + per-conversation transcript logs)

Each registered provider implements `IProviderSessionSynchronizer` from `server/shared/interfaces.ts`:

```ts
export type RegisteredProvider = {
  readonly id: LLMProvider;
  readonly sessionSynchronizer: IProviderSessionSynchronizer;
};
```

## File Layout

```text
server/modules/providers/
  index.ts                          # Public barrel (cross-module imports MUST use this file)
  provider.registry.ts              # Central provider synchronizer registry (claude, codex, agy)
  provider.routes.ts                # REST API routes for sessions, pins, search, and running status
  list/
    agy/
      agy-session-synchronizer.provider.ts
    claude/
      claude-session-synchronizer.provider.ts
    codex/
      codex-cli.ts                  # Resolves user vs bundled @openai/codex launcher
      codex-session-synchronizer.provider.ts
  services/
    agent-token-collector.service.ts        # Parses non-cached tokens from AGY/Claude/Codex transcripts
    session-conversations-search.service.ts # Full-text / metadata session search
    session-synchronizer.service.ts         # Coalesced full/incremental session indexing + orphan pruning
    sessions-watcher.service.ts             # Chokidar v4 watcher for transcript roots
    sessions.service.ts                     # Session CRUD, pins, archive/restore, running-session queries
  tests/
    agent-token-collector.test.ts
    agy-session-synchronizer.test.ts
    codex-cli.test.ts
    session-orphan-prune.test.ts
    session-pins.test.ts
    session-synchronizer-coalescing.test.ts
    sessions-details.test.ts
    sessions-watcher.test.ts
    sessions.service.test.ts
```

## Public API (`index.ts`)

`server/modules/providers/index.ts` exports:

- `sessionSynchronizerService` — coalesced disk-to-SQLite session indexing
- `sessionsService` — session lookup, create/rename/archive/restore/delete, pins, running sessions
- `resolveCodexCommandLine` — Codex launcher resolution consumed by `websocket` shell command builder
- `readAgyConversationSummary` (+ `AgyConversationStatusSummary`, `AgyTranscriptTailEntry`) — AGY SQLite status summary reader
- `initializeSessionsWatcher` / `closeSessionsWatcher` — chokidar lifecycle hooks
- `collectSessionNonCachedTokens`, `createAgentTokenCollector`, `defaultAgentTokenCollector`, and per-provider token parsers

## Dependency Boundaries (Acyclic Design)

`providers` sits below `websocket` and `projects` in the backend module DAG and must **never** statically import from `server/modules/websocket` or `server/modules/projects`.

- Live shell busy-session reads (`sessions.service.ts`) and `session_upserted` batch broadcasts (`sessions-watcher.service.ts`) go through the inversion-of-control registry in `server/shared/websocket-bridge.ts`, which `server/modules/websocket` populates on module load.
- CLI config paths (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `AGY_DATA_DIR`) are resolved through `server/shared/cli-paths.ts`.

## Scan Roots & Token Accounting

| Provider | Session Scan Root | Token Collector Source |
| --- | --- | --- |
| `claude` | `${resolveClaudeConfigDir()}/projects/**/*.jsonl` | Sums `input_tokens + cache_creation_input_tokens + output_tokens`, excludes `cache_read_input_tokens` |
| `codex` | `${resolveCodexHomeDir()}/sessions/**/*.jsonl` | Latest `total_token_usage`: `(input_tokens - cached_input_tokens) + output_tokens` |
| `agy` | `${resolveAgyDataDir()}/conversation_summaries.db` | Transcript JSONL: `input_tokens + output_tokens`, excludes `cache_read_tokens` |

## Validation

Run these checks after modifying `server/modules/providers`:

```bash
npx tsc --noEmit -p server/tsconfig.json
npx oxlint --quiet server/modules/providers/
npx tsx --tsconfig server/tsconfig.json --test "server/modules/providers/tests/*.test.ts"
```
