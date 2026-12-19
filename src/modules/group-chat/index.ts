export {
  formatQuotedReplyPrefix,
  usePublishedAgentsSnapshot,
} from '@/modules/group-chat/chatContextMenuHelpers';
export { useTasksSafe } from '@/modules/group-chat/useTasksSafe';
export {
  buildAgentAvatarIndex,
  EMPTY_AGENT_AVATAR_INDEX,
  hydrateChannelWithAgentAvatarIndex,
  hydrateMembersWithAgentAvatarIndex,
  isArchivedAgentTarget,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  normalizeAvatarNodeId,
  type AgentAvatarIndex,
  type AgentAvatarSourceRecord,
  type AuthoritativeAgentMeta,
  type BuildAgentAvatarIndexOptions,
} from '@/modules/group-chat/agentAvatarIndex';
export {
  clearAssetImageUrlCache,
  extractCloudCliAssetImageFilename,
  isImageArtifactPath,
  loadAuthenticatedArtifactImageUrl,
  loadAuthenticatedChatImageUrl,
  loadAuthenticatedSyncBlobUrl,
} from '@/modules/group-chat/chatImageAssets';
export {
  aggregateTaskRoster,
  getTaskStatusLabel,
  groupSessionMembersByTask,
  type AggregatedTaskMember,
  type GroupedSessionRoster,
  type GroupedTaskRoster,
  type SessionMemberItem,
  type TaskRosterStatus,
  type TaskSessionGroup,
} from '@/modules/group-chat/taskMemberAggregation';
export {
  FRIDAY_GROUP_MESSAGE_DELETED_EVENT,
  GROUP_MAIN_CHANNEL_ID,
  GroupChatProvider,
  useGroupChat,
  useGroupChatDrafts,
  useGroupChatDraftsOptional,
  useGroupChatOptional,
} from '@/modules/group-chat/context/GroupChatContext';
export type {
  ChannelComposerDraft,
  ChatFilesDrawerRequest,
  ChatHistoryBrowseState,
  ChatMessageSearchRequest,
  DeleteGroupMessageEventDetail,
  DeleteGroupMessageResult,
  GroupChatContextValue,
  GroupChatDraftsContextValue,
  PendingChatImage,
  PendingOutgoingMessage,
  SelectedComposerMention,
  SendMessageOptions,
  SendNoticeState,
  StartDmTarget,
} from '@/modules/group-chat/context/GroupChatContext';
export {
  formatOwnerDisplayName,
  getMemberBusyKey,
  isAgentToAgentDmChannel,
  isArchivedProjectChannel,
  isProjectGroupChannel,
  resolveBusyChannelByMember,
  resolveChannelDisplay,
  resolveParticipantStatus,
  resolveProjectChannelBadgeSeed,
  resolveProjectChannelTarget,
  stripMarkdownForPreview,
  type ChannelDisplayInfo,
  type ParticipantLiveStatus,
  type ProjectChannelTarget,
  type ResolveParticipantStatusOptions,
} from '@/modules/group-chat/channelDisplay';
export {
  getGymBadgeRegionForValue,
  GroupChannelAvatar,
  GYM_BADGE_OPTIONS,
  GYM_BADGE_REGIONS,
  KANTO_GYM_BADGE_OPTIONS,
  LEAGUE_BADGE_OPTION,
  MasterBallAvatar,
  parseProjectAvatar,
  PIXEL_BALL_OPTIONS,
  PIXEL_ITEM_OPTIONS,
  PIXEL_STONE_OPTIONS,
  PIXEL_TYPE_OPTIONS,
  PixelBusyMatrix,
  PokeBallAvatar,
  PokemonAvatar,
  ProjectAvatar,
  ProjectBallAvatar,
  readAvatarPokemonId,
  readChannelAvatar,
  resolveParticipantAvatarPokemonId,
  TOTAL_NON_POKEMON_EMBLEM_COUNT,
  UserAvatar,
} from '@/modules/group-chat/GroupChatAvatar';
export type {
  AvatarSize,
  GymBadgeKey,
  GymBadgeOption,
  GymBadgeRegionGroup,
  GymBadgeRegionKey,
  ParsedProjectAvatar,
  PixelBallId,
  PixelBallKey,
  PixelBallOption,
  PixelItemId,
  PixelItemKey,
  PixelItemOption,
  PixelStoneId,
  PixelStoneKey,
  PixelStoneOption,
  PixelTypeId,
  PixelTypeKey,
  PixelTypeOption,
  ProjectAvatarProps,
  ProjectBadgeId,
  ProjectBadgeKey,
  ProjectEmblemCategoryKey,
} from '@/modules/group-chat/GroupChatAvatar';
export { PokemonAvatarPickerModal } from '@/modules/group-chat/PokemonAvatarPickerModal';
export type { PokemonAvatarPickerModalProps } from '@/modules/group-chat/PokemonAvatarPickerModal';
export { GroupChatComposerNameplate } from '@/modules/group-chat/GroupChatComposer';
export type {
  ComposerBusyActor,
  ComposerBusyStatus,
  GroupChatComposerNameplateProps,
} from '@/modules/group-chat/GroupChatComposer';
export {
  HIDDEN_CHANNELS_STORAGE_KEY,
  hideChannel,
  isChannelHidden,
  unhideChannel,
  unhideChannels,
  useHiddenChannels,
  type HiddenChannelEntry,
  type HiddenChannelsMap,
} from '@/modules/group-chat/hiddenChannelsStore';
export {
  PINNED_CHANNELS_STORAGE_KEY,
  togglePinnedDmChannel,
  unpinDmChannel,
  usePinnedDmChannels,
} from '@/modules/group-chat/pinnedChannelsStore';
export { GroupChatChannelSidebar } from '@/modules/group-chat/GroupChatChannelSidebar';
export { formatCompactNodeTag, GroupChatMembersSidebar } from '@/modules/group-chat/GroupChatMembersSidebar';
export {
  buildMentionCandidates,
  filterMentionCandidates,
  findActiveMentionQuery,
  GroupChatMentionMenu,
} from '@/modules/group-chat/GroupChatMentionMenu';
export {
  GroupChatSearchPanel,
  renderHighlightedSnippet,
  type GroupChatSearchPanelProps,
  type SearchSenderOption,
  type SearchTimeRange,
} from '@/modules/group-chat/GroupChatSearchPanel';
export { GroupChatMessageCard } from '@/modules/group-chat/GroupChatMessageCard';
export { GroupChatPanel, GroupChatSidebar } from '@/modules/group-chat/GroupChatSidebar';
export type { GroupChatPanelProps } from '@/modules/group-chat/GroupChatSidebar';
export {
  ALL_MENTION_ID,
  buildOfflineRemoteNodeIdSet,
  doesStructuredMentionMatchMember,
  formatStructuredMentionPreview,
  formatStructuredMentionToken,
  hasStructuredMentionPlaceholder,
  isRemoteNodeOffline,
  isStructuredMentionId,
  mergeChatNodeStatuses,
  parseStructuredMentionId,
  resolveNodeMachineBadge,
  resolvePreferredStructuredMentionId,
  resolveStructuredMentionBadge,
  resolveStructuredMentionBadges,
  STRUCTURED_MENTION_TOKEN_REGEX,
  USER_GLOBAL_MENTION_ID,
  type ParsedStructuredMention,
  type ResolvedStructuredMentionBadge,
  type ResolveStructuredMentionContext,
} from '@/modules/group-chat/structuredMentions';
export { GroupChatToastContainer } from '@/modules/group-chat/GroupChatToastContainer';
export {
  AGENT_POKEMON_POOL,
  FRIDAY_POKEMON,
  getPokemonAvatarById,
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
  hashAvatarKey,
  POKEDEX_TOTAL_COUNT,
  POKEMON_EASTER_EGG_TITLES,
  USER_AVATAR_SRC,
} from '@/modules/group-chat/pokemonAvatars';
export type { PokemonAvatarSpec } from '@/modules/group-chat/pokemonAvatars';
export {
  getPokemonChineseName,
  POKEMON_CHINESE_NAMES,
} from '@/modules/group-chat/pokemonChineseNames';
export {
  getPokemonEnglishName,
  POKEMON_ENGLISH_NAMES,
} from '@/modules/group-chat/pokemonEnglishNames';
