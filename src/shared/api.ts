import {
  expireAuthSession,
  getStoredAuthToken,
  storeAuthToken,
} from '@/shared/authToken';
import { normalizePathKey, normalizePeerId, withNodeApiPrefix } from '@/shared/nodeRouting';
import { IS_PLATFORM } from '@/shared/utils';
import type {
  FeishuBridgeConfigPatch,
  FeishuBridgeTestPayload,
  GitStatusResponse,
  QuotaChange,
  QuotaOfficialLoginPasteRequest,
  QuotaOfficialLoginStartRequest,
  QuotaPoolProviderId,
  QuotaProviderId,
  QuotaRefreshAccountRequest,
} from '@/shared/types';

// Headers are a plain record rather than the full `HeadersInit` union so the
// defaults below can be merged with a caller's headers by spreading.
export type ApiRequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>;
};

// Utility function for authenticated API calls
export const authenticatedFetch = (
  url: string,
  options: ApiRequestOptions = {},
): Promise<Response> => {
  const token = getStoredAuthToken();

  const defaultHeaders: Record<string, string> = {};

  // Only set Content-Type for non-FormData requests
  if (!(options.body instanceof FormData)) {
    defaultHeaders['Content-Type'] = 'application/json';
  }

  if (!IS_PLATFORM && token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  return fetch(url, {
    ...options,
    cache: 'no-store',
    headers: {
      ...defaultHeaders,
      ...options.headers,
    },
  }).then((response) => {
    const refreshedToken = response.headers.get('X-Refreshed-Token');
    if (refreshedToken) {
      storeAuthToken(refreshedToken);
    }
    if (response.status === 401 && response.headers.get('X-Auth-Error')) {
      expireAuthSession();
    }
    return response;
  });
};

// ─── Request helpers ────────────────────────────────────────────────────────

type QueryValue = string | number | boolean | null | undefined;

const query = (params: Record<string, QueryValue>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '' || value === false) {
      continue;
    }
    search.set(key, String(value));
  }
  const serialized = search.toString();
  return serialized ? `?${serialized}` : '';
};

export class ApiRequestError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  readonly status: number;

  constructor(message: string, options: { code?: string; details?: unknown; status: number }) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = options.code;
    this.details = options.details;
    this.status = options.status;
  }
}

export async function readApiJson<T>(response: Response): Promise<T> {
  const data = await response.json();
  if (!response.ok || data.success === false) {
    const raw = data.error ?? data.details;
    const payload = raw && typeof raw === 'object' ? raw : {};
    const topMessage = typeof data.message === 'string' && data.message.trim() ? data.message.trim() : '';
    const message = (typeof raw === 'string' ? raw : payload?.message) || topMessage || data.details || `Request failed (${response.status})`;
    const code =
      typeof payload?.code === 'string'
        ? payload.code
        : typeof data.code === 'string'
          ? data.code
          : undefined;
    throw new ApiRequestError(message, {
      code,
      details: payload?.details ?? data.details,
      status: response.status,
    });
  }
  return data as T;
}

export function readApiErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const { error, message } = body as { error?: unknown; message?: unknown };
  const candidates = [
    error && typeof error === 'object' ? (error as { message?: unknown }).message : error,
    message,
  ];
  const readable = candidates.find(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '',
  );
  return readable ?? null;
}

type FetchImpl = (url: string, options?: ApiRequestOptions) => Promise<Response>;

const fileContentPath = (projectId: string, filePath: string, nodeId?: string) =>
  withNodeApiPrefix(
    `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/content${query({ path: filePath })}`,
    nodeId,
  );

// Bind reads and writes to the same explicit machine, including on the local route.
function quotaOptions(nodeId: string, options?: ApiRequestOptions): ApiRequestOptions {
  if (!nodeId.trim()) throw new Error('请选择机器');
  return { ...options, redirect: 'error', headers: { ...options?.headers, 'X-Friday-Target-Node': nodeId } };
}

