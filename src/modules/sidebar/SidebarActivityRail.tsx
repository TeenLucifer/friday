import { cloneElement, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactElement, ReactNode } from 'react';
import { Settings } from 'lucide-react';

import { useGroupChatOptional } from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import NeedsYouInboxDrawer from '@/modules/sidebar/NeedsYouInboxDrawer';
import SidebarNodeSwitcherMenu from '@/modules/sidebar/SidebarNodeSwitcherMenu';
import {
  aggregateNeedsYouItems,
  buildNeedsYouAgentKey,
  buildNeedsYouNodeProviderKey,
  fetchNeedsYouQuotaSnapshot,
  getNeedsYouAckKey,
  useNeedsYouQuotaSnapshot,
  type NeedsYouAggregationResult,
  type NeedsYouCategory,
  type NeedsYouItem,
} from '@/shared/needsYouAggregation';
import { normalizePeerId } from '@/shared/nodeRouting';
import {
  PixelRailBagIcon,
  PixelRailChatIcon,
  PixelRailDexIcon,
  PixelRailGaugeIcon,
  PixelRailTerminalIcon,
} from '@/shared/ui';

export type SidebarMode = 'chat' | 'tasks' | 'files';
export type ActiveRailItem = 'pokedex' | 'quota' | 'chat' | 'tasks' | 'files' | null;

/** Normalizes any persisted/legacy Activity Rail tab value onto the canonical 3-mode union (`chat` | `tasks` | `files`). */
export function normalizeSidebarMode(raw: unknown): SidebarMode {
  if (raw === 'chat') return 'chat';
  if (raw === 'files') return 'files';
  return 'tasks';
}

/**
 * Resolves the single mutually-exclusive active icon on the left Activity Rail:
 * 1. Active `pokedex-board` Dockview tab exclusively highlights `pokedex`.
 * 2. Active `quota-board` Dockview tab exclusively highlights `quota`.
 * 3. Expanded drawer highlights its active drawer mode (`chat` / `tasks` / `files`).
 * 4. Collapsed drawer mirrors the active primary workspace panel (`groupChat` / `kanban` / `files`);
 *    on `terminal` / `home` / `null` with drawer collapsed, zero icons are highlighted.
 */
export function resolveActiveRailItem({
  activeDockPanel,
  sidebarVisible,
  sidebarMode,
  hasGroupChat = true,
}: {
  activeDockPanel: string | null;
  sidebarVisible: boolean;
  sidebarMode: SidebarMode | string;
  hasGroupChat?: boolean;
}): ActiveRailItem {
  if (activeDockPanel === 'pokedex-board') return 'pokedex';
  if (activeDockPanel === 'quota-board') return 'quota';

  if (sidebarVisible) {
    const normalized = normalizeSidebarMode(sidebarMode);
    return !hasGroupChat && normalized === 'chat' ? 'tasks' : normalized;
  }

  if (activeDockPanel === 'groupChat' && hasGroupChat) return 'chat';
  if (activeDockPanel === 'kanban') return 'tasks';
  if (activeDockPanel === 'files') return 'files';
  return null;
}

/**
 * Resolves the target sidebar drawer mode when the right Dockview switches
 * to a primary singleton panel.
 */
export function resolveSidebarSyncForDockPanel(
  component: string | null | undefined,
  hasGroupChat: boolean,
): { mode: SidebarMode } | null {
  if (component === 'groupChat') {
    return hasGroupChat ? { mode: 'chat' } : null;
  }
  if (component === 'kanban') {
    return { mode: 'tasks' };
  }
  if (component === 'files') {
    return { mode: 'files' };
  }
  return null;
}

type RailIconButtonProps = {
  testId: string;
  label: string;
  title?: string;
  active?: boolean;
  activeBarTestId?: string;
  onClick: () => void;
  children: ReactNode;
  item?: RailItem;
  lifted?: boolean;
  translate?: number;
};

