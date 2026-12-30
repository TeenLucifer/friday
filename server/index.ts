#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import crypto from 'crypto';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';

import {
    FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV,
    isLegacyMcpRegistrationEnabled,
} from '@shared/friday-cli-contract.js';
import { listManagedAccountDirs, resolveWorkbenchLayout } from '@/shared/cli-paths.js';
import { assertNoUnmigratedLegacyDataDir, resolveFridayDataDir } from '@/shared/data-dir.js';
import { AppError, findApplicationRoot, getErrorMessage, getModuleDirectory, IS_PLATFORM, terminalTextStyles } from '@/shared/utils.js';
import {
    closeSessionsWatcher,
    initializeSessionsWatcher,
    registerHandoffDigestExtractor,
} from '@/modules/providers/index.js';
import {
    broadcastToConnectedClients,
    createWebSocketServer,
    dispatchManagedPtySession,
    registerHeadlessRuntimeBridge,
    registerQuotaLaunchEnvProvider,
    shutdownManagedPtys,
} from '@/modules/websocket/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { createActorApiRouter } from './modules/cli/actor-api.routes.js';
import { createDefaultHeadlessPoolService } from './modules/headless/index.js';
import { createGitModule } from './modules/git/index.js';
import { configureGitFileGutterRuntime } from './modules/git/git-file-gutter.service.js';
import {
    authenticateNodeWebSocket,
    authenticateToken,
    authenticateTokenOrLocalDispatch,
    authenticateWebSocket,
    authRoutes,
    createStrictCorsOptionsDelegate,
    getOrCreateLocalDispatchToken,
    getOrCreateNodeToken,
    validateApiKey,
} from './modules/auth/index.js';
import { createNodesModule } from './modules/nodes/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import { userRoutes } from './modules/user/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { assetsRoutes } from './modules/assets/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { configureFileTreeRuntime } from './modules/file-tree/file-tree.module.js';
import { createEditorSyncModule } from './modules/editor-sync/index.js';
import {
    bootstrapNewAgentSession,
    createAdapterHandoffDigestExtractor,
    createAgentExpEventWatcher,
    createAgentsModule,
} from './modules/agents/index.js';
import { createTasksModule } from './modules/tasks/index.js';
import { createGroupChatModule } from './modules/group-chat/index.js';
import { createImBridgeModule } from './modules/im-bridge/index.js';
import { createQuotaModule } from './modules/quota/index.js';
import { createSyncModule } from './modules/sync/index.js';
import {
    closeConnection,
    getConnection,
    initializeDatabase,
    migrateV210ToV300,
    sessionsDb,
    setDefaultLocalPeerId,
} from './modules/database/index.js';

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
const UUID_SESSION_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveShellProviderSessionId(sessionId: string): string | null {
    const dbSession = sessionsDb.getSessionById(sessionId)
        ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (dbSession) {
        return dbSession.provider_session_id ?? sessionId;
    }
    // Allow resuming newly dispatched native UUID sessions (written to task.yaml) before SQLite indexing finishes.
    if (UUID_SESSION_ID_REGEX.test(sessionId)) {
        return sessionId;
    }
    return null;
}