// ─── API endpoints ──────────────────────────────────────────────────────────

export function createApi(fetchFn: FetchImpl = authenticatedFetch) {
  const get = (url: string, options: ApiRequestOptions = {}) => fetchFn(url, options);
  const withBody =
    (method: string) =>
      (url: string, body?: unknown, options: ApiRequestOptions = {}) =>
        fetchFn(url, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          ...options,
        });
  const post = withBody('POST');
  const put = withBody('PUT');
  const patch = withBody('PATCH');
  const del = withBody('DELETE');

  return {
  auth: {
    status: () => fetch('/api/auth/status', { cache: 'no-store' }),
    tokenLogin: (token: string) =>
      fetch('/api/auth/token-login', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }),
    refresh: () => post('/api/auth/refresh'),
    user: () => get('/api/auth/user'),
  },

  projects: (nodeId?: string) => get(withNodeApiPrefix('/api/projects', nodeId)),
  projectSessions: (
    projectId: string,
    { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {},
    options: ApiRequestOptions = {},
  ) =>
    get(
      `/api/projects/${encodeURIComponent(projectId)}/sessions${query({ limit, offset })}`,
      options,
    ),
  searchConversationsUrl: (searchQuery: string, limit = 50) =>
    `/api/providers/search/sessions${query({
      q: searchQuery,
      limit,
      token: getStoredAuthToken(),
    })}`,

  // Session endpoints
  deleteSession: (sessionId: string, hardDelete = false) =>
    del(`/api/providers/sessions/${sessionId}${query({ force: hardDelete })}`),
  sessionDetails: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}`),
  runningSessions: (nodeId?: string) => get(withNodeApiPrefix('/api/providers/sessions/running', nodeId)),
  renameSession: (sessionId: string, summary: string) =>
    put(`/api/providers/sessions/${sessionId}`, { summary }),

  // Workspace file tree
  readFile: (projectId: string, filePath: string, nodeId?: string) =>
    get(withNodeApiPrefix(`/api/file-tree/projects/${encodeURIComponent(projectId)}/file${query({ filePath })}`, nodeId)),
  readFileBlob: (projectId: string, filePath: string, options: ApiRequestOptions = {}, nodeId?: string) =>
    get(fileContentPath(projectId, filePath, nodeId), options),
  saveFile: (projectId: string, filePath: string, content: string, nodeId?: string) =>
    put(withNodeApiPrefix(`/api/file-tree/projects/${encodeURIComponent(projectId)}/file`, nodeId), { filePath, content }),
  getFiles: (projectId: string, options: ApiRequestOptions = {}, nodeId?: string) =>
    get(withNodeApiPrefix(`/api/file-tree/projects/${encodeURIComponent(projectId)}/files${query({ respectGitignore: true })}`, nodeId), options),

  // File operations
  createFile: (
    projectId: string,
    { path, type, name }: { path: string; type: string; name: string },
    nodeId?: string,
  ) => post(withNodeApiPrefix(`/api/file-tree/projects/${encodeURIComponent(projectId)}/files/create`, nodeId), { path, type, name }),

  renameFile: (
    projectId: string,
    { oldPath, newName }: { oldPath: string; newName: string },
    nodeId?: string,
  ) => put(withNodeApiPrefix(`/api/file-tree/projects/${encodeURIComponent(projectId)}/files/rename`, nodeId), { oldPath, newName }),

  deleteFile: (
    projectId: string,
    { path, type }: { path: string; type: string },
    nodeId?: string,
  ) => del(withNodeApiPrefix(`/api/file-tree/projects/${encodeURIComponent(projectId)}/files`, nodeId), { path, type }),

  uploadFilesUrl: (projectId: string, nodeId?: string) =>
    withNodeApiPrefix(`/api/file-tree/projects/${encodeURIComponent(projectId)}/files/upload`, nodeId),

  browseFilesystem: (dirPath: string | null = null, includeFiles = false, nodeId?: string) =>
    get(withNodeApiPrefix(`/api/file-tree/browse-filesystem${query({ path: dirPath, includeFiles: includeFiles || undefined })}`, nodeId)),

  fileWatchWebSocketUrl: () => {
    const token = getStoredAuthToken();
    if (!IS_PLATFORM && !token) return null;
    const url = new URL('/file-tree', window.location.href);
    url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (!IS_PLATFORM && token) url.searchParams.set('token', token);
    return url.toString();
  },

  createFolder: (folderPath: string, nodeId?: string) =>
    post(withNodeApiPrefix('/api/file-tree/create-folder', nodeId), { path: folderPath }),

  fileTree: {
    revealInFileManager: (
      payload: { path: string; type: 'file' | 'directory'; projectId?: string },
      nodeId?: string,
    ) => post(withNodeApiPrefix('/api/file-tree/reveal', nodeId), payload),
    getHtmlPreviewUrl: (projectId: string, filePath: string, nodeId?: string) =>
      withNodeApiPrefix(
        `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/html-preview${query({
          path: filePath,
          token: IS_PLATFORM ? undefined : (getStoredAuthToken() || undefined),
        })}`,
        nodeId,
      ),
  },

  // Git endpoints
  git: {
    status: (projectId: string, options: ApiRequestOptions = {}, path?: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/git/status${query({ project: projectId, path })}`, nodeId), options),
    fileWithDiff: (projectId: string, filePath: string, path?: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/git/file-with-diff${query({ project: projectId, file: filePath, path })}`, nodeId)),
    fileGutter: (filePath: string, nodeId?: string, options: ApiRequestOptions = {}) =>
      get(withNodeApiPrefix(`/api/git/file-gutter${query({ path: filePath })}`, nodeId), options),
    branches: (projectId: string, options: ApiRequestOptions = {}, path?: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/git/branches${query({ project: projectId, path })}`, nodeId), options),
    commits: (
      projectId: string,
      { limit }: { limit?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(`/api/git/commits${query({ project: projectId, limit })}`, options),
    checkout: (projectId: string, branch: string, path?: string, nodeId?: string) =>
      post(withNodeApiPrefix('/api/git/checkout', nodeId), path ? { project: projectId, branch, path } : { project: projectId, branch }),
    fetch: (projectId: string) => post('/api/git/fetch', { project: projectId }),
    pull: (projectId: string) => post('/api/git/pull', { project: projectId }),
    push: (projectId: string) => post('/api/git/push', { project: projectId }),
  },

  worktrees: {
    list: (projectId: string) => get(`/api/worktrees${query({ project: projectId })}`),
  },

  // Hub media store (terminal & group chat images)
  assets: {
    uploadImages: (formData: FormData, nodeId?: string) =>
      fetchFn(withNodeApiPrefix('/api/assets/images', nodeId), { method: 'POST', body: formData }),
    image: (filename: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/images/${encodeURIComponent(filename)}`, options),
  },

  // User preferences & onboarding status
  user: {
    onboardingStatus: () => get('/api/user/onboarding-status'),
    preferences: () => get('/api/user/preferences'),
    savePreferences: (updates: Record<string, unknown>) =>
      patch('/api/user/preferences', updates),
  },

  sync: {
    getChanges: (sinceSeq = 0, limit?: number) =>
      get(`/api/sync/changes${query({ sinceSeq, limit })}`),
    getWatermarks: () => get('/api/sync/watermarks'),
    getBlobUrl: (sha256: string) =>
      `/api/sync/blobs/${encodeURIComponent(sha256.trim().toLowerCase())}`,
  },

  tasks: {
    get: (taskId: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}`, nodeId)),
    list: (
      options?: {
        scope?: 'all' | 'local';
        nodeId?: string;
        includeArchived?: boolean;
        status?: string;
        parentId?: string;
        assigneeAgentId?: string;
        assigneeNodeId?: string;
        query?: string;
      },
    ) =>
      get(
        `/api/tasks${query({
          scope: options?.scope,
          nodeId: options?.nodeId,
          ...(options?.includeArchived ? { includeArchived: '1' } : {}),
          status: options?.status,
          parentId: options?.parentId,
          assigneeAgentId: options?.assigneeAgentId,
          assigneeNodeId: options?.assigneeNodeId,
          query: options?.query,
        })}`,
      ),
    listForNode: (
      nodeId?: string,
      options?: { includeArchived?: boolean; status?: string; parentId?: string; query?: string },
    ) =>
      get(
        withNodeApiPrefix(
          `/api/tasks${query({
            ...(options?.includeArchived ? { includeArchived: '1' } : {}),
            status: options?.status,
            parentId: options?.parentId,
            query: options?.query,
          })}`,
          nodeId,
        ),
      ),
    create: (
      payload: {
        id?: string;
        title: string;
        parentId?: string | null;
        status?: string;
        priority?: string;
        sortOrder?: number;
        description?: string;
        assigneeAgentId?: string | null;
        assigneeNodeId?: string | null;
        avatarPokemonId?: number | null;
        repos?: string[];
        sessions?: Array<{ provider: string; id: string; label?: string }>;
        goal?: string;
      },
      nodeId?: string,
    ) => post(withNodeApiPrefix('/api/tasks', nodeId), payload),
    openFolder: (
      payload: { folderPath: string; title?: string },
      nodeId?: string,
    ) => post(withNodeApiPrefix('/api/tasks/open-folder', nodeId), payload),
    update: (
      taskId: string,
      patchBody: {
        title?: string;
        parentId?: string | null;
        status?: string;
        priority?: string;
        sortOrder?: number;
        description?: string;
        assigneeAgentId?: string | null;
        assigneeNodeId?: string | null;
        avatarPokemonId?: number | null;
        repos?: string[];
        sessions?: Array<{ provider: string; id: string; label?: string }>;
      },
      nodeId?: string,
    ) => patch(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}`, nodeId), patchBody),
    renameSession: (
      taskId: string,
      sessionId: string,
      payload: { label: string; provider?: string },
      nodeId?: string,
    ) =>
      patch(
        withNodeApiPrefix(
          `/api/tasks/${encodeURIComponent(taskId)}/sessions/${encodeURIComponent(sessionId)}`,
          nodeId,
        ),
        payload,
      ),
    addChecklistItem: (
      taskId: string,
      payload: { text: string; done?: boolean; sortOrder?: number },
      nodeId?: string,
    ) => post(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/checklist`, nodeId), payload),
    updateChecklistItem: (
      taskId: string,
      itemId: number,
      payload: { text?: string; done?: boolean; sortOrder?: number },
      nodeId?: string,
    ) =>
      patch(
        withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/checklist/${itemId}`, nodeId),
        payload,
      ),
    deleteChecklistItem: (taskId: string, itemId: number, nodeId?: string) =>
      del(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/checklist/${itemId}`, nodeId)),
    addArtifact: (
      taskId: string,
      payload: { path: string; label?: string },
      nodeId?: string,
    ) => post(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/artifacts`, nodeId), payload),
    deleteArtifact: (taskId: string, artifactId: number, nodeId?: string) =>
      del(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/artifacts/${artifactId}`, nodeId)),
    listMembers: (taskId: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/members`, nodeId)),
    addMember: (
      taskId: string,
      payload: { agentId: string; agentNodeId?: string; memberRole?: string },
      nodeId?: string,
    ) => post(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/members`, nodeId), payload),
    removeMember: (taskId: string, agentId: string, nodeId?: string, agentNodeId?: string) =>
      del(
        withNodeApiPrefix(
          `/api/tasks/${encodeURIComponent(taskId)}/members/${encodeURIComponent(agentId)}${query({
            agentNodeId: agentNodeId?.trim() || undefined,
          })}`,
          nodeId,
        ),
      ),
    close: (
      taskId: string,
      payload: { mode: 'summarize_and_archive' | 'archive_only' },
      nodeId?: string,
    ) => post(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/close`, nodeId), payload),
    openProjectGroupChat: (taskId: string, nodeId?: string) =>
      post(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/group-chat`, nodeId)),
    remove: (taskId: string, nodeId?: string) =>
      del(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}`, nodeId)),
  },

  agents: {
    list: (params?: { scope?: 'all' | 'local'; status?: string; includeArchived?: boolean; nodeId?: string }) =>
      get(
        params?.scope === 'all' || !params?.nodeId
          ? `/api/agents${query({
              scope: params?.scope,
              status: params?.status,
              includeArchived: params?.includeArchived ? 'true' : undefined,
            })}`
          : withNodeApiPrefix(
              `/api/agents${query({
                scope: params?.scope,
                status: params?.status,
                includeArchived: params?.includeArchived ? 'true' : undefined,
              })}`,
              params.nodeId,
            ),
      ),
    get: (agentId: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}`, nodeId)),
    create: (
      payload: {
        id?: string;
        name: string;
        provider: string;
        model?: string | null;
        reasoningEffort?: string | null;
        serviceTier?: string | null;
        avatarPokemonId?: number | null;
        initialProjects?: Array<{ projectId: string; projectNodeId?: string; memberRole?: string }>;
        customAgentsMd?: string;
      },
      nodeId?: string,
    ) => post(withNodeApiPrefix('/api/agents', nodeId), payload),
    update: (
      agentId: string,
      payload: {
        name?: string;
        provider?: string;
        model?: string | null;
        reasoningEffort?: string | null;
        serviceTier?: string | null;
        sessionId?: string | null;
        avatarPokemonId?: number | null;
        status?: 'active' | 'archived';
        everstone?: boolean;
      },
      nodeId?: string,
    ) => patch(withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}`, nodeId), payload),
    evolve: (
      agentId: string,
      payload?: { targetPokemonId?: number },
      nodeId?: string,
    ) => post(withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}/evolve`, nodeId), payload ?? {}),
    resetSession: (agentId: string, nodeId?: string) =>
      post(withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}/reset-session`, nodeId), {}),
    switchProvider: (
      agentId: string,
      payload: {
        targetProvider: string;
        model?: string | null;
        reasoningEffort?: string | null;
        serviceTier?: string | null;
        generateHandoff?: boolean;
        wakeForHandoff?: boolean;
        forceInterrupt?: boolean;
        resumeHistoryId?: string;
        createNewSession?: boolean;
      },
      nodeId?: string,
    ) =>
      post(
        withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}/switch-provider`, nodeId),
        payload,
      ),
    sessionHistory: (
      agentId: string,
      nodeId?: string,
      params?: { provider?: string; limit?: number },
    ) =>
      get(
        withNodeApiPrefix(
          `/api/agents/${encodeURIComponent(agentId)}/session-history${query({
            provider: params?.provider,
            limit: params?.limit,
          })}`,
          nodeId,
        ),
      ),
    delete: (agentId: string, nodeId?: string) =>
      del(withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}`, nodeId)),
    remove: (agentId: string, nodeId?: string) =>
      del(withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}`, nodeId)),
    availableProviders: (nodeId?: string) =>
      get(withNodeApiPrefix('/api/agents/available-providers', nodeId)),
    listTemplates: (nodeId?: string) =>
      get(withNodeApiPrefix('/api/agents/templates', nodeId)),
    updateGlobalTemplate: (content: string, nodeId?: string) =>
      put(withNodeApiPrefix('/api/agents/templates/global', nodeId), { content }),
  },

  providers: {
    available: (
      nodeId?: string,
      options?: { refresh?: boolean; signal?: AbortSignal },
    ) => {
      const qs = options?.refresh ? '?refresh=1' : '';
      return get(
        withNodeApiPrefix(`/api/providers/available${qs}`, nodeId),
        options?.signal ? { signal: options.signal } : undefined,
      );
    },
  },

  nodes: {
    list: () => get('/api/nodes'),
    self: () => get('/api/nodes/self'),
    discovered: () => get('/api/nodes/discovered'),
    create: (body: { name?: string; url: string; token: string; insecureTls?: boolean }) =>
      post('/api/nodes', body),
    update: (nodeId: string, body: { name?: string; url?: string; token?: string; insecureTls?: boolean }) =>
      patch(`/api/nodes/${encodeURIComponent(nodeId)}`, body),
    remove: (nodeId: string) => del(`/api/nodes/${encodeURIComponent(nodeId)}`),
    test: (body: { url: string; token?: string; nodeId?: string; insecureTls?: boolean }) =>
      post('/api/nodes/test', body),
  },

  groupChat: {
    listChannels: () => get('/api/group/channels?includeHidden=1'),
    setChannelHidden: (channelId: string, hidden: boolean) =>
      patch(`/api/group/channels/${encodeURIComponent(channelId)}/hidden`, { hidden }),
    ensureDmChannel: (body: {
      toTaskId?: string;
      toNodeId?: string;
      toSessionId?: string;
      toMemberId?: string;
      toAgentId?: string;
    }) =>
      post('/api/group/channels/dm', body),
    listMembers: (params?: { scope?: 'all' | 'local'; includeDone?: boolean }) =>
      get(`/api/group/members${query(params ?? {})}`),
    listMessages: (params?: {
      channelId?: string;
      afterCursor?: string;
      beforeCursor?: string;
      aroundMsgUid?: string;
      limit?: number;
      readerId?: string;
    }) =>
      get(`/api/group/messages${query(params ?? {})}`),
    searchMessages: (
      params: {
        q?: string;
        channelId?: string;
        sender?: string;
        kind?: 'all' | 'image' | 'file';
        from?: string;
        to?: string;
        limit?: number;
        offset?: number;
      },
      options?: ApiRequestOptions,
    ) =>
      get(`/api/group/messages/search${query(params)}`, options),
    sendMessage: (body: {
      channelId?: string;
      toTaskId?: string;
      toNodeId?: string;
      toSessionId?: string;
      toMemberId?: string;
      toAgentId?: string;
      content: string;
      artifacts?: Array<string | { path: string; nodeId?: string; name?: string }>;
      attachments?: Array<string | { path: string; nodeId?: string; name?: string }>;
      senderType?: 'user' | 'owner' | 'member' | 'system';
      senderName?: string;
      nodeId?: string;
      nodeName?: string;
      taskId?: string;
      taskTitle?: string;
      sessionId?: string;
      provider?: string;
      mentions?: string[];
      needsUserAttention?: boolean;
      msgUid?: string;
      clientMsgId?: string;
    }) => post('/api/group/messages', body),
    deleteMessage: (msgUid: string) =>
      del(`/api/group/messages/${encodeURIComponent(msgUid)}`),
    markRead: (body?: { channelId?: string; lastReadSortKey?: string; readerId?: string }) =>
      post('/api/group/read', body ?? {}),
    resumeAutoWakeup: (channelId: string) =>
      post(`/api/group/channels/${encodeURIComponent(channelId)}/resume-auto-wakeup`, {}),
    updateChannelAvatar: (channelId: string, avatar: string) =>
      patch(`/api/group/channels/${encodeURIComponent(channelId)}/avatar`, { avatar }),
    artifactImage: (artifactPath: string, nodeId?: string, options: ApiRequestOptions = {}) =>
      get(
        `/api/group/artifact-image${query({
          path: artifactPath,
          nodeId: nodeId?.trim() || undefined,
        })}`,
        options,
      ),
  },

  im: {
    feishu: {
      getStatus: (nodeId?: string, options?: ApiRequestOptions) =>
        get(withNodeApiPrefix('/api/im/feishu/status', nodeId), options),
      updateConfig: (patchBody: FeishuBridgeConfigPatch, nodeId?: string, options?: ApiRequestOptions) =>
        put(withNodeApiPrefix('/api/im/feishu/config', nodeId), patchBody, options),
      testConnection: (payload?: FeishuBridgeTestPayload, nodeId?: string, options?: ApiRequestOptions) =>
        post(withNodeApiPrefix('/api/im/feishu/test', nodeId), payload ?? {}, options),
      resetOwner: (nodeId?: string, options?: ApiRequestOptions) =>
        post(withNodeApiPrefix('/api/im/feishu/reset-owner', nodeId), {}, options),
    },
  },

  quota: {
    get: (
      params: { nodeId: string; scope?: 'local'; refresh?: boolean; fast?: boolean; provider?: QuotaProviderId },
      options?: ApiRequestOptions,
    ) => get(
      withNodeApiPrefix(
        `/api/quota${query({
          scope: params.scope,
          refresh: params.refresh ? 1 : undefined,
          fast: params.fast ? 1 : undefined,
          provider: params.provider,
        })}`,
        params.nodeId,
      ),
      quotaOptions(params.nodeId, options),
    ),
    change: (nodeId: string, change: QuotaChange, signal: AbortSignal) => {
      const options = quotaOptions(nodeId, { signal });
      const route = (path: string) => withNodeApiPrefix('/api/quota/' + path, nodeId);
      const { provider, expectedRevision } = change;
      const version = { provider, expectedRevision };
      const account = 'id' in change ? 'accounts/' + encodeURIComponent(change.id) : '';
      switch (change.action) {
        case 'capture': return post(route('accounts/capture'), { ...version, label: change.label }, options);
        case 'add':
        case 'edit': {
          const { action: _action, ...data } = change;
          if ('id' in data) {
            const { id: _id, ...fields } = data;
            return patch(route(account), fields, options);
          }
          return post(route('accounts'), { ...data, activate: data.activate === true }, options);
        }
        case 'remove': return del(route(account + query(version)), undefined, options);
        case 'activate': return post(route(account + '/activate'), { ...version, idempotencyKey: change.idempotencyKey }, options);
        case 'reopen': return post(route('sessions/reopen'), { ...version, ptyKeys: change.ptyKeys }, options);
      }
    },
    refreshAccount: (
      nodeId: string,
      accountId: string,
      payload: QuotaRefreshAccountRequest,
      signal?: AbortSignal,
    ) => post(
      withNodeApiPrefix(`/api/quota/accounts/${encodeURIComponent(accountId)}/refresh`, nodeId),
      payload,
      quotaOptions(nodeId, signal ? { signal } : undefined),
    ),
    loginStart: (
      nodeId: string,
      payload: QuotaOfficialLoginStartRequest,
      signal?: AbortSignal,
    ) => post(
      withNodeApiPrefix('/api/quota/login/start', nodeId),
      payload,
      quotaOptions(nodeId, signal ? { signal } : undefined),
    ),
    loginPoll: (
      nodeId: string,
      flowId: string,
      provider: QuotaPoolProviderId,
      signal?: AbortSignal,
    ) => get(
      withNodeApiPrefix(`/api/quota/login/${encodeURIComponent(flowId)}${query({ provider })}`, nodeId),
      quotaOptions(nodeId, signal ? { signal } : undefined),
    ),
    loginPaste: (
      nodeId: string,
      flowId: string,
      payload: QuotaOfficialLoginPasteRequest,
      signal?: AbortSignal,
    ) => post(
      withNodeApiPrefix(`/api/quota/login/${encodeURIComponent(flowId)}/paste`, nodeId),
      payload,
      quotaOptions(nodeId, signal ? { signal } : undefined),
    ),
    loginCancel: (
      nodeId: string,
      flowId: string,
      provider: QuotaPoolProviderId,
    ) => del(
      withNodeApiPrefix(`/api/quota/login/${encodeURIComponent(flowId)}${query({ provider })}`, nodeId),
      undefined,
      quotaOptions(nodeId),
    ),
  },

  prepareEditorSync: (
    payload: { syncSessionId: string; filePath: string; line?: number },
    nodeId?: string,
  ) => post(withNodeApiPrefix('/api/editor-sync/prepare', nodeId), payload),
  };
}

