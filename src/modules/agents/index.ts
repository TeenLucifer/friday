export { AgentsProvider, useAgents, useAgentsOptional } from '@/modules/agents/AgentsContext';
export type { AgentsContextValue } from '@/modules/agents/AgentsContext';
export { default as AgentCreateModal } from '@/modules/agents/AgentCreateModal';
export type { AgentCreateModalProps } from '@/modules/agents/AgentCreateModal';
export { default as AgentEditModal } from '@/modules/agents/AgentEditModal';
export type { AgentEditModalProps } from '@/modules/agents/AgentEditModal';
export { default as ProjectMembersPopover } from '@/modules/agents/ProjectMembersPopover';
export type { ProjectMembersPopoverProps } from '@/modules/agents/ProjectMembersPopover';
export { default as SidebarAgentsPanel } from '@/modules/agents/SidebarAgentsPanel';
export type { SidebarAgentsPanelProps } from '@/modules/agents/SidebarAgentsPanel';
export { default as TeamBoard } from '@/modules/agents/TeamBoard';
export {
  AGENT_ROLE_PRESETS,
  getProjectMemberKey,
  joinAgentPath,
  resolveAgentLiveStatus,
  resolveAgentPokemonSpec,
  toAgentProvider,
} from '@/modules/agents/types';
export type {
  AddProjectMemberInput,
  AgentArchivedProjectSummary,
  AgentAssignedTaskSummary,
  AgentProjectStatus,
  AgentProjectSummary,
  AgentRecord,
  AgentStatus,
  AgentTemplateRecord,
  AgentTemplatesResponse,
  CloseTaskResult,
  CreateAgentInput,
  ProjectMemberRecord,
  ProjectMemberRole,
  TaskCloseMode,
  UpdateAgentInput,
} from '@/modules/agents/types';
