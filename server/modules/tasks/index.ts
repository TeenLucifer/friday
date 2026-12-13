import type { NodesService } from '@/modules/nodes/index.js';
import type { SyncService } from '@/modules/sync/index.js';
import { createTasksDispatchRouter } from '@/modules/tasks/tasks.dispatch.js';
import {
  escapePbtxtString,
  syncNativeSessionTitle,
  updatePbtxtTitle,
} from '@/modules/tasks/native-session-title.service.js';
import {
  createTasksMcpRouter,
  createTasksMcpServer,
} from '@/modules/tasks/tasks.mcp.js';
import {
  createTasksRouter,
  type EnsureProjectGroupChannelHandler,
  type ProjectGroupChannelMemberPayload,
  type TasksRouterOptions,
} from '@/modules/tasks/tasks.routes.js';
import {
  buildFridayAgentsTemplate,
  buildFridayMemoryTemplate,
  buildTaskAgentsTemplate,
  createTasksService,
  ensureFridayBootstrap,
  normalizeProjectAvatar,
  normalizeRepos,
  PINNED_FRIDAY_TASK_ID,
  type OnProjectMemberNewlyBoundFn,
  type OnProjectMemberNewlyBoundPayload,
  type OnProjectMemberUnboundFn,
  type OnProjectMemberUnboundPayload,
  type SyncProjectGroupChannelFn,
} from '@/modules/tasks/tasks.service.js';

export {
  buildFridayAgentsTemplate,
  buildFridayMemoryTemplate,
  buildTaskAgentsTemplate,
  createTasksMcpRouter,
  createTasksMcpServer,
  createTasksService,
  ensureFridayBootstrap,
  escapePbtxtString,
  normalizeProjectAvatar,
  normalizeRepos,
  PINNED_FRIDAY_TASK_ID,
  syncNativeSessionTitle,
  updatePbtxtTitle,
};

export type {
  NativeSessionTitleSyncResult,
  SyncNativeSessionTitleInput,
  SyncNativeSessionTitleOptions,
} from '@/modules/tasks/native-session-title.service.js';

export type {
  EnsureProjectGroupChannelHandler,
  ProjectGroupChannelMemberPayload,
  TasksRouterOptions,
};

export type {
  BackfillActiveProjectGroupChatsResult,
  CloseTaskResult,
  CreateTaskInput,
  EnsureProjectGroupChannelFn,
  FridayBootstrapOptions,
  FridayBootstrapResult,
  LegacyTasksMigrationResult,
  ListTasksQueryOptions,
  OnProjectMemberNewlyBoundFn,
  OnProjectMemberNewlyBoundPayload,
  OnProjectMemberUnboundFn,
  OnProjectMemberUnboundPayload,
  ProjectGroupChannelMemberInput,
  RenameTaskSessionResult,
  SyncProjectGroupChannelFn,
  TaskArtifact,
  TaskChecklistItem,
  TaskFileItem,
  TaskMemberBindingInput,
  TaskPriority,
  TaskSessionBinding,
  TasksService,
  TaskStatus,
  UpdateTaskInput,
  WorkbenchRepoInfo,
  WorkbenchTaskRecord,
} from '@/modules/tasks/tasks.service.js';