function RailIconButton({
  testId,
  label,
  title,
  active,
  activeBarTestId,
  onClick,
  children,
  item,
  lifted,
  translate,
}: RailIconButtonProps) {
  const isToggle = active !== undefined;
  return (
    <button
      type="button"
      data-testid={testId}
      data-rail-item={item}
      data-rail-lifted={lifted || undefined}
      style={translate !== undefined
        ? { transform: `translateY(${translate}px) scale(${lifted ? 1.08 : 1})` }
        : undefined}
      data-active={active ? 'true' : undefined}
      aria-label={label}
      {...(isToggle ? { 'aria-pressed': active } : {})}
      title={title ?? label}
      onClick={onClick}
      className={`friday-rail-entry touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] ${lifted
        ? 'z-20 cursor-grabbing bg-[var(--surface-rail)] shadow-lg ring-2 ring-[var(--gba-blue)]'
        : translate === undefined ? 'active:translate-y-px' : 'motion-safe:transition-transform motion-safe:duration-150'}`}
    >
      {active && activeBarTestId && (
        <span
          aria-hidden="true"
          data-testid={activeBarTestId}
          className="sr-only"
        />
      )}
      {children}
    </button>
  );
}

export type SidebarActivityRailProps = {
  activeMode: SidebarMode | string;
  sidebarVisible: boolean;
  activeDockPanel?: string | null;
  activeTerminalCount?: number;
  isDarkMode?: boolean;
  onSelectMode: (mode: SidebarMode) => void;
  onOpenQuotaBoard?: () => void;
  onOpenPokedexBoard?: () => void;
  onNewTerminal: () => void;
  onToggleSidebar: () => void;
  onToggleTheme?: () => void;
  onOpenSettings?: () => void;
};

function PixelRailFilesIcon({ className = 'h-6 w-6 shrink-0' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={className}
    >
      {/* Crisp GBA pixel folder icon matching the 24px full-color rail icon set */}
      <path d="M2 3h5v1h1v1h6v1h1v7h-1v1H2v-1H1V4h1V3z" fill="#1E2028" />
      <path d="M2 4h4v1h1v1H2V4z" fill="#F2B84B" />
      <path d="M2 6h12v1H2V6z" fill="#FFD978" />
      <path d="M2 7h12v5H2V7z" fill="#E8A236" />
      <path d="M2 12h12v1H2v-1z" fill="#B8741E" />
      <rect x="3" y="8" width="2" height="1" fill="#FFE8A3" />
    </svg>
  );
}

function PixelNeedsYouBellIcon({
  className = 'h-[18px] w-[18px] shrink-0',
  hasAlerts = false,
}: {
  className?: string;
  hasAlerts?: boolean;
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M7 2h2v1h2v1h1v4h1v2h1v2H2v-2h1V8h1V4h1V3h2V2z"
        fill={hasAlerts ? '#E8A236' : 'currentColor'}
      />
      <rect x="6" y="13" width="4" height="1" fill={hasAlerts ? '#B8741E' : 'currentColor'} />
      <rect x="7" y="14" width="2" height="1" fill={hasAlerts ? '#B8741E' : 'currentColor'} />
      {hasAlerts && <rect x="6" y="4" width="2" height="3" fill="#FFE8A3" />}
    </svg>
  );
}

const RAIL_ORDER_KEY = 'friday:sidebar:rail-order:v1';
const NEEDS_YOU_SEEN_STORAGE_KEY = 'friday:needs-you:seen:v1';
const NEEDS_YOU_DISMISSED_STORAGE_KEY = 'friday:needs-you:dismissed:v1';
const NEEDS_YOU_MAX_STORED_ACK_KEYS = 200;
const RAIL_ITEMS = ['chat', 'tasks', 'files', 'quota', 'pokedex', 'terminal'] as const;

function readNeedsYouAckKeyList(storageKey: string): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (typeof entry !== 'string' || !entry || seen.has(entry)) continue;
      seen.add(entry);
      deduped.push(entry);
    }
    return deduped.length > NEEDS_YOU_MAX_STORED_ACK_KEYS
      ? deduped.slice(-NEEDS_YOU_MAX_STORED_ACK_KEYS)
      : deduped;
  } catch {
    // Gracefully degrade when localStorage is unavailable or corrupted.
    return [];
  }
}

