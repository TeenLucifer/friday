export { default as Sidebar } from '@/modules/sidebar/Sidebar';
export {
  default as SidebarActivityRail,
  normalizeSidebarMode,
  resolveActiveRailItem,
  resolveSidebarSyncForDockPanel,
  type ActiveRailItem,
  type SidebarActivityRailProps,
  type SidebarMode,
} from '@/modules/sidebar/SidebarActivityRail';
export {
  default as QuotaBoardPanel,
} from '@/modules/sidebar/QuotaBoardPanel';
export {
  useQuotaSnapshot,
  fetchQuotaSnapshot,
  resetQuotaStoreForTests,
} from '@/modules/sidebar/hooks/useQuotaSnapshot';
export { PixelDinoMark } from '@/modules/sidebar/FridayBrandLogo';