export const api = createApi(authenticatedFetch);

// ─── Shared /api/agents snapshot bus (prevents duplicate startup fetches across Agents & GroupChat) ───

type AgentsSnapshotListener = (agents: ReadonlyArray<Record<string, unknown>>) => void;

const AGENTS_SNAPSHOT_FRESH_MS = 5_000;
let lastAgentsSnapshot: { agents: ReadonlyArray<Record<string, unknown>>; updatedAt: number } | null = null;
const agentsSnapshotListeners = new Set<AgentsSnapshotListener>();

/** Publishes the latest `/api/agents` list so peer contexts (e.g. GroupChat) reuse it without re-fetching. */
export function publishAgentsSnapshot(agents: ReadonlyArray<Record<string, unknown>>): void {
  lastAgentsSnapshot = { agents, updatedAt: Date.now() };
  for (const listener of agentsSnapshotListeners) {
    try {
      listener(agents);
    } catch {
      // Ignore individual subscriber errors.
    }
  }
}

/** Returns the most recent published `/api/agents` snapshot when it is still fresh within `maxAgeMs`. */
export function getFreshAgentsSnapshot(maxAgeMs = AGENTS_SNAPSHOT_FRESH_MS): ReadonlyArray<Record<string, unknown>> | null {
  if (!lastAgentsSnapshot) return null;
  if (Date.now() - lastAgentsSnapshot.updatedAt > maxAgeMs) return null;
  return lastAgentsSnapshot.agents;
}

