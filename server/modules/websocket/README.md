# WebSocket Module

This module owns the FRIDAY 2.0 WebSocket gateway, managed PTY terminal lifecycle, hot-PTY pool management, programmatic prompt dispatch, and realtime broadcast fanout.

## WebSocket Routes

`createWebSocketServer` (`services/websocket-server.service.ts`) authenticates upgrade requests via `verifyWebSocketClient` and dispatches by pathname:

| Path | Handler | Purpose |
| --- | --- | --- |
| `/shell` | `handleShellConnection` | Local interactive PTY sessions (plain shell, Claude Code, Codex, AGY) |
| `/ws/nodes/:nodeId/shell` | `dependencies.nodeShellProxy` | Remote paired-node terminal proxy (closes `1008` on invalid percent-encoding) |
| `/file-tree` | `handleFileTreeConnection` | Workspace directory file-tree watcher updates |
| `/ws` | `handleBroadcastConnection` | Passive broadcast channel (`connectedClients`: `session_upserted`, `loading_progress`, etc.) |
| `/ws/group` | `dependencies.groupChat` | Realtime group-chat & DM stream |
| `/ws/group-sync` | `dependencies.groupChatSync` | Cross-node group-chat synchronization transport |

Every accepted socket receives a 30s ping/pong heartbeat (`attachWebSocketHeartbeat`) that terminates unresponsive half-open connections so clients reconnect promptly.

## Service Map

| File | Responsibility |
| --- | --- |
| `services/websocket-server.service.ts` | Creates `WebSocketServer`, binds `verifyClient`, attaches heartbeat, routes by pathname |
| `services/websocket-auth.service.ts` | Authenticates upgrade requests and attaches `request.user` |
| `services/websocket-state.service.ts` | Holds `connectedClients`, `WS_OPEN_STATE`, and `broadcastToConnectedClients` |
| `services/session-upsert-broadcast.service.ts` | Builds and fans out canonical `session_upserted` deltas; registers itself with `server/shared/websocket-bridge.ts` |
| `services/file-tree-websocket.service.ts` | Watches project directories and streams file-tree invalidation frames |
| `services/dec2026-sync.service.ts` | Thin re-export of `@shared/dec2026Sync.js` (shared DEC Mode 2026 synchronized-output coalescer) |
| `services/provider-busy-probe.ts` | AGY per-PTY log tracker, cached Claude `~/.claude/sessions/<pid>.json` busy reader, recent output & protocol noise helpers |
| `services/shell-command-builder.ts` | Cross-platform plain-shell login resolution, provider launch commands (`claude`, `codex`, `agy`, `cursor`, `opencode`), Claude theme settings, URL extraction, payload parsing |
| `services/pty-pool.service.ts` | Owns `ptySessionsMap`, PTY spawn & output coalescing, replay buffer (`PTY_BUFFER_LIMIT_BYTES`), hot-PTY LRU/idle-TTL eviction, protection hooks, lifecycle pub/sub, and status snapshots; registers busy readers with `server/shared/websocket-bridge.ts` |
| `services/pty-dispatch.service.ts` | Programmatic prompt dispatch (`dispatchManagedPtySession`), bracketed-paste chunking/injection, readiness detection, and `nudgeManagedPtyEnter` |
| `services/shell-websocket.service.ts` | Interactive `/shell` WebSocket handler (`handleShellConnection`) and backwards-compatible facade re-exporting public PTY pool/dispatch/probe symbols |

## Dependency Boundaries (Acyclic Design)

- `websocket` may depend on `server/modules/providers`, `server/modules/database`, `server/shared`, and root `shared/` (`@shared/*`).
- `websocket` must **never** statically import `server/modules/projects`. Project display name resolution uses `generateProjectDisplayName` from `server/shared/fs-utils.ts`.
- To avoid a `providers <-> websocket` cycle, `pty-pool.service.ts` and `session-upsert-broadcast.service.ts` self-register their runtime callbacks into `server/shared/websocket-bridge.ts`.

## Managed PTY Architecture

```mermaid
flowchart TD
  WS[shell-websocket.service.ts] --> POOL[pty-pool.service.ts]
  WS --> CMD[shell-command-builder.ts]
  DISP[pty-dispatch.service.ts] --> POOL
  DISP --> CMD
  POOL --> PROBE[provider-busy-probe.ts]
  POOL --> CMD
  POOL --> DEC[dec2026-sync.service.ts -> @shared/dec2026Sync]
  POOL --> BRIDGE[server/shared/websocket-bridge.ts]
```

### Key PTY Guarantees

1. **Unified Replay Buffer**: Each PTY retains up to `5000` chunks or `PTY_BUFFER_LIMIT_BYTES` (`512 KiB` from `@shared/protocol.js`), stripping `DEC_SYNC_QUERY` on replay so historical probes never emit stray terminal replies.
2. **DEC Mode 2026 Coalescing**: `createDec2026SyncCoalescer` (from `@shared/dec2026Sync.js`) intercepts `\x1b[?2026$p` queries and coalesces `\x1b[?2026h` ... `\x1b[?2026l` frames atomically, paired with 8ms/28ms trailing-edge coalescing for non-2026 TUI redraws.
3. **Smart Hot-PTY Pool (`evictHotPtys`)**: Enforces `FRIDAY_MAX_HOT_PTYS` (default `10`) and `FRIDAY_IDLE_PTY_TTL_MS` (default `30m`) using LRU order, while protecting `_friday` (`COORDINATOR_TASK_ID`), open browser sockets, busy/injecting/user-typing PTYs, and registered external predicates.
4. **External Lock Guard**: Detects AGY single-writer lock collisions (`external_lock`) before or during startup and avoids corrupting externally owned conversations.

## Validation

Run these checks after modifying `server/modules/websocket`:

```bash
npx tsc --noEmit -p server/tsconfig.json
npx oxlint --quiet server/modules/websocket/
npx tsx --tsconfig server/tsconfig.json --test "server/modules/websocket/tests/*.test.ts"
```
