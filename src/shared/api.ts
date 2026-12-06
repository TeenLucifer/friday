import {
  expireAuthSession,
  getStoredAuthToken,
  storeAuthToken,
} from '@/shared/authToken';
import { withNodeApiPrefix } from '@/shared/nodeRouting';
import { IS_PLATFORM } from '@/shared/utils';
import { readVoiceConfig, voiceConfigHeaders } from '@/shared/voiceConfig';
import type {
  FeishuBridgeConfigPatch,
  FeishuBridgeTestPayload,
  FeishuCreateBindingPayload,
  FeishuSyncChannelPayload,
  FeishuUpdateBindingPayload,
  ImSyncMode,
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
    // Every response here can carry X-Refreshed-Token or X-Auth-Error, and a
    // served-from-cache response replays the headers it was stored with. Those
    // headers describe one moment in one session, so they must never be reused:
    // a stale X-Refreshed-Token overwrote the current token with an expired one
    // on every start, which then got discarded as expired.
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
    // Belt and braces for any path that still reaches a cached response: only a
    // real rejection ends the session. Note that a revalidated response surfaces
    // its stored status (typically 200), not the 304 from the wire, so the
    // header alone says nothing about the current request.
    if (response.status === 401 && response.headers.get('X-Auth-Error')) {
      expireAuthSession();
    }
    return response;
  });
};

// ─── Request helpers ────────────────────────────────────────────────────────
// Every endpoint below goes through these so verb, JSON encoding and query
// serialization stay consistent across the whole frontend.

type QueryValue = string | number | boolean | null | undefined;

// Serializes a query object into `?a=1&b=2` (or an empty string). Empty and
// `false` values are dropped so optional flags can be passed unconditionally.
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

/**
 * Reads a `{ success, error, details }` envelope response, throwing the server's
 * message when the request failed.
 *
 * Endpoints return a bare Response, so call sites unwrap it themselves. Most do
 * so in ways that differ deliberately (bare casts where the caller inspects the
 * payload, abort-aware reads in the git panel); this is the shared form for
 * callers that want a failed request to throw.
 */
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

/**
 * Reads a `{ success, error, details }` envelope response, throwing an
 * ApiRequestError carrying the server's machine-readable error code when one
 * is present. Accepts both legacy string envelopes (`error: 'message'`) and
 * the structured AppError envelope (`error: { code, message, details }`).
 */
export async function readApiJson<T>(response: Response): Promise<T> {
  const data = await response.json();
  if (!response.ok || data.success === false) {
    const raw = data.error ?? data.details;
    const payload = raw && typeof raw === 'object' ? raw : {};
    const message = (typeof raw === 'string' ? raw : payload?.message) || data.details || `Request failed (${response.status})`;
    throw new ApiRequestError(message, {
      code: typeof payload?.code === 'string' ? payload.code : undefined,
      details: payload?.details ?? data.details,
      status: response.status,
    });
  }
  return data as T;
}

/**
 * Picks the server's human-readable message out of a failed response body, or
 * null when it carries none. Accepts the legacy string envelope
 * (`error: 'message'`), the structured AppError envelope
 * (`error: { code, message, details }`) and a top-level `message`.
 *
 * The non-throwing counterpart of readApiJson, used by the auth and onboarding
 * screens because they show their own localized message when the server gives
 * none, by the plugins context for failed plugin list, install, update,
 * uninstall and toggle calls, which all answer with the structured envelope,
 * and by the chat drafts store to say why the server refused a queued message.
 */
export function readApiErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const { error, message } = body as { error?: unknown; message?: unknown };
  const candidates = [
    error && typeof error === 'object' ? (error as { message?: unknown }).message : error,
    message,
  ];
  // The body is unchecked JSON: anything but a non-blank string is skipped, as
  // an object rendered as a React child throws and unmounts the screen.
  const readable = candidates.find(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '',
  );
  return readable ?? null;
}

const get = (url: string, options: ApiRequestOptions = {}) => authenticatedFetch(url, options);

const withBody =
  (method: string) =>
    (url: string, body?: unknown, options: ApiRequestOptions = {}) =>
      authenticatedFetch(url, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...options,
      });

const post = withBody('POST');
const put = withBody('PUT');
const patch = withBody('PATCH');
const del = withBody('DELETE');