const WORKBENCH_LAYOUT = resolveWorkbenchLayout();
const WORKBENCH_ROOT = WORKBENCH_LAYOUT.workbenchRoot;
const INITIAL_SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001;
// Refuse to bootstrap tokens or an empty ~/.friday directory if an unmigrated legacy ~/.cloudcli/auth.db exists.
assertNoUnmigratedLegacyDataDir();
// Ensure ~/.friday/local-dispatch-token and ~/.friday/node-token exist on boot.
getOrCreateLocalDispatchToken();
getOrCreateNodeToken();
const nodesModule = createNodesModule({ serverPort: INITIAL_SERVER_PORT });
const syncModule = createSyncModule({
    getSelfPeerId: () => nodesModule.service.getSelfId(),
    getSelfDisplayName: () => nodesModule.service.getSelfDisplayName(),
    getSelfPlatform: () => nodesModule.service.getLocalPlatform(),
    getOnlinePeers: () =>
        nodesModule.service
            .listStoredRemoteNodes()
            .filter((n) => nodesModule.service.isPeerOnline(n.peerId || n.id))
            .map((n) => ({
                peerId: n.peerId || n.id,
                url: n.url,
                token: n.token,
                insecureTls: n.insecureTls,
            })),
});
const agentsModule = createAgentsModule({
    workbenchRoot: WORKBENCH_ROOT,
    nodesService: nodesModule.service,
    syncService: syncModule.service,
});
const tasksModule = createTasksModule(WORKBENCH_ROOT, {
    serverPort: INITIAL_SERVER_PORT,
    resolveProviderSessionId: resolveShellProviderSessionId,
    nodesService: nodesModule.service,
    syncService: syncModule.service,
});
const groupChatModule = createGroupChatModule({
    workbenchRoot: WORKBENCH_ROOT,
    tasksService: tasksModule.service,
    syncService: syncModule.service,
    nodesService: nodesModule.service,
    serverPort: INITIAL_SERVER_PORT,
    resolveProviderSessionId: resolveShellProviderSessionId,
});
const imBridgeModule = createImBridgeModule({
    groupChatService: groupChatModule.service,
    agentsService: agentsModule.service,
    appRoot: APP_ROOT,
});
const quotaModule = createQuotaModule({
    nodesService: nodesModule.service,
    sessionsDeps: {
        shellDependencies: {
            resolveProviderSessionId: resolveShellProviderSessionId,
            resolveCodexSessionIdPrefix: (prefix) => sessionsDb.findCodexSessionByPrefix(prefix)?.provider_session_id ?? null,
        },
    },
    routerOptions: {
        writeAuthMiddleware: (req, res, next) => {
            const authReq = req as typeof req & { isLocalDispatch?: boolean };
            if (authReq.isLocalDispatch) {
                res.status(403).json({
                    ok: false,
                    error: {
                        code: 'QUOTA_RELAY_FORBIDDEN',
                        message: '账号池写操作仅允许已鉴权用户会话或配对节点访问',
                    },
                });
                return;
            }
            void authenticateToken(req, res, next);
        },
    },
});
registerQuotaLaunchEnvProvider((provider) => quotaModule.service.getLaunchEnv(provider));
const headlessPool = createDefaultHeadlessPoolService();
const unregisterHeadlessBridge = registerHeadlessRuntimeBridge(headlessPool);
const listDynamicMountedFolders = () => tasksModule.service.listMountedFolderPaths();
configureFileTreeRuntime({
    getWorkbenchLayout: () => WORKBENCH_LAYOUT,
    listDynamicAllowedRoots: listDynamicMountedFolders,
});
configureGitFileGutterRuntime({
    getWorkbenchLayout: () => WORKBENCH_LAYOUT,
    listDynamicAllowedRoots: listDynamicMountedFolders,
});
const editorSyncModule = createEditorSyncModule({
    workbenchRoot: WORKBENCH_ROOT,
    isLegacyWorkbench: WORKBENCH_LAYOUT.isLegacyWorkbench,
    fridayDataDir: WORKBENCH_LAYOUT.fridayDataDir,
    getExtraAllowedRoots: listDynamicMountedFolders,
});
function wireCrossModuleHooks(modules: {
    nodesModule: ReturnType<typeof createNodesModule>;
    syncModule: ReturnType<typeof createSyncModule>;
    tasksModule: ReturnType<typeof createTasksModule>;
    agentsModule: ReturnType<typeof createAgentsModule>;
    groupChatModule: ReturnType<typeof createGroupChatModule>;
}): void {
    const { nodesModule, syncModule, tasksModule, agentsModule, groupChatModule } = modules;

    // 0ms cross-node proxy write receipt -> apply returned syncOps before HTTP response finishes.
    nodesModule.setOnSyncOpsReceived((ops) => {
        syncModule.service.applySyncOps(ops, { isReplay: false });
    });

    // Guard HTTP probes & proxy errors against falsely marking a peer offline while its `/ws/group-sync` WS is alive.
    nodesModule.service.setLiveSyncConnectionChecker((peerId) =>
        groupChatModule.syncManager.hasAnyLiveConnectionForPeer(peerId),
    );

    // Unpair hard wipe & watermark reset; self node rename propagation.
    nodesModule.service.onNodeUnpaired((peerId) => {
        syncModule.service.purgeUnpairedPeer(peerId);
    });
    nodesModule.service.onSelfNodeUpdated((info) => {
        syncModule.service.publishSelfNodeMetadata(info);
    });

    tasksModule.setEnsureProjectGroupChannel((input) => groupChatModule.service.ensureProjectGroupChannel(input));
    tasksModule.setSyncProjectGroupChannel((input) => groupChatModule.service.syncProjectGroupChannel(input));
    tasksModule.setFindProjectChannelId(
        (projectNodeId, projectId) =>
            groupChatModule.service.repository.findProjectChannel(projectNodeId, projectId)?.id ?? null,
    );
    tasksModule.setSelfPeerIdResolver(() => nodesModule.service.getSelfId());
    tasksModule.setOnProjectMemberNewlyBound((payload) =>
        groupChatModule.coordinator
            .wakeAgentForProjectOnboarding({
                ...payload,
                projectNodeId: nodesModule.service.getSelfId(),
            })
            .then(() => undefined),
    );
    tasksModule.setOnProjectMemberUnbound((payload) =>
        groupChatModule.coordinator
            .wakeAgentForProjectOffboarding({
                ...payload,
                unbindEventId: crypto.randomUUID(),
            })
            .then(() => undefined),
    );

    const recentlyProjectOnboardedAgents = new Map<string, number>();

    agentsModule.setTasksService(tasksModule.service);
    agentsModule.setOnProjectMemberBound(async ({ projectId, agentId, agentName }) => {
        const syncedChannel = await tasksModule.service.syncProjectGroupChat(projectId, {
            onlyIfExists: false,
            announceOnCreate: true,
            systemNotice: `已将 ${agentName} 加入项目群`,
        });
        try {
            const selfPeerId = nodesModule.service.getSelfId();
            const project = await tasksModule.service.readTask(projectId);
            if (project && !project.parentId && project.id !== '_friday' && project.status !== 'archived') {
                const member = project.members?.find((item) => item.agentId === agentId);
                const resolvedChannelId =
                    syncedChannel?.channel?.id
                    ?? groupChatModule.service.repository.findProjectChannel(project.nodeId || selfPeerId, projectId)?.id
                    ?? '';
                if (!resolvedChannelId) return;
                const wakeResult = await groupChatModule.coordinator.wakeAgentForProjectOnboarding({
                    projectNodeId: project.nodeId || selfPeerId,
                    projectId,
                    projectTitle: project.title,
                    projectDir: project.taskDir,
                    repos: project.repos,
                    projectChannelId: resolvedChannelId,
                    agentId,
                    agentNodeId: member?.agentNodeId || selfPeerId,
                    memberRole: member?.memberRole || 'member',
                });
                if (wakeResult.status === 'dispatched' || wakeResult.status === 'queued_busy') {
                    recentlyProjectOnboardedAgents.set(agentId, Date.now());
                }
            }
        } catch (error) {
            console.warn('[WARN] Agent creation project onboarding wakeup failed:', error);
        }
    });
    agentsModule.setOnAgentCreated(async (createdAgent, { boundProjectIds }) => {
        const recentOnboardedAt = recentlyProjectOnboardedAgents.get(createdAgent.id);
        if (recentOnboardedAt !== undefined) {
            recentlyProjectOnboardedAgents.delete(createdAgent.id);
            if (Date.now() - recentOnboardedAt < 30_000) {
                return;
            }
        }
        const availableProviders = await agentsModule.service.listAvailableProviders();
        bootstrapNewAgentSession({
            agent: createdAgent,
            boundProjectIds,
            agentsRepository: agentsModule.repository,
            broadcast: (payload) => broadcastToConnectedClients(JSON.stringify(payload)),
            isProviderInstalled: (provider) =>
                availableProviders.providers.some((item) => item.id === provider && item.installed),
            dispatchPty: (input) =>
                dispatchManagedPtySession(input, {
                    resolveProviderSessionId: resolveShellProviderSessionId,
                }),
            onSessionPersisted: ({ agent: updated }) => {
                const fresh = agentsModule.service.readAgent(updated.id);
                if (fresh) {
                    agentsModule.service.emitAgentUpsertSyncOp(fresh);
                }
            },
        });
    });

    // When a remote peer archives or deletes an agent via sync_ops (both live_op AND sync_batch),
    // clean up any local borrowed project memberships so offline catch-up stays consistent.
    syncModule.service.onOpsApplied((ops) => {
        const selfPeerId = nodesModule.service.getSelfId();
        for (const op of ops) {
            if (op.originPeerId === selfPeerId) continue;
            if (op.domain !== 'agent') continue;
            const isDelete = op.opType === 'delete';
            const isArchived =
                op.opType === 'upsert'
                && typeof op.payload === 'object'
                && op.payload !== null
                && (op.payload as Record<string, unknown>).status === 'archived';
            if (!isDelete && !isArchived) continue;
            const payloadObj = typeof op.payload === 'object' && op.payload !== null
                ? (op.payload as Record<string, unknown>)
                : {};
            const agentId = typeof payloadObj.agentId === 'string' && payloadObj.agentId.trim()
                ? payloadObj.agentId.trim()
                : (op.entityKey.includes(':') ? op.entityKey.slice(op.entityKey.indexOf(':') + 1) : op.entityKey);
            const agentName = typeof payloadObj.name === 'string' ? payloadObj.name : undefined;
            void tasksModule.service
                .unbindRemoteAgentFromAllProjects([op.originPeerId], agentId, agentName)
                .catch((error: unknown) => {
                    console.warn('[WARN] Failed to clean up borrowed memberships for archived/deleted remote agent:', error);
                });
        }
    });

    // Real-time node status & configuration push over `/ws/group` and `/ws`.
    nodesModule.service.onNodeStatusChanged((event) => {
        const payload = {
            type: 'nodes_updated',
            nodeId: event.nodeId,
            status: event.status,
        };
        groupChatModule.service.broadcastNodesUpdated({
            nodeId: event.nodeId,
            status: event.status,
        });
        broadcastToConnectedClients(JSON.stringify(payload));
        if (event.status === 'online') {
            syncModule.service.triggerMissingBlobPull();
        }
    });
    nodesModule.service.onNodesChanged(() => {
        groupChatModule.service.broadcastNodesUpdated();
        broadcastToConnectedClients(JSON.stringify({ type: 'nodes_updated' }));
    });
    nodesModule.service.onPeerHandshake((node) => {
        groupChatModule.syncManager.nudgeOutboundReconnect(node.peerId || node.id);
    });
}

