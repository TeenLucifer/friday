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
  isAutoEvolutionBlockedByUi,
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
export { default as TeamBoard } from '@/modules/agents/TeamBoard';
export type { TeamBoardProps } from '@/modules/agents/TeamBoard';
export {
  __resetMegaVariantStoreForTests,
  getMegaVariantKey,
  MEGA_VARIANT_STORAGE_KEY,
  resolveActiveAgentDisplayAvatarId,
  resolveActiveAgentMegaForm,
  resolveActiveAgentMegaFormId,
  setPreferredMegaVariant,
  setPreferredShinyVariant,
  SHINY_VARIANT_STORAGE_KEY,
  togglePreferredMegaVariant,
  togglePreferredShinyVariant,
  useMegaVariantMap,
  useShinyVariantMap,
} from '@/shared/megaVariantStore';
export type { MegaVariantMap, ShinyVariantMap } from '@/shared/megaVariantStore';
export {
  AgentProviderSwitchError,
  formatCompactTokens,
  formatServiceTierLabel,
  getEvolutionTriggerLabel,
  getProjectMemberKey,
  isAcceleratedServiceTier,
  isAgentBusyConfirmError,
  isSupportedAgentProvider,
  joinAgentPath,
  normalizeProviderProbeList,
  normalizeServiceTier,
  normalizeSessionHistoryList,
  resolveAgentLiveStatus,
  resolveAgentPokemonSpec,
  resolveAgentProgression,
  resolveDefaultEffortForModel,
  resolveDefaultModelForProvider,
  resolveDefaultServiceTierForModel,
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
  AgentProviderModelOption,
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
  ProviderServiceTierOption,
  ResolvedAgentProgression,
  ResolvedAgentRuntime,
  ServiceTierSource,
  SupportedAgentProvider,
  SwitchAgentProviderInput,
  SwitchAgentProviderResult,
  SwitchAgentProviderSummary,
  TaskCloseMode,
  UpdateAgentInput,
} from '@/modules/agents/types';