// ─── URL builders ───────────────────────────────────────────────────────────
// Exported for the consumers that cannot go through `authenticatedFetch`:
// `EventSource` and `XMLHttpRequest` need a bare URL.

/**
 * Persisted messages for one session. Omitting `limit` requests the whole
 * transcript; passing one always pairs it with an explicit offset so automatic
 * refreshes can never accidentally become an unbounded transcript request.
 */
export const sessionMessagesUrl = (
  sessionId: string,
  { limit = null, offset = 0 }: { limit?: number | null; offset?: number } = {},
): string => {
  const base = `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages`;
  return limit === null || limit === undefined
    ? base
    : `${base}${query({ limit, offset: offset ?? 0 })}`;
};

const fileContentPath = (projectId: string, filePath: string, nodeId?: string) =>
  withNodeApiPrefix(
    `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/content${query({ path: filePath })}`,
    nodeId,
  );

const pluginAssetPath = (pluginName: string, assetFile: string) =>
  `/api/plugins/${encodeURIComponent(pluginName)}/assets/${encodeURIComponent(assetFile)}`;

// ─── API endpoints ──────────────────────────────────────────────────────────
// Every `/api/...` path the frontend talks to is declared here; components
// import a named method instead of assembling URLs of their own.

export const api = {
  // The local session starts automatically; there are no username/password endpoints.
  auth: {
    status: () => fetch('/api/auth/status', { cache: 'no-store' }),
    refresh: () => post('/api/auth/refresh'),
    user: () => get('/api/auth/user'),
  },

  // Protected endpoints
  // config endpoint removed - no longer needed (frontend uses window.location)
  // After the projectName → projectId migration the path/query identifier is
  // the DB-assigned `projectId`; parameter names reflect that for clarity.
  projects: (nodeId?: string) => get(withNodeApiPrefix('/api/projects', nodeId)),
  archivedProjects: () => get('/api/projects/archived'),
  projectSessions: (
    projectId: string,
    { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {},
    options: ApiRequestOptions = {},
  ) =>
    get(
      `/api/projects/${encodeURIComponent(projectId)}/sessions${query({ limit, offset })}`,
      options,
    ),
  projectTaskmaster: (projectId: string) =>
    get(`/api/projects/${encodeURIComponent(projectId)}/taskmaster`),
  renameProject: (projectId: string, displayName: string) =>
    put(`/api/projects/${projectId}/rename`, { displayName }),
  restoreProject: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/restore`),
  // `hardDelete` => server `?force=true` (remove DB row + Claude *.jsonl + sessions rows for path).
  deleteProject: (projectId: string, hardDelete = false) =>
    del(`/api/projects/${projectId}${query({ force: hardDelete })}`),
  createProject: (projectData: unknown) => post('/api/projects/create-project', projectData),
  migrateLegacyProjectStars: (projectIds: string[]) =>
    post('/api/projects/migrate-legacy-stars', { projectIds }),
  toggleProjectStar: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/toggle-star`),
  // A clone is two requests: the details (GitHub token included) go in this
  // POST body, and the returned `cloneId` is all the progress stream's URL
  // carries — URLs land in access logs, proxy logs and browser history.
  startProjectClone: (cloneRequest: {
    path: string;
    githubUrl: string;
    githubTokenId: number | null;
    newGithubToken: string | null;
  }) => post('/api/projects/clone', cloneRequest),
  // EventSource cannot send an Authorization header, so the token rides along as
  // a query parameter on the streaming endpoints below.
  cloneProjectProgressUrl: ({ cloneId }: { cloneId: string }) =>
    `/api/projects/clone-progress${query({ cloneId, token: getStoredAuthToken() })}`,
  searchConversationsUrl: (searchQuery: string, limit = 50) =>
    `/api/providers/search/sessions${query({
      q: searchQuery,
      limit,
      token: getStoredAuthToken(),
    })}`,

  // Session endpoints. Provider/project metadata are resolved by the backend
  // from the session id.
  // Session deletion mirrors project deletion:
  // - default: archive only (`isArchived = 1`)
  // - hardDelete: remove the row and, by default, its persisted transcript file
  deleteSession: (sessionId: string, hardDelete = false) =>
    del(`/api/providers/sessions/${sessionId}${query({ force: hardDelete })}`),
  getArchivedSessions: () => get('/api/providers/sessions/archived'),
  // Resolves one session (by app id or provider-native id) to its metadata and
  // owning project — used when a /session/<id> URL isn't in loaded payloads.
  sessionDetails: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}`),
  runningSessions: (nodeId?: string) => get(withNodeApiPrefix('/api/providers/sessions/running', nodeId)),
  pinnedSessions: (options: ApiRequestOptions = {}) => get('/api/providers/sessions/pinned', options),
  setSessionPinned: (sessionId: string, isPinned: boolean, options: ApiRequestOptions = {}) =>
    put(`/api/providers/sessions/${encodeURIComponent(sessionId)}/pin`, { isPinned }, options),
  recentConversations: ({ limit = 40, offset = 0 }: { limit?: number; offset?: number } = {}) =>
    get(`/api/providers/sessions/recent${query({ limit, offset })}`),
  providerSessionId: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`),
  restoreSession: (sessionId: string) => post(`/api/providers/sessions/${sessionId}/restore`),
  // Creates an independent session holding this one's conversation up to
  // `upToAnchorId` (all of it when omitted). The source is left untouched.
  forkSession: (sessionId: string, body: { upToAnchorId?: string; title?: string } = {}) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/fork`, body),
  // Starts the session's next message on a fresh context. Its history stays
  // visible; `cleared` is false when there was no context to clear.
  clearSessionContext: (sessionId: string) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/clear-context`),
  renameSession: (sessionId: string, summary: string) =>
    put(`/api/providers/sessions/${sessionId}`, { summary }),
  // What one agent of a workflow run did, read from its transcript on demand
  // when its row in the workflow card is opened.
  workflowAgentActivity: (sessionId: string, runId: string, agentId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/workflows/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}`),

  // Scheduled messages: send a message to a session at a future time.
  scheduledMessages: {
    list: (sessionId?: string) =>
      get(`/api/scheduled-messages${sessionId ? query({ sessionId }) : ''}`),
    create: (body: { sessionId: string; content: string; scheduledFor: string; options?: unknown }) =>
      post('/api/scheduled-messages', body),
    cancel: (id: string) => del(`/api/scheduled-messages/${encodeURIComponent(id)}`),
  },

  // Workspace file tree
  readFile: (projectId: string, filePath: string, nodeId?: string) =>
    get(withNodeApiPrefix(`/api/file-tree/projects/${encodeURIComponent(projectId)}/file${query({ filePath })}`, nodeId)),
  // Raw bytes for a workspace file. The endpoint requires the auth header, so
  // media call sites fetch a blob through here instead of using a bare `src`.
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
  ) => post(`/api/file-tree/projects/${projectId}/files/create`, { path, type, name }),

  renameFile: (projectId: string, { oldPath, newName }: { oldPath: string; newName: string }) =>
    put(`/api/file-tree/projects/${projectId}/files/rename`, { oldPath, newName }),

  deleteFile: (projectId: string, { path, type }: { path: string; type: string }) =>
    del(`/api/file-tree/projects/${projectId}/files`, { path, type }),

  // Uploads with a progress bar go through XMLHttpRequest, which needs the URL.
  uploadFilesUrl: (projectId: string) =>
    `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/upload`,

  // Browse filesystem for project suggestions
  browseFilesystem: (dirPath: string | null = null, includeFiles = false, nodeId?: string) =>
    get(withNodeApiPrefix(`/api/file-tree/browse-filesystem${query({ path: dirPath, includeFiles: includeFiles || undefined })}`, nodeId)),

  // Uses the same authenticated websocket gateway as the terminal, with a separate read-only subscription.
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

  // Git endpoints. The `project` param carries the DB projectId post-migration.
  git: {
    status: (projectId: string, options: ApiRequestOptions = {}, path?: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/git/status${query({ project: projectId, path })}`, nodeId), options),
    diff: (projectId: string, filePath: string, options: ApiRequestOptions = {}, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/git/diff${query({ project: projectId, file: filePath })}`, nodeId), options),
    commitDiff: (projectId: string, commit: string) =>
      get(`/api/git/commit-diff${query({ project: projectId, commit })}`),
    fileWithDiff: (projectId: string, filePath: string, path?: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/git/file-with-diff${query({ project: projectId, file: filePath, path })}`, nodeId)),
    branches: (projectId: string, options: ApiRequestOptions = {}, path?: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/git/branches${query({ project: projectId, path })}`, nodeId), options),
    branchDiff: (projectId: string, base: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branch-diff${query({ project: projectId, base })}`, options),
    // `oldPath` is the pre-rename path of a renamed file so the server can diff the rename itself.
    branchDiffFile: (
      projectId: string,
      base: string,
      filePath: string,
      oldPath?: string,
      options: ApiRequestOptions = {},
    ) => get(`/api/git/branch-diff/file${query({ project: projectId, base, file: filePath, oldPath })}`, options),
    remoteStatus: (projectId: string) =>
      get(`/api/git/remote-status${query({ project: projectId })}`),
    commits: (
      projectId: string,
      { limit }: { limit?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(`/api/git/commits${query({ project: projectId, limit })}`, options),
    checkout: (projectId: string, branch: string, path?: string, nodeId?: string) =>
      post(withNodeApiPrefix('/api/git/checkout', nodeId), path ? { project: projectId, branch, path } : { project: projectId, branch }),
    createBranch: (projectId: string, branch: string) =>
      post('/api/git/create-branch', { project: projectId, branch }),
    deleteBranch: (projectId: string, branch: string, force = false) =>
      post('/api/git/delete-branch', { project: projectId, branch, force }),
    fetch: (projectId: string) => post('/api/git/fetch', { project: projectId }),
    pull: (projectId: string) => post('/api/git/pull', { project: projectId }),
    push: (projectId: string) => post('/api/git/push', { project: projectId }),
    publish: (projectId: string, branch: string) =>
      post('/api/git/publish', { project: projectId, branch }),
    discard: (projectId: string, file: string) =>
      post('/api/git/discard', { project: projectId, file }),
    deleteUntracked: (projectId: string, file: string) =>
      post('/api/git/delete-untracked', { project: projectId, file }),
    stage: (projectId: string, files: string[]) =>
      post('/api/git/stage', { project: projectId, files }),
    unstage: (projectId: string, files: string[]) =>
      post('/api/git/unstage', { project: projectId, files }),
    commit: (projectId: string, message: string, files: string[]) =>
      post('/api/git/commit', { project: projectId, message, files }),
    initialCommit: (projectId: string) => post('/api/git/initial-commit', { project: projectId }),
    init: (projectId: string) => post('/api/git/init', { project: projectId }),
    revertLocalCommit: (projectId: string) =>
      post('/api/git/revert-local-commit', { project: projectId }),
    generateCommitMessage: (projectId: string, files: string[], provider: string) =>
      post('/api/git/generate-commit-message', { project: projectId, files, provider }),
  },

  worktrees: {
    list: (projectId: string) => get(`/api/worktrees${query({ project: projectId })}`),
    create: (
      projectId: string,
      { branch, baseBranch }: { branch: string; baseBranch: string | null },
    ) => post('/api/worktrees/create', { project: projectId, branch, baseBranch }),
    open: (projectId: string, worktreePath: string) =>
      post('/api/worktrees/open', { project: projectId, worktreePath }),
    merge: (
      projectId: string,
      worktreePath: string,
      options: { squash?: boolean; message?: string; removeAfterMerge?: boolean },
    ) => post('/api/worktrees/merge', { project: projectId, worktreePath, ...options }),
    remove: (
      projectId: string,
      worktreePath: string,
      options: { force?: boolean; deleteBranch?: boolean },
    ) => post('/api/worktrees/remove', { project: projectId, worktreePath, ...options }),
  },

  // Provider (coding agent) endpoints — models, capabilities, sessions, MCP, skills.
  providers: {
    capabilities: () => get('/api/providers/capabilities'),
    authStatus: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/auth/status`),
    cliStatus: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/cli`),
    updateCli: (provider: string) =>
      post(`/api/providers/${encodeURIComponent(provider)}/cli/update`),
    claudeSettingsPermissions: () => get('/api/providers/claude/settings-permissions'),

    models: (provider: string) => get(`/api/providers/${provider}/models`),
    createModel: (provider: string, input: unknown) =>
      post(`/api/providers/${provider}/models`, input),
    updateModel: (provider: string, recordId: string | number, input: unknown) =>
      patch(`/api/providers/${provider}/models/${recordId}`, input),
    deleteModel: (provider: string, recordId: string | number) =>
      del(`/api/providers/${provider}/models/${recordId}`),
    setCustomModelsOnly: (provider: string, enabled: boolean) =>
      put(`/api/providers/${provider}/models/custom-only`, { enabled }),
    dismissSideQuestion: (sessionId: string, sideQuestionId: string) =>
      del(
        `/api/providers/sessions/${encodeURIComponent(sessionId)}/side-questions/${encodeURIComponent(sideQuestionId)}`,
      ),

    createSession: (payload: {
      provider: string;
      projectPath: string;
      initialMessage?: unknown;
    }) => post('/api/providers/sessions', payload),
    sessionMessages: (
      sessionId: string,
      pagination: { limit?: number | null; offset?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(sessionMessagesUrl(sessionId, pagination), options),
    sessionTokenUsage: (sessionId: string) =>
      get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/token-usage`),
    sessionActiveModel: (provider: string, sessionId: string) =>
      get(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`),
    setSessionActiveModel: (provider: string, sessionId: string, model: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`, {
        model,
      }),
    setSessionActiveEffort: (provider: string, sessionId: string, effort: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-effort`, {
        effort,
      }),

    mcpServers: (
      provider: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) => get(`/api/providers/${provider}/mcp/servers${query({ scope, workspacePath })}`),
    saveMcpServer: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/mcp/servers`, payload),
    deleteMcpServer: (
      provider: string,
      serverName: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) =>
      del(
        `/api/providers/${provider}/mcp/servers/${encodeURIComponent(serverName)}${query({ scope, workspacePath })}`,
      ),
    saveGlobalMcpServer: (payload: unknown) => post('/api/providers/mcp/servers/global', payload),

    skills: (provider: string, { workspacePath }: { workspacePath?: string } = {}) =>
      get(`/api/providers/${encodeURIComponent(provider)}/skills${query({ workspacePath })}`),
    saveSkills: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/skills`, payload),
  },

  // Slash commands
  commands: {
    // `projectPath` stays optional: a workspace without a resolved path omits
    // the field entirely, which is what the server expects.
    list: (projectPath: string | undefined) => post('/api/commands/list', { projectPath }),
    execute: (payload: unknown) => post('/api/commands/execute', payload),
  },

  // Chat attachments, stored globally under ~/.cloudcli/assets
  assets: {
    uploadImages: (formData: FormData) =>
      authenticatedFetch('/api/assets/images', { method: 'POST', body: formData }),
    uploadFiles: (formData: FormData, requestId?: string) =>
      authenticatedFetch('/api/assets/files', {
        method: 'POST',
        headers: requestId ? { 'X-Upload-Request-ID': requestId } : {},
        body: formData,
      }),
    file: (storedName: string) => get(`/api/assets/files/${encodeURIComponent(storedName)}`),
    image: (filename: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/images/${encodeURIComponent(filename)}`, options),
  },

  // TaskMaster endpoints — all addressed by DB projectId post-migration.
  taskmaster: {
    // Update a task
    updateTask: (projectId: string, taskId: string | number, updates: unknown) =>
      put(`/api/taskmaster/update-task/${projectId}/${taskId}`, updates),

    tasks: (projectId: string) => get(`/api/taskmaster/tasks/${encodeURIComponent(projectId)}`),
    mcpStatus: () => get('/api/taskmaster/mcp-status'),
    installationStatus: () => get('/api/taskmaster/installation-status'),

    prdFiles: (projectId: string) => get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`),
    prdFile: (projectId: string, fileName: string) =>
      get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}/${encodeURIComponent(fileName)}`),
    savePrd: (projectId: string, { fileName, content }: { fileName: string; content: string }) =>
      post(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`, { fileName, content }),
  },

  // User endpoints
  user: {
    gitConfig: () => get('/api/user/git-config'),
    updateGitConfig: (gitName: string, gitEmail: string) =>
      post('/api/user/git-config', { gitName, gitEmail }),
    onboardingStatus: () => get('/api/user/onboarding-status'),
    completeOnboarding: () => post('/api/user/complete-onboarding'),

    // Preferences and chat drafts live server-side so they follow the user
    // from one device to another. `savePreferences` is a merge-patch: only the
    // keys it is given are written.
    preferences: () => get('/api/user/preferences'),
    savePreferences: (updates: Record<string, unknown>) =>
      patch('/api/user/preferences', updates),
    drafts: () => get('/api/user/drafts'),
    // Without `queuedMessage` only the text is written; the stored queued
    // message is left as it is.
    saveDraft: (scope: string, draft: { text: string; queuedMessage?: unknown }) =>
      put('/api/user/drafts', { scope, ...draft }),
    // Appends to the scope's queued message on the server and returns the
    // message that is now queued.
    appendQueuedMessage: (scope: string, queuedMessage: unknown) =>
      post('/api/user/drafts/queued-message', { scope, queuedMessage }),
    clearQueuedMessage: (scope: string) => del('/api/user/drafts/queued-message', { scope }),
  },

  // Server-side settings: API keys, stored credentials, notifications, web push
  settings: {
    apiKeys: () => get('/api/settings/api-keys'),
    createApiKey: (keyName: string) => post('/api/settings/api-keys', { keyName }),
    deleteApiKey: (keyId: string) => del(`/api/settings/api-keys/${keyId}`),
    toggleApiKey: (keyId: string, isActive: boolean) =>
      patch(`/api/settings/api-keys/${keyId}/toggle`, { isActive }),

    credentials: (type: string) => get(`/api/settings/credentials${query({ type })}`),
    createCredential: (payload: {
      credentialName: string;
      credentialType: string;
      credentialValue: string;
      description?: string;
    }) => post('/api/settings/credentials', payload),
    deleteCredential: (credentialId: string) => del(`/api/settings/credentials/${credentialId}`),
    toggleCredential: (credentialId: string, isActive: boolean) =>
      patch(`/api/settings/credentials/${credentialId}/toggle`, { isActive }),

    notificationPreferences: () => get('/api/settings/notification-preferences'),
    saveNotificationPreferences: (preferences: unknown) =>
      put('/api/settings/notification-preferences', preferences),

    push: {
      vapidPublicKey: () => get('/api/settings/push/vapid-public-key'),
      subscribe: (subscription: { endpoint?: string; keys?: unknown }) =>
        post('/api/settings/push/subscribe', subscription),
      unsubscribe: (endpoint: string) => post('/api/settings/push/unsubscribe', { endpoint }),
    },

    // Outbound webhook for run lifecycle events. `createSecret` is the only
    // response that ever carries the signing secret.
    notificationWebhook: {
      get: () => get('/api/notifications/webhook'),
      save: (config: { url: string; allowHttp: boolean; enabled: boolean }) =>
        put('/api/notifications/webhook', config),
      remove: () => del('/api/notifications/webhook'),
      createSecret: () => post('/api/notifications/webhook/secret'),
      removeSecret: () => del('/api/notifications/webhook/secret'),
      sendTest: () => post('/api/notifications/webhook/test'),
    },
  },

  tasks: {
    list: (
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
        avatarPokemonId?: number | null;
        repos?: string[];
        sessions?: Array<{ provider: string; id: string; label?: string }>;
        goal?: string;
      },
      nodeId?: string,
    ) => post(withNodeApiPrefix('/api/tasks', nodeId), payload),
    update: (
      taskId: string,
      patchBody: {
        title?: string;
        parentId?: string | null;
        status?: string;
        priority?: string;
        sortOrder?: number;
        description?: string;
        avatarPokemonId?: number | null;
        repos?: string[];
        sessions?: Array<{ provider: string; id: string; label?: string }>;
      },
      nodeId?: string,
    ) => patch(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}`, nodeId), patchBody),
    bindSession: (taskId: string, payload: { provider: string; id: string; label?: string }, nodeId?: string) =>
      post(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/sessions`, nodeId), payload),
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
    unbindSession: (taskId: string, sessionId: string, provider?: string, nodeId?: string) =>
      del(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/sessions/${encodeURIComponent(sessionId)}${query({ provider })}`, nodeId)),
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
    removeMember: (taskId: string, agentId: string, nodeId?: string) =>
      del(withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/members/${encodeURIComponent(agentId)}`, nodeId)),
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
    list: (params?: { scope?: 'all' | 'local'; status?: string; nodeId?: string }) =>
      get(withNodeApiPrefix(`/api/agents${query({ scope: params?.scope, status: params?.status })}`, params?.nodeId)),
    get: (agentId: string, nodeId?: string) =>
      get(withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}`, nodeId)),
    create: (
      payload: {
        id?: string;
        name: string;
        role: string;
        provider: string;
        avatarPokemonId?: number | null;
        launchCwd?: string;
        initialProjects?: Array<{ projectId: string; projectNodeId?: string; memberRole?: string }>;
        customAgentsMd?: string;
      },
      nodeId?: string,
    ) => post(withNodeApiPrefix('/api/agents', nodeId), payload),
    update: (
      agentId: string,
      payload: {
        name?: string;
        role?: string;
        provider?: string;
        sessionId?: string | null;
        avatarPokemonId?: number | null;
        status?: 'active' | 'archived';
        launchCwd?: string;
      },
      nodeId?: string,
    ) => patch(withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}`, nodeId), payload),
    remove: (agentId: string, nodeId?: string) =>
      del(withNodeApiPrefix(`/api/agents/${encodeURIComponent(agentId)}`, nodeId)),
  },

  nodes: {
    list: () => get('/api/nodes'),
    self: () => get('/api/nodes/self'),
    create: (body: { name?: string; url: string; token: string; insecureTls?: boolean }) =>
      post('/api/nodes', body),
    update: (nodeId: string, body: { name?: string; url?: string; token?: string; insecureTls?: boolean }) =>
      patch(`/api/nodes/${encodeURIComponent(nodeId)}`, body),
    remove: (nodeId: string) => del(`/api/nodes/${encodeURIComponent(nodeId)}`),
    test: (body: { url: string; token?: string; nodeId?: string; insecureTls?: boolean }) =>
      post('/api/nodes/test', body),
  },

  groupChat: {
    listChannels: () => get('/api/group/channels'),
    ensureDmChannel: (body: { toTaskId?: string; toNodeId?: string; toSessionId?: string; toMemberId?: string }) =>
      post('/api/group/channels/dm', body),
    listMembers: (params?: { scope?: 'all' | 'local'; includeDone?: boolean }) =>
      get(`/api/group/members${query(params ?? {})}`),
    listMessages: (params?: { channelId?: string; sinceId?: number; beforeId?: number; limit?: number; readerId?: string }) =>
      get(`/api/group/messages${query(params ?? {})}`),
    sendMessage: (body: {
      channelId?: string;
      toTaskId?: string;
      toNodeId?: string;
      toSessionId?: string;
      toMemberId?: string;
      content: string;
      artifacts?: string[];
      senderType?: 'user' | 'owner' | 'member' | 'system';
      senderName?: string;
      taskId?: string;
      taskTitle?: string;
      sessionId?: string;
      provider?: string;
      mentions?: string[];
      needsUserAttention?: boolean;
    }) => post('/api/group/messages', body),
    markRead: (body?: { channelId?: string; lastMessageId?: number; readerId?: string }) =>
      post('/api/group/read', body ?? {}),
    artifactImage: (artifactPath: string, nodeId?: string, options: ApiRequestOptions = {}) =>
      get(
        `/api/group/artifact-image?path=${encodeURIComponent(artifactPath)}&nodeId=${encodeURIComponent(nodeId?.trim() || 'local')}`,
        options,
      ),
  },

  im: {
    feishu: {
      getStatus: () => get('/api/im/feishu/status'),
      updateConfig: (patchBody: FeishuBridgeConfigPatch) => put('/api/im/feishu/config', patchBody),
      testConnection: (payload?: FeishuBridgeTestPayload) => post('/api/im/feishu/test', payload ?? {}),
      listChats: () => get('/api/im/feishu/chats'),
      createBinding: (payload: FeishuCreateBindingPayload) => post('/api/im/feishu/bindings', payload),
      updateBinding: (id: number | string, patchBody: FeishuUpdateBindingPayload) =>
        patch(`/api/im/feishu/bindings/${encodeURIComponent(String(id))}`, patchBody),
      deleteBinding: (id: number | string) =>
        del(`/api/im/feishu/bindings/${encodeURIComponent(String(id))}`),
      syncChannel: (payload: FeishuSyncChannelPayload) => post('/api/im/feishu/sync-channel', payload),
      syncAllProjects: (payload?: { syncMode?: ImSyncMode }) =>
        post('/api/im/feishu/sync-all-projects', payload ?? {}),
    },
  },

  plugins: {
    list: () => get('/api/plugins'),
    install: (url: string) => post('/api/plugins/install', { url }),
    uninstall: (name: string) => del(`/api/plugins/${encodeURIComponent(name)}`),
    update: (name: string) => post(`/api/plugins/${encodeURIComponent(name)}/update`),
    toggle: (name: string, enabled: boolean) =>
      put(`/api/plugins/${encodeURIComponent(name)}/enable`, { enabled }),
    // Plugin bundles/icons are fetched with auth headers and handed to the
    // browser as blobs, so a bare asset URL is never requested unauthenticated.
    asset: (pluginName: string, assetFile: string) => get(pluginAssetPath(pluginName, assetFile)),
    // Exposed so the icon cache can key on the resolved asset path.
    assetUrl: pluginAssetPath,
    rpc: (pluginName: string, method: string, path: string, body?: unknown) =>
      authenticatedFetch(
        `/api/plugins/${encodeURIComponent(pluginName)}/rpc/${String(path).replace(/^\//, '')}`,
        {
          method: method || 'GET',
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      ),
  },

  browserUse: {
    status: () => get('/api/browser-use/status'),
    settings: () => get('/api/browser-use/settings'),
    saveSettings: (settings: unknown) => put('/api/browser-use/settings', settings),
    sessions: () => get('/api/browser-use/sessions'),
    stopSession: (sessionId: string) => post(`/api/browser-use/sessions/${sessionId}/stop`),
    deleteSession: (sessionId: string) => del(`/api/browser-use/sessions/${sessionId}`),
    sendInput: (sessionId: string, input: unknown) => post(`/api/browser-use/sessions/${sessionId}/input`, input),
    installRuntime: () => post('/api/browser-use/runtime/install'),
  },

  voice: {
    health: () => get('/api/voice/health'),
    transcribe: (formData: FormData, headers: Record<string, string> = {}) =>
      authenticatedFetch('/api/voice/transcribe', {
        method: 'POST',
        headers,
        body: formData,
      }),
    tts: (text: string, options: ApiRequestOptions = {}) => post('/api/voice/tts', { text }, options),
  },

};

