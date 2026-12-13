export {
  AgentActionConfirmModal,
  buildAgentContextMenuItems,
  isCoordinatorAgent,
} from '@/modules/agents/agentContextMenu';
export type {
  AgentActionConfirmModalProps,
  AgentPendingConfirmAction,
  BuildAgentContextMenuOptions,
} from '@/modules/agents/agentContextMenu';
export { AgentsProvider, useAgents, useAgentsOptional } from '@/modules/agents/AgentsContext';
export type { AgentsContextValue } from '@/modules/agents/AgentsContext';
export { default as AgentCreateModal } from '@/modules/agents/AgentCreateModal';
export type { AgentCreateModalProps } from '@/modules/agents/AgentCreateModal';
export { default as AgentDetailDrawer } from '@/modules/agents/AgentDetailDrawer';
export type { AgentDetailDrawerProps } from '@/modules/agents/AgentDetailDrawer';
export { default as AgentEditModal } from '@/modules/agents/AgentEditModal';
export type { AgentEditModalProps } from '@/modules/agents/AgentEditModal';
export {
  default as AgentSwitchProviderModal,
  __resetAvailableProvidersCacheForTests,
} from '@/modules/agents/AgentSwitchProviderModal';
export type { AgentSwitchProviderModalProps } from '@/modules/agents/AgentSwitchProviderModal';
export {
  default as GlobalAutoEvolutionWatcher,
  addDismissedAutoEvolutionKey,
  buildAutoEvolutionDismissKey,
  DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY,
  readDismissedAutoEvolutionKeys,
} from '@/modules/agents/GlobalAutoEvolutionWatcher';
export {
  default as PokedexPanel,
  collectPreEvolutionAncestors,
  formatPokedexEvolutionChain,
} from '@/modules/agents/PokedexPanel';
export {
  default as PokemonEvolutionModal,
  EVOLUTION_STAGE_TIMINGS_MS,
} from '@/modules/agents/PokemonEvolutionModal';
export type {
  EvolutionCutsceneStage,
  PokemonEvolutionModalProps,
} from '@/modules/agents/PokemonEvolutionModal';
export { default as ProjectMembersPopover } from '@/modules/agents/ProjectMembersPopover';
export type { ProjectMembersPopoverProps } from '@/modules/agents/ProjectMembersPopover';
export { default as SidebarAgentsPanel } from '@/modules/agents/SidebarAgentsPanel';
export type { SidebarAgentsPanelProps } from '@/modules/agents/SidebarAgentsPanel';
export { default as TeamBoard } from '@/modules/agents/TeamBoard';
export type { TeamBoardProps } from '@/modules/agents/TeamBoard';
export {
  AGENT_ROLE_PRESETS,
  AgentProviderSwitchError,
  formatCompactTokens,
  getEvolutionTriggerLabel,
  getProjectMemberKey,
  isAgentBusyConfirmError,
  isSupportedAgentProvider,
  joinAgentPath,
  normalizeProviderProbeList,
  normalizeSessionHistoryList,
  resolveAgentLiveStatus,
  resolveAgentPokemonSpec,
  resolveAgentProgression,
  toAgentProvider,
} from '@/modules/agents/types';
export type {
  AddProjectMemberInput,
  AgentArchivedProjectSummary,
  AgentAssignedTaskSummary,
  AgentProgressionFields,
  AgentProjectStatus,
  AgentProjectSummary,
  AgentRecord,
  AgentSessionHistoryEntry,
  AgentSessionHistorySwitchReason,
  AgentStatus,
  AgentTemplateRecord,
  AgentTemplatesResponse,
  CloseTaskResult,
  CreateAgentInput,
  EvolveAgentResult,
  PokemonEvolutionEdge,
  PokemonEvolutionTrigger,
  ProjectMemberRecord,
  ProjectMemberRole,
  ProviderInstallProbe,
  ResolvedAgentProgression,
  SupportedAgentProvider,
  SwitchAgentProviderInput,
  SwitchAgentProviderResult,
  SwitchAgentProviderSummary,
  TaskCloseMode,
  UpdateAgentInput,
} from '@/modules/agents/types';
