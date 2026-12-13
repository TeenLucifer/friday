import type { AgentRecord, AgentTemplateRecord, AgentTemplatesResponse, ProjectMemberRecord } from '@/modules/agents/types';
import { api, readApiJson } from '@/shared/api';
import {
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';

/** Notifies the roster and employee preview when a node template changes. */
export const AGENT_TEMPLATES_CHANGED_EVENT = 'friday:agent-templates-changed';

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

/** Narrowing helper that views an `AgentRecord` as an `AgentFullProfileRecord`. */
export function asFullAgentProfile(agent: AgentRecord): AgentFullProfileRecord {
  return agent as AgentFullProfileRecord;
}

/** Ensures an Agent record carries its canonical `peerId` (no v2 perspective rewriting). */
export function normalizeRemoteAgentRecord<T extends AgentRecord>(
  agent: T,
  requestedNodeId?: string | null,
): T {
  const canonicalNodeId = normalizePeerId(agent.nodeId || requestedNodeId);
  if (agent.nodeId === canonicalNodeId) {
    return agent;
  }
  return {
    ...agent,
    nodeId: canonicalNodeId,
  };
}

/** Ensures a project member record carries canonical `peerId` fields (no v2 perspective rewriting). */
export function normalizeRemoteProjectMemberRecord<T extends ProjectMemberRecord>(
  member: T,
  sourceNodeId?: string | null,
): T {
  const canonicalProjectNodeId = normalizePeerId(member.projectNodeId || sourceNodeId);
  const canonicalAgentNodeId = normalizePeerId(member.agentNodeId || sourceNodeId);
  if (
    member.projectNodeId === canonicalProjectNodeId
    && member.agentNodeId === canonicalAgentNodeId
    && (!member.agent || member.agent.nodeId === canonicalAgentNodeId)
  ) {
    return member;
  }
  return {
    ...member,
    projectNodeId: canonicalProjectNodeId,
    agentNodeId: canonicalAgentNodeId,
    ...(member.agent
      ? {
          agent: {
            ...member.agent,
            nodeId: normalizePeerId(member.agent.nodeId || canonicalAgentNodeId),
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

/** Resolves optional `nodeId` onto `undefined` for local node so `api.agents.*` omits the proxy prefix. */
function resolveRemoteNodeParam(nodeId?: string | null): string | undefined {
  const normalized = normalizePeerId(nodeId);
  return isRemoteNode(normalized) ? normalized : undefined;
}

/** Loads the selected node’s shared employee template for the preview and editor. */
export async function fetchAgentTemplates(nodeId?: string | null): Promise<AgentTemplatesResponse> {
  const response = await api.agents.listTemplates(resolveRemoteNodeParam(nodeId));
  const data = await readApiJson<AgentTemplatesResponse>(response);
  if (typeof data.globalTemplate?.content !== 'string') throw new Error('人员模板数据无效');
  return data;
}

/** Updates the global agent template (`PUT /api/agents/templates/global`). */
export async function saveGlobalAgentTemplate(
  content: string,
  nodeId?: string | null,
): Promise<AgentTemplateRecord> {
  const response = await api.agents.updateGlobalTemplate(content, resolveRemoteNodeParam(nodeId));
  const data = await readApiJson<{ template: AgentTemplateRecord }>(response);
  return data.template;
}

/** Fetches the full profile for an agent including `projects`, `archivedProjects`, and `assignedTasks` (`GET /api/agents/:id`). */
export async function fetchAgentProfile(
  agentId: string,
  nodeId?: string | null,
): Promise<AgentFullProfileRecord | null> {
  const response = await api.agents.get(agentId, resolveRemoteNodeParam(nodeId));
  const data = await readApiJson<{ agent?: AgentFullProfileRecord }>(response);
  return data.agent ? normalizeRemoteAgentRecord(data.agent, nodeId) : null;
}