registerHandoffDigestExtractor(createAdapterHandoffDigestExtractor());
wireCrossModuleHooks({ nodesModule, syncModule, tasksModule, agentsModule, groupChatModule });
const agentExpWatcher = createAgentExpEventWatcher({
    syncAgentExpBySession: agentsModule.service.syncAgentExpBySession,
    syncAgentExpById: agentsModule.service.syncAgentExpById,
    publishProgression: (event) => {
        const updatedAgent = agentsModule.service.readAgent(event.agentId);
        if (updatedAgent) {
            agentsModule.service.emitAgentUpsertSyncOp(updatedAgent);
        }
    },
    onGroupMessageCreated: groupChatModule.service.onMessageCreated,
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
const server = http.createServer(app);
const gitRoutes = createGitModule();

// Single WebSocket server that handles broadcast updates, shell, file-tree, and group-chat paths.
const wss = createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
        authenticateNodeToken: authenticateNodeWebSocket,
    },
    shell: {
        resolveCodexSessionIdPrefix: (prefix) => sessionsDb.findCodexSessionByPrefix(prefix)?.provider_session_id ?? null,
        resolveProviderSessionId: resolveShellProviderSessionId,
    },
    editorSync: editorSyncModule.handleWebSocketConnection,
    nodeShellProxy: nodesModule.handleShellProxy,
    nodeWsProxy: nodesModule.handleWsProxy,
    groupChat: groupChatModule.handleWebSocketConnection,
    groupChatSync: groupChatModule.handleSyncConnection,
});