function mergeNeedsYouAckKeyList(prev: readonly string[], additions: readonly string[]): string[] {
  if (additions.length === 0) return prev as string[];
  const existing = new Set(prev);
  const toAdd: string[] = [];
  for (const key of additions) {
    if (!key || existing.has(key)) continue;
    existing.add(key);
    toAdd.push(key);
  }
  if (toAdd.length === 0) return prev as string[];
  const combined = [...prev, ...toAdd];
  return combined.length > NEEDS_YOU_MAX_STORED_ACK_KEYS
    ? combined.slice(-NEEDS_YOU_MAX_STORED_ACK_KEYS)
    : combined;
}

function writeNeedsYouAckKeyList(storageKey: string, keys: readonly string[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(storageKey, JSON.stringify(keys));
  } catch {
    // Gracefully degrade to in-memory state when localStorage is unavailable or full.
  }
}

function filterAggregationByDismissed(
  aggregation: NeedsYouAggregationResult,
  dismissedSet: ReadonlySet<string>,
  selfPeerId: string,
): NeedsYouAggregationResult {
  if (dismissedSet.size === 0 || aggregation.items.length === 0) {
    return aggregation;
  }
  const visibleItems = aggregation.items.filter(
    (item) => !dismissedSet.has(getNeedsYouAckKey(item)),
  );
  if (visibleItems.length === aggregation.items.length) {
    return aggregation;
  }
  const byCategoryCount: Record<NeedsYouCategory, number> = {
    needs_decision: 0,
    quota_limit: 0,
    circuit_or_offline: 0,
    session_reopen: 0,
  };
  const byAgentKey: Record<string, NeedsYouItem[]> = {};
  const quotaLimitByNodeProvider: Record<string, NeedsYouItem[]> = {};

  for (const item of visibleItems) {
    byCategoryCount[item.category] += 1;
    const agentKey = buildNeedsYouAgentKey(item.nodeId, item.agentId, selfPeerId);
    if (agentKey) {
      (byAgentKey[agentKey] ??= []).push(item);
    }
    if (item.category === 'quota_limit') {
      const providerKey = buildNeedsYouNodeProviderKey(item.nodeId, item.provider, selfPeerId);
      if (providerKey) {
        (quotaLimitByNodeProvider[providerKey] ??= []).push(item);
      }
    }
  }

  return {
    totalCount: visibleItems.length,
    byCategoryCount,
    items: visibleItems,
    byAgentKey,
    quotaLimitByNodeProvider,
    offlineByNodeId: {},
  };
}
type RailItem = typeof RAIL_ITEMS[number];
type RailPress = {
  pointer: number;
  startX: number;
  startY: number;
  button: HTMLButtonElement;
  index: number;
  slots: DOMRect[];
  timer: number;
  active: boolean;
};

function readRailOrder(): RailItem[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(RAIL_ORDER_KEY) || 'null');
    if (Array.isArray(saved)) {
      const known = saved.filter((id): id is RailItem => RAIL_ITEMS.includes(id));
      return [...new Set([...known, ...RAIL_ITEMS])];
    }
  } catch { /* Storage can be disabled or contain a malformed preference. */ }
  return [...RAIL_ITEMS];
}