// ---------------------------

//----------------- VOICE TRANSCRIPTION AND SPEECH ------------

/**
 * Builds a URL against the user's own OpenAI-compatible voice endpoint. Private to the
 * voice helpers below, which bypass the CloudCLI proxy when a base URL is configured.
 */
function voiceDirectUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

/**
 * Serializes the active voice configuration so callers can detect a settings change and
 * drop cached synthesized audio.
 */
export function voiceConfigSignature(): string {
  return JSON.stringify(readVoiceConfig());
}

/**
 * Transcribes recorded audio, posting directly to the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise going through the CloudCLI voice proxy.
 */
export function transcribeVoice(blob: Blob, filename: string): Promise<Response> {
  const config = readVoiceConfig();
  const body = new FormData();

  if (config.baseUrl.trim()) {
    body.append('file', blob, filename);
    body.append('model', config.sttModel || 'whisper-1');
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/transcriptions'), {
      method: 'POST',
      headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
      body,
    });
  }

  body.append('audio', blob, filename);
  return api.voice.transcribe(body, voiceConfigHeaders());
}

/**
 * Synthesizes speech for the given text, using the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise the CloudCLI voice proxy.
 */
export function synthesizeVoice(text: string, signal: AbortSignal): Promise<Response> {
  const config = readVoiceConfig();

  if (config.baseUrl.trim()) {
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/speech'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.ttsModel || 'tts-1',
        voice: config.ttsVoice || 'alloy',
        input: text,
        ...(config.ttsFormat.trim() ? { response_format: config.ttsFormat.trim() } : {}),
      }),
      signal,
    });
  }

  return api.voice.tts(text, { headers: voiceConfigHeaders(), signal });
}