app.use(cors(createStrictCorsOptionsDelegate()));

function createBodyParsers(limit: string) {
    return [
        express.json({
            limit,
            type: (req) => {
                // Skip multipart/form-data requests (for file uploads like images)
                const contentType = req.headers['content-type'] || '';
                if (contentType.includes('multipart/form-data')) {
                    return false;
                }
                return contentType.includes('json');
            }
        }),
        express.urlencoded({ limit, extended: true }),
    ];
}

// Bodies are parsed only after a route's auth check, so an unauthenticated
// client cannot make the server buffer and parse a 50 MB payload. Routes that
// check credentials themselves get a small cap instead.
const parseAuthenticatedBody = createBodyParsers('50mb');
const parsePublicBody = createBodyParsers('1mb');

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION
    });
});

// Loopback actor-authenticated HTTP API for `friday` CLI (`chat` / `task` / `agent`; zero deletion routes)
const actorApiRouter = createActorApiRouter({
    groupChatService: groupChatModule.service,
    tasksService: tasksModule.service,
    agentsService: agentsModule.service,
});
app.use('/actor', actorApiRouter);

// Streamable HTTP MCP endpoints for FRIDAY agent group chat, task ledger & agents (transitional fallback)
app.use('/mcp/group', groupChatModule.mcpRouter);
app.use('/mcp/tasks', tasksModule.mcpRouter);
app.use('/mcp/agents', agentsModule.mcpRouter);

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Agent group chat REST API & SSE desktop notification stream
app.use('/api/group', groupChatModule.router);

