/**
 * The shared UI primitives.
 *
 * The rule is that a component earns a place here once a second feature module
 * renders it. Card, Collapsible and Shimmer currently have consumers in the chat
 * module only, and they stay anyway: 16 files across six modules hand-roll their
 * own expand/collapse state today, and moving Collapsible into chat/ would put
 * it behind a module boundary that makes it unreachable to the five modules with
 * the clearest use for it. The two-module rule is a bar for admission, not a
 * trigger for eviction.
 *
 * PromptInput, Reasoning, Queue and Confirmation did move out, on a different
 * test: they are not primitives at all but chat-domain compositions — the
 * composer form, the assistant-reasoning disclosure, the tool todo list and the
 * inline tool-permission request — with chat vocabulary in their prop names and
 * no plausible second consumer. Alert went with Confirmation, which was its only
 * importer and the reason it existed.
 */

export { Button, buttonVariants } from '@/shared/ui/Button';
export { Command, CommandInput, CommandList, CommandEmpty, CommandGroup, CommandItem } from '@/shared/ui/Command';
export {
  AppContextMenu,
  useContextMenu,
  type AppContextMenuProps,
  type ContextMenuActionItem,
  type ContextMenuAnchor,
  type ContextMenuItem,
  type ContextMenuLabelItem,
  type ContextMenuSeparatorItem,
  type ContextMenuState,
} from '@/shared/ui/ContextMenu';
export {
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  type ConfirmDialogProps,
} from '@/shared/ui/Dialog';
export {
  FridayPokemonLogo,
  type FridayPokemonLogoProps,
} from '@/shared/ui/FridayPokemonLogo';
export {
  FridaySelect,
  type FridaySelectOption,
  type FridaySelectProps,
} from '@/shared/ui/FridaySelect';
export {
  ImageLightboxModal,
  type ImageLightboxModalProps,
  type LightboxImageItem,
} from '@/shared/ui/ImageLightboxModal';
export {
  ImeField,
  ImeInput,
  ImeTextarea,
  type ImeFieldProps,
  type ImeInputProps,
  type ImeTextareaProps,
} from '@/shared/ui/ImeField';
export {
  DEFAULT_SAFARI_COMPOSITION_END_GRACE_MS,
  canBackgroundStealFocus,
  focusIfNotComposing,
  getActiveImeElement,
  installGlobalImeGuard,
  isImeComposing,
  isImeComposingEvent,
  onImeStateChange,
  type ImeGuardState,
} from '@/shared/ui/imeGuard';
export { Input } from '@/shared/ui/Input';
export {
  acquireScrollLock,
  broadcastContextMenuOpen,
  closeOtherContextMenus,
  getActiveScrollLockCount,
  getOverlayStackSnapshot,
  isOverlayTop,
  isTopOverlayOfKind,
  registerOverlayLayer,
  releaseScrollLock,
  restoreFocusSafely,
  subscribeContextMenuOpen,
  useOverlayLayer,
  type OverlayCloseReason,
  type OverlayLayerKind,
  type OverlayLayerRegistration,
  type UseOverlayLayerOptions,
} from '@/shared/ui/overlayStack';
export {
  createProgrammaticScrollTracker,
  type InstantScrollMarkInput,
  type ProgrammaticScrollSource,
  type ProgrammaticScrollTracker,
  type ProgrammaticScrollTrackerOptions,
  type ScrollClassification,
  type ScrollMetrics,
  type SmoothScrollMarkInput,
} from '@/shared/ui/programmaticScrollMarks';
export {
  getProviderBadgeClass,
  getProviderDisplayLabel,
  LLM_PROVIDER_DISPLAY_META,
  LLMProviderLogo,
  MANAGED_AGENT_PROVIDER_ORDER,
  type LLMProviderDisplayMeta,
} from '@/shared/ui/LLMProviderLogo';
export {
  PixelDinoMark,
  PixelPokeBallBrandMark,
  POKEBALL_BELT_PATH,
  POKEBALL_GLINT_PATH,
  POKEBALL_HIGHLIGHT_PATH,
  POKEBALL_LOWER_PATH,
  POKEBALL_LOWER_SHADE_PATH,
  POKEBALL_MONO_PATH,
  POKEBALL_OUTLINE_PATH,
  POKEBALL_UPPER_PATH,
  type PixelPokeBallBrandMarkProps,
} from '@/shared/ui/PixelDinoMark';
export {
  PixelAtIcon,
  PixelBusyMatrix,
  PixelChatIcon,
  PixelChevronsLeftIcon,
  PixelChevronsRightIcon,
  PixelCloseIcon,
  PixelCursor,
  PixelExpBar,
  PixelFolderIcon,
  PixelImageIcon,
  PixelKanbanIcon,
  PixelPinIcon,
  PixelPinOffIcon,
  PixelPlusIcon,
  PixelPokeBallIcon,
  PixelPokedexIcon,
  PixelQuotaIcon,
  PixelRailBagIcon,
  PixelRailChatIcon,
  PixelRailDexIcon,
  PixelRailGaugeIcon,
  PixelRailTerminalIcon,
  PixelSearchIcon,
  PixelSendIcon,
  PixelTaskIcon,
  PixelTerminalIcon,
  PixelUsersIcon,
  type PixelExpBarProps,
  type PixelIconProps,
} from '@/shared/ui/PixelIcons';
export { PokemonTypeBadge, type PokemonTypeBadgeProps } from '@/shared/ui/PokemonTypeBadge';
export {
  DEFAULT_MAX_SEARCH_MATCHES,
  DEFAULT_SEARCH_ACTIVE_HIGHLIGHT_NAME,
  DEFAULT_SEARCH_MATCH_HIGHLIGHT_NAME,
  applyTextSearchHighlights,
  clearTextSearchHighlights,
  collectTextSearchMatches,
  isCssCustomHighlightSupported,
  scrollSearchRangeIntoView,
  type ApplyTextSearchHighlightsOptions,
  type ApplyTextSearchHighlightsResult,
  type ClearTextSearchHighlightsOptions,
  type CollectTextSearchMatchesOptions,
} from '@/shared/ui/textSearchHighlights';