/** Subscribes to `/api/agents` snapshot updates published by `AgentsContext`. */
export function subscribeAgentsSnapshot(listener: AgentsSnapshotListener): () => void {
  agentsSnapshotListeners.add(listener);
  return () => {
    agentsSnapshotListeners.delete(listener);
  };
}

// ─── Shared /api/git/status coalescing & short-TTL cache (dedupes TasksContext & SidebarRepoFilesPanel) ───

type CachedGitStatusEntry = {
  status: GitStatusResponse | null;
  fetchedAt: number;
};

const DEFAULT_GIT_STATUS_CACHE_MS = 2_500;
const gitStatusCache = new Map<string, CachedGitStatusEntry>();
const gitStatusInFlight = new Map<string, Promise<GitStatusResponse | null>>();

/**
 * Fetches `/api/git/status` with in-flight request coalescing and a short TTL cache
 * keyed by `(nodeId, path)` so concurrent pollers (`TasksContext` & `SidebarRepoFilesPanel`)
 * never fire duplicate status requests for the same repository.
 */
export async function fetchDeduplicatedGitStatus(
  projectId: string,
  repoPath?: string,
  nodeId?: string,
  options?: { maxAgeMs?: number; statusFetcher?: typeof api.git.status },
): Promise<GitStatusResponse | null> {
  const normalizedNode = normalizePeerId(nodeId);
  const cacheKey = `${normalizedNode}:${normalizePathKey(repoPath || projectId)}`;
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_GIT_STATUS_CACHE_MS;

  if (maxAgeMs > 0) {
    const cached = gitStatusCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt <= maxAgeMs) {
      return cached.status;
    }
  }

  const existing = gitStatusInFlight.get(cacheKey);
  if (existing) {
    return existing;
  }

  const fetcher = options?.statusFetcher ?? api.git.status;
  const promise = (async (): Promise<GitStatusResponse | null> => {
    try {
      const response = await fetcher(projectId, {}, repoPath, normalizedNode);
      if (!response.ok) return null;
      const data = (await response.json()) as GitStatusResponse;
      gitStatusCache.set(cacheKey, { status: data, fetchedAt: Date.now() });
      return data;
    } catch {
      return null;
    } finally {
      gitStatusInFlight.delete(cacheKey);
    }
  })();

  gitStatusInFlight.set(cacheKey, promise);
  return promise;
}