// Local-First v3.0.0 Sync Engine API (changes catch-up, watermarks, SHA-256 content-addressed blobs)
app.use('/api/sync', authenticateTokenOrLocalDispatch, syncModule.router);

// FRIDAY <-> External IM (Feishu) bidirectional bridge REST API (protected)
app.use('/api/im/feishu', authenticateTokenOrLocalDispatch, parseAuthenticatedBody, imBridgeModule.router);

// Authentication routes (public)
app.use('/api/auth', parsePublicBody, authRoutes);

// Hub multi-node HTTP reverse proxy (mounted BEFORE body parsers so JSON/multipart bodies stream untouched)
app.use('/api/nodes/:nodeId/proxy', authenticateTokenOrLocalDispatch, nodesModule.proxyRouter);

// Hub multi-node management routes (JWT or loopback X-Dispatch-Token)
app.use('/api/nodes', authenticateTokenOrLocalDispatch, parseAuthenticatedBody, nodesModule.router);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, parseAuthenticatedBody, fileTreeRoutes);

// Neovim / Vim bidirectional editor-sync API Routes (protected; proxied for remote nodes via /api/nodes/:nodeId/proxy)
app.use('/api/editor-sync', authenticateToken, parseAuthenticatedBody, editorSyncModule.router);

// Managed PTY task dispatch & status routes (JWT or loopback X-Dispatch-Token)
app.use('/api/tasks/:taskId/dispatch', authenticateTokenOrLocalDispatch, parseAuthenticatedBody, tasksModule.dispatchRouter);