function RailNavigation({ entries }: { entries: Record<RailItem, ReactElement<RailIconButtonProps> | null | undefined> }) {
  // Persist all six positions, including a temporarily unavailable chat entry.
  const [order, setOrder] = useState(readRailOrder);
  // Keep DOM order stable during capture. Only the floating icon and gap move until release.
  const [drag, setDrag] = useState<{ from: number; to: number; offset: number; pitch: number } | null>(null);
  const press = useRef<RailPress | null>(null);
  const suppressClick = useRef(false);
  const visible = order.filter((id) => entries[id]);
  const hasChat = Boolean(entries.chat);

  const cancel = useCallback(() => {
    const p = press.current;
    if (!p) return;
    press.current = null;
    window.clearTimeout(p.timer);
    suppressClick.current = true;
    if (p.button.hasPointerCapture?.(p.pointer)) p.button.releasePointerCapture(p.pointer);
    setDrag(null);
  }, []);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && press.current) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    };
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', escape, true);
    document.addEventListener('visibilitychange', cancel);
    return () => {
      cancel();
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', escape, true);
      document.removeEventListener('visibilitychange', cancel);
    };
  }, [cancel, hasChat]);

  function start(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || event.isPrimary === false || press.current) return;
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-rail-item]');
    if (!button) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-rail-item]'));
    const index = items.indexOf(button);
    if (index < 0) return;
    suppressClick.current = false;
    button.setPointerCapture?.(event.pointerId);
    const p: RailPress = {
      pointer: event.pointerId, startX: event.clientX, startY: event.clientY,
      button, index, slots: [], active: false,
      timer: window.setTimeout(() => {
        // Measure after the hold so a previous reorder cannot distort the slot spacing.
        const slots = items.map((item) => item.getBoundingClientRect());
        p.slots = slots;
        p.active = true;
        setDrag({ from: index, to: index, offset: 0, pitch: slots[1].top - slots[0].top });
      }, 320),
    };
    press.current = p;
  }

  function track(event: ReactPointerEvent<HTMLDivElement>, release: boolean) {
    const p = press.current;
    if (!p || event.pointerId !== p.pointer) return;
    const delta = event.clientY - p.startY;
    if (!p.active) {
      if (Math.hypot(delta, event.clientX - p.startX) > 6) return cancel();
      if (release) {
        window.clearTimeout(p.timer);
        press.current = null;
      }
      return;
    }
    const first = p.slots[0];
    const last = p.slots[p.slots.length - 1];
    const outside = event.clientX < first.left - 16 || event.clientX > first.right + 16
      || event.clientY < first.top - 12 || event.clientY > last.bottom + 12;
    const from = p.index;
    const pitch = p.slots[1].top - first.top;
    const offset = Math.max(first.top - p.slots[from].top, Math.min(last.top - p.slots[from].top, delta));
    const to = outside || !pitch ? from : Math.round(from + offset / pitch);
    if (!release) {
      setDrag({ from, to, offset, pitch });
      return;
    }
    cancel();
    if (from === to) return;
    const sorted = [...visible];
    const [moved] = sorted.splice(from, 1);
    sorted.splice(to, 0, moved);
    let index = 0;
    const next = order.map((id) => entries[id] ? sorted[index++] : id);
    setOrder(next);
    try { localStorage.setItem(RAIL_ORDER_KEY, JSON.stringify(next)); } catch { /* Keep in-memory order. */ }
  }

  return (
    <div
      className="relative flex w-full flex-1 flex-col items-center gap-[11px] pb-2.5 pt-[29px]"
      onPointerDown={start}
      onPointerMove={(event) => track(event, false)}
      onPointerUp={(event) => track(event, true)}
      onPointerCancel={(event) => { if (event.pointerId === press.current?.pointer) cancel(); }}
      onLostPointerCapture={(event) => { if (event.pointerId === press.current?.pointer) cancel(); }}
      onContextMenu={(event) => { if (press.current?.active) event.preventDefault(); }}
      onClickCapture={(event) => {
        // The click generated after pointerup must not navigate. Keyboard clicks have detail zero.
        if (suppressClick.current && event.detail !== 0) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {drag && (
        <span aria-hidden="true" data-rail-drop={visible[drag.to]}
          className="pointer-events-none absolute top-[29px] h-10 w-10 border border-dashed border-[var(--gba-blue)] bg-primary/10"
          style={{ transform: `translateY(${drag.to * drag.pitch}px)` }} />
      )}
      {visible.map((id, index) => {
        const lifted = drag?.from === index;
        let translate = 0;
        if (drag) {
          if (lifted) translate = drag.offset;
          else if (index > drag.from && index <= drag.to) translate = -drag.pitch;
          else if (index < drag.from && index >= drag.to) translate = drag.pitch;
        }
        const entry = entries[id];
        return entry && cloneElement(entry, {
          key: id,
          item: id,
          lifted,
          translate: drag ? translate : undefined,
        });
      })}
    </div>
  );
}

/** Desktop workspace navigation with a fixed node switcher and settings button. */
function SidebarActivityRail({
  activeMode,
  sidebarVisible,
  activeDockPanel = null,
  activeTerminalCount = 0,
  onSelectMode,
  onOpenQuotaBoard,
  onOpenPokedexBoard,
  onNewTerminal,
  onOpenSettings,
}: SidebarActivityRailProps) {
  const groupChat = useGroupChatOptional();
  const { nodes, selfPeerId, activeNodeId, activeNode } = useNodes();
  const [needsYouOpen, setNeedsYouOpen] = useState(false);
  const [refreshingNeedsYou, setRefreshingNeedsYou] = useState(false);
  // Persisted FIFO list of acknowledged Needs You `ackKey`s so opening the bell clears the red dot across refreshes.
  const [seenAckKeys, setSeenAckKeys] = useState<string[]>(() =>
    readNeedsYouAckKeyList(NEEDS_YOU_SEEN_STORAGE_KEY),
  );
  // Persisted FIFO list of explicitly dismissed Needs You `ackKey`s removed from both the drawer and unseen badge.
  const [dismissedAckKeys, setDismissedAckKeys] = useState<string[]>(() =>
    readNeedsYouAckKeyList(NEEDS_YOU_DISMISSED_STORAGE_KEY),
  );
  // Tracks the last visible `ackKey` signature auto-acknowledged while the drawer is open to avoid redundant render loops.
  const [lastOpenAutoSeenSig, setLastOpenAutoSeenSig] = useState<string | null>(null);
  const initialSeenAckKeysRef = useRef(seenAckKeys);
  const initialDismissedAckKeysRef = useRef(dismissedAckKeys);
  const needsYouTriggerRef = useRef<HTMLButtonElement | null>(null);

  const selectedOnlineNodeId = useMemo(() => {
    if (!selfPeerId) return '';
    const candidate = normalizePeerId(activeNodeId, selfPeerId);
    const matched = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === candidate);
    if (!matched) return '';
    return matched.isLocal || matched.status === 'online' ? candidate : '';
  }, [activeNodeId, nodes, selfPeerId]);

  const needsYouQuotaSnapshot = useNeedsYouQuotaSnapshot(selectedOnlineNodeId, {
    fetchIfMissing: true,
  });

  // Hydrate fast SWR quota cache with a short 5s freshness window whenever the drawer opens
  // so account switches or resolved quota errors reflect immediately without 90s ghost lag.
  useEffect(() => {
    if (!needsYouOpen || !selectedOnlineNodeId) return;
    void fetchNeedsYouQuotaSnapshot(selectedOnlineNodeId, { maxAgeMs: 5_000 });
  }, [needsYouOpen, selectedOnlineNodeId]);

  // Lightweight 60s visibility-aware refresh so the left rail badge detects newly exhausted quotas
  // without requiring the user to open the drawer first.
  useEffect(() => {
    if (!selectedOnlineNodeId || typeof window === 'undefined') return undefined;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void fetchNeedsYouQuotaSnapshot(selectedOnlineNodeId, { maxAgeMs: 55_000 });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [selectedOnlineNodeId]);

  const needsYouAggregation = useMemo(
    () =>
      aggregateNeedsYouItems({
        channels: groupChat?.channels,
        messagesByChannel: groupChat?.messagesByChannel,
        notifications: groupChat?.notifications,
        members: groupChat?.members,
        memberNodes: groupChat?.memberNodes,
        workbenchNodes: nodes,
        quotaSnapshot: needsYouQuotaSnapshot,
        selfPeerId,
        activeNodeId: selectedOnlineNodeId || activeNodeId,
      }),
    [
      activeNodeId,
      groupChat?.channels,
      groupChat?.memberNodes,
      groupChat?.members,
      groupChat?.messagesByChannel,
      groupChat?.notifications,
      needsYouQuotaSnapshot,
      nodes,
      selectedOnlineNodeId,
      selfPeerId,
    ],
  );

  const dismissedAckKeySet = useMemo(() => new Set(dismissedAckKeys), [dismissedAckKeys]);
  const visibleNeedsYouAggregation = useMemo(
    () => filterAggregationByDismissed(needsYouAggregation, dismissedAckKeySet, selfPeerId),
    [dismissedAckKeySet, needsYouAggregation, selfPeerId],
  );

  const visibleAckKeys = useMemo(
    () => visibleNeedsYouAggregation.items.map(getNeedsYouAckKey),
    [visibleNeedsYouAggregation.items],
  );
  const openVisibleSig = needsYouOpen ? visibleAckKeys.join('\n') : null;

  // Immediately mark currently visible items (and any newly arriving items while open) as seen
  // without waiting for an effect tick, avoiding a red-dot flicker frame and `set-state-in-effect`.
  if (needsYouOpen && openVisibleSig !== lastOpenAutoSeenSig) {
    setLastOpenAutoSeenSig(openVisibleSig);
    if (visibleAckKeys.length > 0) {
      const nextSeen = mergeNeedsYouAckKeyList(seenAckKeys, visibleAckKeys);
      if (nextSeen !== seenAckKeys) {
        setSeenAckKeys(nextSeen);
      }
    }
  } else if (!needsYouOpen && lastOpenAutoSeenSig !== null) {
    setLastOpenAutoSeenSig(null);
  }

  // Persist seen/dismissed ack keys only after an actual user/open mutation (never wiping storage on empty initial load).
  useEffect(() => {
    if (seenAckKeys === initialSeenAckKeysRef.current) return;
    writeNeedsYouAckKeyList(NEEDS_YOU_SEEN_STORAGE_KEY, seenAckKeys);
  }, [seenAckKeys]);

  useEffect(() => {
    if (dismissedAckKeys === initialDismissedAckKeysRef.current) return;
    writeNeedsYouAckKeyList(NEEDS_YOU_DISMISSED_STORAGE_KEY, dismissedAckKeys);
  }, [dismissedAckKeys]);

  const seenAckKeySet = useMemo(() => new Set(seenAckKeys), [seenAckKeys]);
  const unseenNeedsYouItems = useMemo(
    () => visibleNeedsYouAggregation.items.filter((item) => !seenAckKeySet.has(getNeedsYouAckKey(item))),
    [seenAckKeySet, visibleNeedsYouAggregation.items],
  );
  const unseenNeedsYouCount = unseenNeedsYouItems.length;

  const handleDismissNeedsYouItem = useCallback((item: NeedsYouItem) => {
    const ackKey = getNeedsYouAckKey(item);
    setDismissedAckKeys((prev) => mergeNeedsYouAckKeyList(prev, [ackKey]));
    setSeenAckKeys((prev) => mergeNeedsYouAckKeyList(prev, [ackKey]));
  }, []);

  const handleDismissAllNeedsYouItems = useCallback(() => {
    if (visibleAckKeys.length === 0) return;
    setDismissedAckKeys((prev) => mergeNeedsYouAckKeyList(prev, visibleAckKeys));
    setSeenAckKeys((prev) => mergeNeedsYouAckKeyList(prev, visibleAckKeys));
  }, [visibleAckKeys]);

  const activeNodeLabel = useMemo(() => {
    const label = activeNode?.displayName?.trim() || activeNode?.name?.trim();
    if (label) return label;
    const matched = nodes.find(
      (n) => normalizePeerId(n.id, selfPeerId) === normalizePeerId(activeNodeId, selfPeerId),
    );
    return matched?.displayName?.trim() || matched?.name?.trim() || null;
  }, [activeNode, activeNodeId, nodes, selfPeerId]);

  const handleRefreshNeedsYou = useCallback(() => {
    if (refreshingNeedsYou) return;
    setRefreshingNeedsYou(true);
    const tasks: Promise<unknown>[] = [];
    if (selectedOnlineNodeId) {
      tasks.push(fetchNeedsYouQuotaSnapshot(selectedOnlineNodeId, { force: true }));
    }
    if (groupChat?.refreshChannels) {
      tasks.push(groupChat.refreshChannels({ silent: true }).catch(() => undefined));
    }
    if (groupChat?.refreshMembers) {
      tasks.push(groupChat.refreshMembers({ silent: true }).catch(() => undefined));
    }
    void Promise.allSettled(tasks).finally(() => {
      setRefreshingNeedsYou(false);
    });
  }, [groupChat, refreshingNeedsYou, selectedOnlineNodeId]);

  const handleJumpToNeedsYouItem = useCallback(
    (item: NeedsYouItem) => {
      const target = item.actionTarget;
      if (target.kind === 'quota') {
        onOpenQuotaBoard?.();
        return;
      }
      if (target.kind === 'agent') {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('friday:open-workbench-detail', {
              detail: {
                kind: 'agent',
                id: target.agentId,
                nodeId: target.nodeId,
              },
            }),
          );
        }
        return;
      }
      if (target.kind === 'channel') {
        if (groupChat?.openGroupChat) {
          groupChat.openGroupChat(target.channelId);
        } else {
          groupChat?.selectChannel?.(target.channelId);
          if (activeDockPanel !== 'groupChat') {
            onSelectMode('chat');
          }
        }
        if (target.msgUid && groupChat?.jumpToMessageAround) {
          void groupChat.jumpToMessageAround(target.channelId, target.msgUid);
        }
      }
    },
    [activeDockPanel, groupChat, onOpenQuotaBoard, onSelectMode],
  );

  const normalizedMode = normalizeSidebarMode(activeMode);
  const totalUnread = groupChat?.totalUnreadCount ?? 0;
  const activeRailItem = resolveActiveRailItem({
    activeDockPanel,
    sidebarVisible,
    sidebarMode: normalizedMode,
    hasGroupChat: Boolean(groupChat),
  });
  const isChatActive = activeRailItem === 'chat';
  const isTasksActive = activeRailItem === 'tasks';
  const isFilesActive = activeRailItem === 'files';
  const isQuotaActive = activeRailItem === 'quota';
  const isPokedexActive = activeRailItem === 'pokedex';

  const entries = {
    chat: groupChat && (
      <RailIconButton
        testId="rail-mode-chat"
        label="消息"
        title="消息（点当前图标或 ⌘B 收放列表）"
        active={isChatActive}
        activeBarTestId="rail-active-bar-chat"
        onClick={() => onSelectMode('chat')}
      >
        <PixelRailChatIcon className="h-6 w-6" />
        {totalUnread > 0 && (
          <span
            data-testid="rail-chat-unread-badge"
            className="absolute right-0.5 top-0.5 z-10 flex h-3.5 min-w-[14px] items-center justify-center bg-[#D73447] px-1 text-[9px] font-semibold tabular-nums leading-none text-white outline outline-1 outline-[var(--surface-rail)]"
            style={{ clipPath: 'var(--gba-cut-sm)' }}
          >
            {totalUnread > 99 ? '99+' : totalUnread}
          </span>
        )}
      </RailIconButton>
    ),
    tasks: (
      <RailIconButton
        testId="rail-mode-tasks"
        label="工作台"
        title="工作台（项目与人员）"
        active={isTasksActive}
        activeBarTestId="rail-active-bar-tasks"
        onClick={() => onSelectMode('tasks')}
      >
        <PixelRailBagIcon className="h-6 w-6" />
      </RailIconButton>
    ),
    files: (
      <RailIconButton
        testId="rail-mode-files"
        label="文件"
        title="文件（点当前图标或 ⌘B 收放文件树）"
        active={isFilesActive}
        activeBarTestId="rail-active-bar-files"
        onClick={() => onSelectMode('files')}
      >
        <PixelRailFilesIcon className="h-6 w-6" />
      </RailIconButton>
    ),
    quota: (
      <RailIconButton
        testId="rail-mode-quota"
        label="额度"
        title="额度"
        active={isQuotaActive}
        activeBarTestId="rail-active-bar-quota"
        onClick={() => onOpenQuotaBoard?.()}
      >
        <PixelRailGaugeIcon className="h-6 w-6" />
      </RailIconButton>
    ),
    pokedex: (
      <RailIconButton
        testId="rail-open-pokedex"
        label="精灵图鉴"
        title="精灵图鉴"
        active={isPokedexActive}
        activeBarTestId="rail-active-bar-pokedex"
        onClick={() => onOpenPokedexBoard?.()}
      >
        <PixelRailDexIcon className="h-6 w-6" />
      </RailIconButton>
    ),
    terminal: (
      <RailIconButton
        testId="rail-new-terminal"
        label="终端"
        title={
          activeTerminalCount > 0
            ? `终端抽屉（${activeTerminalCount} 个运行中 · Ctrl+\`）`
            : '打开终端 (Ctrl+`)'
        }
        onClick={onNewTerminal}
      >
        <PixelRailTerminalIcon className="h-6 w-6" />
        {activeTerminalCount > 0 && (
          <span
            data-testid="rail-terminal-count-badge"
            className="absolute right-0.5 top-0.5 z-10 flex h-3.5 min-w-[14px] items-center justify-center bg-[var(--gba-green)] px-1 text-[9px] font-semibold tabular-nums leading-none text-[var(--surface-rail)] outline outline-1 outline-[var(--surface-rail)]"
            style={{ clipPath: 'var(--gba-cut-sm)' }}
          >
            {activeTerminalCount > 99 ? '99+' : activeTerminalCount}
          </span>
        )}
      </RailIconButton>
    ),
  };

  return (
    <nav
      data-testid="sidebar-activity-rail"
      aria-label="主导航栏"
      className="relative z-20 flex h-full w-11 shrink-0 select-none flex-col items-center border-r border-[var(--surface-hairline)] bg-[var(--surface-rail)]"
    >
      {/* Top 40px unified FRIDAY Poké Ball brand mark + Node Switcher */}
      <SidebarNodeSwitcherMenu variant="rail-brand" />

      <RailNavigation entries={entries} />

      {/* Lower utility dock: Needs You Inbox + Settings */}
      <div className="flex w-full shrink-0 flex-col items-center gap-1 py-2">
        <button
          ref={needsYouTriggerRef}
          type="button"
          data-testid="rail-needs-you-trigger"
          data-unseen-count={unseenNeedsYouCount}
          data-has-alerts={unseenNeedsYouCount > 0 ? 'true' : 'false'}
          aria-label={
            unseenNeedsYouCount > 0
              ? `等你拍板（${unseenNeedsYouCount} 项未阅）`
              : visibleNeedsYouAggregation.totalCount > 0
                ? `等你拍板（${visibleNeedsYouAggregation.totalCount} 项待处理）`
                : '等你拍板（暂无待处理阻塞）'
          }
          aria-haspopup="dialog"
          aria-expanded={needsYouOpen}
          title={
            unseenNeedsYouCount > 0
              ? `等你拍板 · ${unseenNeedsYouCount} 项未阅`
              : visibleNeedsYouAggregation.totalCount > 0
                ? `等你拍板 · ${visibleNeedsYouAggregation.totalCount} 项待处理`
                : '等你拍板 · 暂无待处理'
          }
          onClick={() => setNeedsYouOpen((prev) => !prev)}
          className="relative flex h-8 w-8 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] active:translate-y-px"
          style={{
            clipPath: 'var(--gba-cut-sm)',
            ...(needsYouOpen
              ? {
                  backgroundColor: 'color-mix(in srgb, var(--gba-blue, #2563EB) 14%, transparent)',
                  color: 'var(--gba-blue, #2563EB)',
                }
              : {}),
          }}
        >
          <PixelNeedsYouBellIcon hasAlerts={unseenNeedsYouCount > 0} />
          {unseenNeedsYouCount > 0 && (
            <span
              data-testid="rail-needs-you-badge"
              className="absolute right-0 top-0 z-10 flex h-3.5 min-w-[14px] items-center justify-center px-1 text-[9px] font-semibold tabular-nums leading-none text-white outline outline-1 outline-[var(--surface-rail)]"
              style={{
                clipPath: 'var(--gba-cut-sm)',
                backgroundColor: unseenNeedsYouItems.some((it) => it.severity === 'critical')
                  ? '#D73447'
                  : '#C87A19',
              }}
            >
              {unseenNeedsYouCount > 99 ? '99+' : unseenNeedsYouCount}
            </span>
          )}
        </button>

        <button
          type="button"
          data-testid="rail-open-settings"
          aria-label="打开设置"
          title="设置"
          onClick={() => onOpenSettings?.()}
          className="flex h-8 w-8 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground active:translate-y-px"
          style={{ clipPath: 'var(--gba-cut-sm)' }}
        >
          <Settings className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <NeedsYouInboxDrawer
        open={needsYouOpen}
        onClose={() => setNeedsYouOpen(false)}
        aggregation={visibleNeedsYouAggregation}
        triggerRef={needsYouTriggerRef}
        activeNodeLabel={activeNodeLabel}
        isRefreshing={refreshingNeedsYou}
        onRefresh={handleRefreshNeedsYou}
        onJumpToItem={handleJumpToNeedsYouItem}
        onResumeAutoWakeup={groupChat?.resumeAutoWakeup}
        onDismissItem={handleDismissNeedsYouItem}
        onDismissAll={handleDismissAllNeedsYouItems}
      />
    </nav>
  );
}

export default memo(SidebarActivityRail);
