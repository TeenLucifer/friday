export { default as Sidebar } from '@/modules/sidebar/Sidebar';
export {
  default as SidebarActivityRail,
  normalizeSidebarMode,
  type SidebarActivityRailProps,
  type SidebarMode,
} from '@/modules/sidebar/SidebarActivityRail';
export {
  default as SidebarQuotaPanel,
  SidebarQuotaHeaderActions,
} from '@/modules/sidebar/SidebarQuotaPanel';
export {
  useQuotaSnapshot,
  fetchQuotaSnapshot,
  resetQuotaStoreForTests,
} from '@/modules/sidebar/hooks/useQuotaSnapshot';
export { PixelDinoMark } from '@/modules/sidebar/FridayBrandLogo';