// Workbench Tasks & Kanban API Routes (protected)
app.use('/api/tasks', authenticateToken, parseAuthenticatedBody, tasksModule.router);

// FRIDAY 2.0 Persistent Agents API Routes (JWT, X-Node-Token, or loopback dispatch token)
app.use('/api/agents', authenticateTokenOrLocalDispatch, parseAuthenticatedBody, agentsModule.router);

// Coding Agent Quota & Account Pool API Routes (GET: JWT/X-Node-Token/loopback dispatch; writes: strict JWT/X-Node-Token)
app.use('/api/quota', authenticateTokenOrLocalDispatch, parsePublicBody, quotaModule.router);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, parseAuthenticatedBody, projectModuleRoutes);

// Chat attachment upload/serving (protected, defaults to ~/.friday/assets)
app.use('/api/assets', authenticateToken, parseAuthenticatedBody, assetsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, parseAuthenticatedBody, gitRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, parseAuthenticatedBody, userRoutes);

// Unified provider routes (protected)
app.use('/api/providers', authenticateToken, parseAuthenticatedBody, providerRoutes);

// Unknown /api/* routes must return structured 404 JSON instead of falling through to SPA index.html.
app.use('/api', (req, res) => {
    res.status(404).json({
        error: 'API endpoint not found',
        code: 'API_NOT_FOUND',
        method: req.method,
        path: req.originalUrl,
    });
});