/** Composition root factory used by server/index.ts to mount `/api/tasks`, `/mcp/tasks`, and migrate legacy tasks. */
export function createTasksModule(
  workbenchRoot: string,
  options?: {
    serverPort?: number;
    nodesService?: Pick<NodesService, 'listStoredRemoteNodes' | 'getSelfId'>
      & Partial<Pick<NodesService, 'isPeerOnline' | 'getSelfDisplayName'>>;
    syncService?: SyncService;
    resolveProviderSessionId?: (sessionId: string, provider: string) => string | null | undefined;
  },
) {
  let ensureProjectGroupChannelHandler: EnsureProjectGroupChannelHandler | null = null;
  let syncProjectGroupChannelHandler: SyncProjectGroupChannelFn | null = null;
  let onProjectMemberUnboundHandler: OnProjectMemberUnboundFn | null = null;
  let onProjectMemberNewlyBoundHandler: OnProjectMemberNewlyBoundFn | null = null;
  let onTasksMutatedHandler: ((event: { taskId?: string }) => void) | null = null;
  let findProjectChannelIdHandler: ((projectNodeId: string, projectId: string) => string | null) | null = null;
  let selfRemoteNodeIdResolver: (() => string | null | undefined) | null = null;
  let selfPeerIdResolver: (() => string | null | undefined) | null = null;
  let selfNodeAliasesResolver: (() => ReadonlySet<string> | ReadonlyArray<string> | null | undefined) | null = null;
  const service = createTasksService({
    workbenchRoot,
    serverPort: options?.serverPort,
    nodesService: options?.nodesService,
    syncService: options?.syncService,
    getEnsureProjectGroupChannel: () => ensureProjectGroupChannelHandler,
    getSyncProjectGroupChannel: () => syncProjectGroupChannelHandler,
    getOnProjectMemberUnbound: () => onProjectMemberUnboundHandler,
    getOnProjectMemberNewlyBound: () => onProjectMemberNewlyBoundHandler,
    getOnTasksMutated: () => onTasksMutatedHandler,
    getFindProjectChannelId: () => findProjectChannelIdHandler,
    getSelfRemoteNodeId: () => selfRemoteNodeIdResolver?.() ?? null,
    getSelfPeerId: () => selfPeerIdResolver?.() ?? null,
    getSelfNodeAliases: () => selfNodeAliasesResolver?.() ?? null,
  });
  const router = createTasksRouter(service, {
    getEnsureProjectGroupChannel: () => ensureProjectGroupChannelHandler,
  });
  const mcpRouter = createTasksMcpRouter(service);
  const dispatchRouter = createTasksDispatchRouter();

  return {
    service,
    router,
    mcpRouter,
    dispatchRouter,
    setEnsureProjectGroupChannel: (handler: EnsureProjectGroupChannelHandler | null) => {
      ensureProjectGroupChannelHandler = handler;
    },
    setSyncProjectGroupChannel: (handler: SyncProjectGroupChannelFn | null) => {
      syncProjectGroupChannelHandler = handler;
    },
    setOnProjectMemberUnbound: (handler: OnProjectMemberUnboundFn | null) => {
      onProjectMemberUnboundHandler = handler;
    },
    setOnProjectMemberNewlyBound: (handler: OnProjectMemberNewlyBoundFn | null) => {
      onProjectMemberNewlyBoundHandler = handler;
    },
    setOnTasksMutated: (handler: ((event: { taskId?: string }) => void) | null) => {
      onTasksMutatedHandler = handler;
    },
    setFindProjectChannelId: (handler: ((projectNodeId: string, projectId: string) => string | null) | null) => {
      findProjectChannelIdHandler = handler;
    },
    setSelfRemoteNodeIdResolver: (resolver: (() => string | null | undefined) | null) => {
      selfRemoteNodeIdResolver = resolver;
    },
    setSelfPeerIdResolver: (resolver: (() => string | null | undefined) | null) => {
      selfPeerIdResolver = resolver;
    },
    setSelfNodeAliasesResolver: (
      resolver: (() => ReadonlySet<string> | ReadonlyArray<string> | null | undefined) | null,
    ) => {
      selfNodeAliasesResolver = resolver;
    },
    ensureFridayBootstrap: () => service.ensureFridayBootstrap(),
    migrateLegacyTasksToDatabase: () => service.migrateLegacyTasksToDatabase(),
    backfillTaskAgentsMd: () => service.backfillTaskAgentsMd(),
    backfillActiveProjectGroupChats: () => service.backfillActiveProjectGroupChats(),
    initialize: async () => {
      const fridayBootstrap = await service.ensureFridayBootstrap();
      const migration = await service.migrateLegacyTasksToDatabase();
      return { fridayBootstrap, migration };
    },
  };
}
