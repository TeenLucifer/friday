import type { AgentRecord, ProjectMemberRecord } from '@/modules/agents/types';
import { authenticatedFetch, readApiJson } from '@/shared/api';
import {
  fromTargetNodePerspective,
  isRemoteNodeId,
  normalizeNodeId,
  withNodeApiPrefix,
} from '@/shared/nodeRouting';

/** Custom window event dispatched whenever global or role templates are created, updated, or deleted. */
export const AGENT_TEMPLATES_CHANGED_EVENT = 'friday:agent-templates-changed';

/** Default curated role template names shown in the role template manager alongside custom roles. */
export const DEFAULT_ROLE_TEMPLATE_NAMES = ['工程全栈', '算法全栈', '项目验收'] as const;

export type AgentTemplateKind = 'global' | 'role';

/** Mirror of backend `AgentTemplateRecord` (stored in SQLite `workbench_agent_templates`). */
export type AgentTemplateRecord = {
  id: string;
  kind: AgentTemplateKind;
  roleName: string;
  content: string;
  sortOrder: number;
  agentCount?: number;
  updatedAt?: string;
  createdAt?: string;
};

/** Response envelope from `GET /api/agents/templates`. */
export type AgentTemplatesResponse = {
  globalTemplate: AgentTemplateRecord;
  roleTemplates: AgentTemplateRecord[];
};

/** Mirror of `AgentArchivedProjectSummary` returned inside `GET /api/agents/:id`. */
export type AgentArchivedProjectSummary = {
  projectId: string;
  projectNodeId: string;
  projectTitle: string;
  projectStatus: string;
  memberRole: string;
  joinedAt: string;
  unboundAt: string | null;
};

/** Mirror of `AgentAssignedTaskSummary` returned inside `GET /api/agents/:id`. */
export type AgentAssignedTaskSummary = {
  id: string;
  nodeId: string;
  parentId: string | null;
  parentTitle: string | null;
  title: string;
  status: string;
  priority: string;
  updatedAt: string;
};

/** Enriched Agent profile returned by `GET /api/agents/:id`. */
export type AgentFullProfileRecord = AgentRecord;

export type AgentDocumentFilename = 'AGENTS.md' | 'memory.md';

export type AgentFileContentResponse = {
  content: string;
  path: string;
};

export type SaveAgentFileResponse = {
  ok: boolean;
  path: string;
};

export type CreateRoleTemplateInput = {
  roleName: string;
  content: string;
  sortOrder?: number;
};

export type UpdateRoleTemplateInput = {
  newRoleName?: string;
  content?: string;
  sortOrder?: number;
  syncExistingAgents?: boolean;
};

/** Builds a local or remote-proxied `/api/...` URL using shared node routing. */
export function buildNodeApiUrl(apiPath: string, nodeId?: string | null): string {
  return withNodeApiPrefix(apiPath, nodeId);
}

/** Narrowing helper that views an `AgentRecord` as an `AgentFullProfileRecord`. */
export function asFullAgentProfile(agent: AgentRecord): AgentFullProfileRecord {
  return agent as AgentFullProfileRecord;
}

/**
 * Normalizes a proxied remote Agent payload so self-relative `'local'` / empty
 * node IDs are rewritten to `requestedNodeId` and `'hub'` is restored to `'local'`.
 */
export function normalizeRemoteAgentRecord<T extends AgentRecord>(
  agent: T,
  requestedNodeId?: string | null,
): T {
  const targetNodeId = normalizeNodeId(requestedNodeId);
  if (!isRemoteNodeId(targetNodeId)) {
    return agent;
  }

  return {
    ...agent,
    nodeId: fromTargetNodePerspective(agent.nodeId, targetNodeId),
    ...(Array.isArray(agent.projects)
      ? {
          projects: agent.projects.map((proj) => ({
            ...proj,
            projectNodeId: fromTargetNodePerspective(proj.projectNodeId, targetNodeId),
          })),
        }
      : {}),
    ...(Array.isArray(agent.archivedProjects)
      ? {
          archivedProjects: agent.archivedProjects.map((proj) => ({
            ...proj,
            projectNodeId: fromTargetNodePerspective(proj.projectNodeId, targetNodeId),
          })),
        }
      : {}),
    ...(Array.isArray(agent.assignedTasks)
      ? {
          assignedTasks: agent.assignedTasks.map((task) => ({
            ...task,
            nodeId: fromTargetNodePerspective(task.nodeId, targetNodeId),
          })),
        }
      : {}),
  };
}

/**
 * Normalizes a proxied project member record returned by `sourceNodeId` back into
 * the Hub's global node perspective (`'local'` -> `sourceNodeId`, `'hub'` -> `'local'`).
 */
export function normalizeRemoteProjectMemberRecord<T extends ProjectMemberRecord>(
  member: T,
  sourceNodeId?: string | null,
): T {
  const normalizedSource = normalizeNodeId(sourceNodeId);
  if (!isRemoteNodeId(normalizedSource)) {
    return member;
  }

  return {
    ...member,
    projectNodeId: fromTargetNodePerspective(member.projectNodeId, normalizedSource),
    agentNodeId: fromTargetNodePerspective(member.agentNodeId, normalizedSource),
    ...(member.agent
      ? {
          agent: {
            ...member.agent,
            nodeId: fromTargetNodePerspective(member.agent.nodeId, normalizedSource),
          },
        }
      : {}),
  };
}