// Serve static public assets
app.use(express.static(path.join(APP_ROOT, 'public')));

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the assets subdirectory of the FRIDAY data directory (default ~/.friday/assets).

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  // body-parser rejects oversized or malformed bodies with a client-safe http-error.
  if (
    typeof err === 'object' && err !== null
    && 'expose' in err && err.expose === true
    && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500
    && 'type' in err && typeof err.type === 'string'
  ) {
    return res.status(err.status).json({
      success: false,
      error: {
        code: err.type === 'entity.too.large' ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST_BODY',
        message: err.type === 'entity.too.large' ? 'Request body is too large' : 'Request body could not be parsed',
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

const SERVER_PORT = INITIAL_SERVER_PORT;
const HOST = process.env.HOST || '127.0.0.1';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(resolveFridayDataDir(), 'local-server.json');

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true, mode: 0o700 });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();

        // Idempotent one-shot v2.10 -> v3.0.0 migration runs BEFORE nodesModule writes `nodes.json`
        // so legacy `oldNodeId -> peerId` mappings are preserved and normalized cleanly once.
        const v3Migration = migrateV210ToV300({
            db: getConnection(),
            nodesFilePath: nodesModule.service.getNodesFilePath(),
            selfPeerId: process.env.FRIDAY_SELF_NODE_ID?.trim() || undefined,
            selfPlatform: nodesModule.service.getLocalPlatform(),
        });
        setDefaultLocalPeerId(nodesModule.service.getSelfId());
        if (!v3Migration.alreadyMigrated) {
            console.log(
                `${terminalTextStyles.info('[INFO]')} Completed v2.10 -> v3.0.0 migration (rewrote ${v3Migration.rewrittenMessages} messages, merged ${v3Migration.mergedDmChannels} DM channels, migrated ${v3Migration.migratedProjectChannels} project channels, seeded ${v3Migration.seededMessages} historical messages)`,
            );
        }
        syncModule.service.publishSelfNodeMetadata();

        // Ensure pinned _friday files exist, migrate legacy task.yaml/README.md tasks into SQLite,
        // and backfill per-task AGENTS.md without overwriting any existing files.
        const { fridayBootstrap, migration } = await tasksModule.initialize();
        if (fridayBootstrap.createdFiles.length > 0) {
            console.log(
                `${terminalTextStyles.info('[INFO]')} Bootstrapped _friday files (${fridayBootstrap.createdFiles.join(', ')}) in ${fridayBootstrap.fridayDir}`,
            );
        }
        if (migration.importedTaskIds.length > 0) {
            console.log(
                `${terminalTextStyles.info('[INFO]')} Migrated ${migration.importedTaskIds.length} workbench task(s) into SQLite: ${migration.importedTaskIds.join(', ')}`,
            );
        }
        if (migration.backfilledAgentsTaskIds.length > 0) {
            console.log(
                `${terminalTextStyles.info('[INFO]')} Backfilled AGENTS.md for ${migration.backfilledAgentsTaskIds.length} active task(s)`,
            );
        }

        // Ensure a default local coordinator exists on fresh/zero-agent nodes without scanning legacy workbench_task_sessions.
        const coordinatorBootstrap = await agentsModule.ensureStartupCoordinator();
        if (coordinatorBootstrap.createdAgentIds.length > 0) {
            console.log(
                `${terminalTextStyles.info('[INFO]')} Bootstrapped default local coordinator: ${coordinatorBootstrap.createdAgentIds.join(', ')}`,
            );
        }

        // Idempotently backfill dedicated project group chats for all existing active projects that already have members.
        const projectGroupBackfill = await tasksModule.backfillActiveProjectGroupChats();
        if (projectGroupBackfill.createdChannels.length > 0) {
            console.log(
                `${terminalTextStyles.info('[INFO]')} Backfilled ${projectGroupBackfill.createdChannels.length} active project group chat(s): ${projectGroupBackfill.createdChannels.join(', ')}`,
            );
        }

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        server.listen(SERVER_PORT, HOST, async () => {
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('FRIDAY Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "friday status" for full configuration details`);
            console.log('');

            // Start watching the projects folder for session changes (tasks now live in SQLite)
            await initializeSessionsWatcher();
            if (isLegacyMcpRegistrationEnabled(process.env)) {
                const mcpRegistrationOutcomes = groupChatModule.registerLocalMcpClients();
                const updatedMcpEntries = mcpRegistrationOutcomes
                    .filter((outcome) => outcome.status === 'updated')
                    .map((outcome) => `${outcome.serverName ?? 'friday-group'}@${outcome.client}`);
                if (updatedMcpEntries.length > 0) {
                    console.log(
                        `${terminalTextStyles.info('[INFO]')} Registered legacy workbench MCPs (${FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV}=1): ${updatedMcpEntries.join(', ')}`,
                    );
                }
            } else {
                const managedDataDir = WORKBENCH_LAYOUT.fridayDataDir || resolveFridayDataDir();
                const extraClaudeConfigPaths = listManagedAccountDirs('claude', { dataDir: managedDataDir })
                    .map((dir) => path.join(dir, '.claude.json'));
                const extraCodexConfigPaths = listManagedAccountDirs('codex', { dataDir: managedDataDir })
                    .map((dir) => path.join(dir, 'config.toml'));
                const cleanupOutcomes = groupChatModule.cleanupLegacyLocalMcpClients({
                    extraClaudeConfigPaths,
                    extraCodexConfigPaths,
                });
                const cleanedEntries = cleanupOutcomes
                    .filter((outcome) => outcome.status === 'updated' && outcome.removed.length > 0)
                    .map((outcome) => `${outcome.client}(${outcome.removed.join(',')})`);
                if (cleanedEntries.length > 0) {
                    console.log(
                        `${terminalTextStyles.info('[INFO]')} Cleaned residual legacy host MCP entries: ${cleanedEntries.join('; ')}`,
                    );
                }
            }
            groupChatModule.start();
            agentExpWatcher.start();
            nodesModule.start();
            void imBridgeModule.startIfEnabled().catch((error) => {
                console.warn('[WARN] Failed to start IM bridge on boot:', getErrorMessage(error));
            });
        });

        // Clean up runtime resources on shutdown (idempotent & re-entry safe, bounded <1s for SIGTERM)
        const awaitBounded = async (work: Promise<unknown>, timeoutMs: number): Promise<void> => {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, timeoutMs);
                timer.unref?.();
                work.then(
                    () => {
                        clearTimeout(timer);
                        resolve();
                    },
                    (err) => {
                        clearTimeout(timer);
                        console.error('[Shutdown] Cleanup step failed:', getErrorMessage(err));
                        resolve();
                    },
                );
            });
        };
        let shutdownPromise: Promise<void> | null = null;
        const shutdownRuntimeServices = async () => {
            if (shutdownPromise) {
                return shutdownPromise;
            }
            shutdownPromise = (async () => {
                try {
                    await awaitBounded(imBridgeModule.stop(), 400);
                } catch (err) {
                    console.error('[ImBridge] Error stopping IM bridge during shutdown:', getErrorMessage(err));
                }
                try {
                    nodesModule.stop();
                } catch (err) {
                    console.error('[Nodes] Error stopping LAN discovery during shutdown:', getErrorMessage(err));
                }
                try {
                    agentExpWatcher.stop();
                } catch (err) {
                    console.error('[Agents] Error stopping EXP event watcher during shutdown:', getErrorMessage(err));
                }
                try {
                    groupChatModule.stop();
                } catch (err) {
                    console.error('[GroupChat] Error stopping coordinator during shutdown:', getErrorMessage(err));
                }
                try {
                    await awaitBounded(closeSessionsWatcher(), 300);
                } catch (err) {
                    console.error('[SessionsWatcher] Error closing sessions watcher during shutdown:', getErrorMessage(err));
                }
                try {
                    quotaModule.service.dispose();
                } catch {
                    // Best-effort listener cleanup.
                }
                try {
                    editorSyncModule.dispose();
                } catch {
                    // Best-effort editor-sync bridge cleanup.
                }
                try {
                    unregisterHeadlessBridge();
                } catch (err) {
                    console.error('[Headless] Error unregistering headless bridge during shutdown:', getErrorMessage(err));
                }
                try {
                    shutdownManagedPtys();
                } catch (err) {
                    console.error('[ShellPTY] Error shutting down managed PTYs during shutdown:', getErrorMessage(err));
                }
                try {
                    await awaitBounded(headlessPool.shutdownAll(), 2_500);
                } catch (err) {
                    console.error('[Headless] Error shutting down headless runners during shutdown:', getErrorMessage(err));
                }
                try {
                    for (const client of wss.clients) {
                        try {
                            client.terminate();
                        } catch {
                            // Best-effort WebSocket client termination before closing server.
                        }
                    }
                    await new Promise<void>((resolve) => {
                        const timer = setTimeout(resolve, 500);
                        timer.unref?.();
                        wss.close(() => {
                            clearTimeout(timer);
                            resolve();
                        });
                    });
                } catch (err) {
                    console.error('[WebSocket] Error closing WebSocket server during shutdown:', getErrorMessage(err));
                }
                try {
                    await new Promise<void>((resolve) => {
                        const timer = setTimeout(resolve, 800);
                        timer.unref?.();
                        server.closeIdleConnections?.();
                        server.closeAllConnections?.();
                        server.close(() => {
                            clearTimeout(timer);
                            resolve();
                        });
                    });
                } catch (err) {
                    console.error('[HTTP] Error closing HTTP server during shutdown:', getErrorMessage(err));
                }
                try {
                    closeConnection();
                } catch (err) {
                    console.error('[Database] Error closing SQLite connection during shutdown:', getErrorMessage(err));
                }
                try {
                    await awaitBounded(removeLocalServerMarker(), 200);
                } catch (err) {
                    console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
                }
                process.exit(0);
            })();
            return shutdownPromise;
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
