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
  AgentRuntimeControlCard,
  __resetAvailableProvidersCacheForTests,
} from '@/modules/agents/components/AgentRuntimeControlCard';
export type { AgentRuntimeControlCardProps } from '@/modules/agents/components/AgentRuntimeControlCard';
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
  __resetMegaVariantStoreForTests,
  getMegaVariantKey,
  MEGA_VARIANT_STORAGE_KEY,
  resolveActiveAgentMegaForm,
  resolveActiveAgentMegaFormId,
  setPreferredMegaVariant,
  togglePreferredMegaVariant,
  useMegaVariantMap,
} from '@/modules/agents/utils/megaVariantStore';
export type { MegaVariantMap } from '@/modules/agents/utils/megaVariantStore';
export {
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
  resolveDefaultEffortForModel,
  resolveDefaultModelForProvider,
  resolveEffectiveAgentRuntime,
  resolveProviderSelectableModels,
  toAgentProvider,
} from '@/modules/agents/types';
export type {
  AddProjectMemberInput,
  AgentArchivedProjectSummary,
  AgentAssignedTaskSummary,
  AgentHeroMegaForm,
  AgentProgressionFields,
  AgentProjectStatus,
  AgentProjectSummary,
  AgentProviderProbeWithModels,
  AgentRecord,
  AgentSessionHistoryEntry,
  AgentSessionHistorySwitchReason,
  AgentStatus,
  AgentTemplateRecord,
  AgentTemplatesResponse,
  AvailableProviderInfo,
  CloseTaskResult,
  CreateAgentInput,
  EvolveAgentResult,
  PokemonEvolutionEdge,
  PokemonEvolutionTrigger,
  ProjectMemberRecord,
  ProjectMemberRole,
  ProviderInstallProbe,
  ProviderModelOption,
  ResolvedAgentProgression,
  ResolvedAgentRuntime,
  SupportedAgentProvider,
  SwitchAgentProviderInput,
  SwitchAgentProviderResult,
  SwitchAgentProviderSummary,
  TaskCloseMode,
  UpdateAgentInput,
} from '@/modules/agents/types';