/** Broadcasts a global event so TeamBoard, AgentCreateModal, and Sidebar panels refresh templates immediately. */
export function dispatchAgentTemplatesChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AGENT_TEMPLATES_CHANGED_EVENT));
}

/** Fetches both the global template and all role templates (`GET /api/agents/templates`). */
export async function fetchAgentTemplates(nodeId?: string | null): Promise<AgentTemplatesResponse> {
  const response = await authenticatedFetch(buildNodeApiUrl('/api/agents/templates', nodeId));
  const data = await readApiJson<{
    globalTemplate?: AgentTemplateRecord;
    roleTemplates?: AgentTemplateRecord[];
  }>(response);
  return {
    globalTemplate: data.globalTemplate ?? {
      id: 'global',
      kind: 'global',
      roleName: '',
      content: '',
      sortOrder: 0,
      updatedAt: '',
    },
    roleTemplates: Array.isArray(data.roleTemplates) ? data.roleTemplates : [],
  };
}

/** Updates the global agent template (`PUT /api/agents/templates/global`). */
export async function saveGlobalAgentTemplate(
  content: string,
  nodeId?: string | null,
): Promise<AgentTemplateRecord> {
  const response = await authenticatedFetch(buildNodeApiUrl('/api/agents/templates/global', nodeId), {
    method: 'PUT',
    body: JSON.stringify({ content }),
  });
  const data = await readApiJson<{ template: AgentTemplateRecord }>(response);
  return data.template;
}

/** Creates a new role template (`POST /api/agents/templates/roles`). */
export async function createRoleAgentTemplate(
  input: CreateRoleTemplateInput,
  nodeId?: string | null,
): Promise<AgentTemplateRecord> {
  const response = await authenticatedFetch(buildNodeApiUrl('/api/agents/templates/roles', nodeId), {
    method: 'POST',
    body: JSON.stringify(input),
  });
  const data = await readApiJson<{ template: AgentTemplateRecord }>(response);
  return data.template;
}

/** Updates or renames an existing role template (`PUT /api/agents/templates/roles/:roleName`). */
export async function updateRoleAgentTemplate(
  roleName: string,
  input: UpdateRoleTemplateInput,
  nodeId?: string | null,
): Promise<AgentTemplateRecord> {
  const encodedRole = encodeURIComponent(roleName);
  const response = await authenticatedFetch(
    buildNodeApiUrl(`/api/agents/templates/roles/${encodedRole}`, nodeId),
    {
      method: 'PUT',
      body: JSON.stringify(input),
    },
  );
  const data = await readApiJson<{ template: AgentTemplateRecord }>(response);
  return data.template;
}

/** Deletes a role template (`DELETE /api/agents/templates/roles/:roleName`). */
export async function deleteRoleAgentTemplate(
  roleName: string,
  nodeId?: string | null,
): Promise<{ ok: boolean }> {
  const encodedRole = encodeURIComponent(roleName);
  const response = await authenticatedFetch(
    buildNodeApiUrl(`/api/agents/templates/roles/${encodedRole}`, nodeId),
    {
      method: 'DELETE',
    },
  );
  return readApiJson<{ ok: boolean }>(response);
}

/** Fetches the full profile for an agent including `projects`, `archivedProjects`, and `assignedTasks` (`GET /api/agents/:id`). */
export async function fetchAgentProfile(
  agentId: string,
  nodeId?: string | null,
): Promise<AgentFullProfileRecord | null> {
  const response = await authenticatedFetch(
    buildNodeApiUrl(`/api/agents/${encodeURIComponent(agentId)}`, nodeId),
  );
  const data = await readApiJson<{ agent?: AgentFullProfileRecord }>(response);
  return data.agent ? normalizeRemoteAgentRecord(data.agent, nodeId) : null;
}

/** Reads an agent workspace Markdown document (`AGENTS.md` or `memory.md`) (`GET /api/agents/:id/files/:filename`). */
export async function fetchAgentFile(
  agentId: string,
  filename: AgentDocumentFilename,
  nodeId?: string | null,
): Promise<AgentFileContentResponse> {
  const response = await authenticatedFetch(
    buildNodeApiUrl(
      `/api/agents/${encodeURIComponent(agentId)}/files/${encodeURIComponent(filename)}`,
      nodeId,
    ),
  );
  const data = await readApiJson<{ content?: string; path?: string }>(response);
  return {
    content: typeof data.content === 'string' ? data.content : '',
    path: typeof data.path === 'string' ? data.path : filename,
  };
}

/** Writes an agent workspace Markdown document (`AGENTS.md` or `memory.md`) (`PUT /api/agents/:id/files/:filename`). */
export async function saveAgentFile(
  agentId: string,
  filename: AgentDocumentFilename,
  content: string,
  nodeId?: string | null,
): Promise<SaveAgentFileResponse> {
  const response = await authenticatedFetch(
    buildNodeApiUrl(
      `/api/agents/${encodeURIComponent(agentId)}/files/${encodeURIComponent(filename)}`,
      nodeId,
    ),
    {
      method: 'PUT',
      body: JSON.stringify({ content }),
    },
  );
  const data = await readApiJson<{ ok?: boolean; path?: string }>(response);
  return {
    ok: data.ok !== false,
    path: typeof data.path === 'string' ? data.path : filename,
  };
}
