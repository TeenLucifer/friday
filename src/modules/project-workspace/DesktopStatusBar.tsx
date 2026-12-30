import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, Gauge } from 'lucide-react';

import { QUOTA_PROVIDER_ORDER } from '@shared/quota-contract';
import { isNodeOnline, useNodes } from '@/modules/nodes';
import QuotaStatusPopover, {
  resolveStatusQuotaWindowDisplay,
  type StatusBarQuotaPercentMode,
} from '@/modules/project-workspace/QuotaStatusPopover';
import ResourceHealthPopover, {
  cleanupNodeRuntimePtys,
  fetchNodeRuntimeHealth,
  formatCleanupResultNotice,
  formatRuntimeMemoryBytes,
  resolveRuntimeSessionCounts,
  type NodeRuntimeHealthSnapshot,
} from '@/modules/project-workspace/ResourceHealthPopover';
import { useQuotaSnapshot } from '@/modules/sidebar';
import { normalizePeerId } from '@/shared/nodeRouting';
import type { ProviderQuotaSnapshot, QuotaProviderId } from '@/shared/types';

const QUOTA_PERCENT_DISPLAY_MODE_KEY = 'friday:quota:percent-display-mode:v1';
const RUNTIME_HEALTH_POLL_INTERVAL_MS = 45_000;
const QUOTA_STATUS_POLL_INTERVAL_MS = 60_000;

const SHORT_PROVIDER_LABEL: Partial<Record<QuotaProviderId, string>> = {
  codex: 'Codex',
  agy: 'AGY',
  claude: 'Claude',
  opencode: 'OpenCode',
  pi: 'Pi',
  gemini: 'Gemini',
};

type QuotaPillSummary = {
  provider: QuotaProviderId;
  label: string;
  text: string;
  tone: 'healthy' | 'warning' | 'critical';
};

function readPersistedPercentMode(): StatusBarQuotaPercentMode {
  if (typeof localStorage === 'undefined') return 'remaining';
  try {
    return localStorage.getItem(QUOTA_PERCENT_DISPLAY_MODE_KEY) === 'used' ? 'used' : 'remaining';
  } catch {
    return 'remaining';
  }
}

function summarizeProviderPill(
  item: ProviderQuotaSnapshot,
  percentMode: StatusBarQuotaPercentMode,
): QuotaPillSummary | null {
  if (item.installed === false) return null;
  const label = SHORT_PROVIDER_LABEL[item.provider] ?? item.displayName ?? item.provider;

  if (item.status === 'auth_expired') {
    return { provider: item.provider, label, text: '过期', tone: 'critical' };
  }

  const allWindows = (item.groups ?? []).flatMap((group) => group.windows);
  if (allWindows.length === 0) {
    return null;
  }

  let worstWindow = allWindows[0];
  for (const w of allWindows) {
    if (w.remainingPercent < worstWindow.remainingPercent) {
      worstWindow = w;
    }
  }
  const { displayPercent, tone } = resolveStatusQuotaWindowDisplay(worstWindow, percentMode);
  return {
    provider: item.provider,
    label,
    text: `${displayPercent}%`,
    tone,
  };
}

function computeVisiblePillBudget(widthPx: number): number {
  if (widthPx > 0 && widthPx < 820) return 2;
  if (widthPx > 0 && widthPx < 1080) return 3;
  return 4;
}

export type DesktopStatusBarProps = {
  /** Optional callback to open the full QuotaBoardPanel inside Dockview. */
  onOpenQuotaBoard?: () => void;
  /** Optional override for responsive visible pill limit (primarily for deterministic narrow-viewport tests). */
  maxVisibleQuotaPills?: number;
};

/** Rendered at the bottom of ProjectWorkspaceShell on desktop to surface compact active-node quota pills and runtime PTY/memory health. */
export default function DesktopStatusBar({
  onOpenQuotaBoard,
  maxVisibleQuotaPills,
}: DesktopStatusBarProps) {
  const { activeNodeId, selfPeerId, nodes } = useNodes();
  const targetNodeId = normalizePeerId(activeNodeId, selfPeerId);
  const currentNode = nodes.find((node) => node.id === targetNodeId);
  const nodeName = currentNode?.displayName || '本机';
  const offline = Boolean(currentNode && !isNodeOnline(currentNode));

  const barRef = useRef<HTMLElement | null>(null);
  const quotaTriggerRef = useRef<HTMLButtonElement | null>(null);
  const healthTriggerRef = useRef<HTMLButtonElement | null>(null);
  const healthAbortRef = useRef<AbortController | null>(null);
  const cleanupAbortRef = useRef<AbortController | null>(null);
  const cleanupInFlightRef = useRef(false);
  const healthRequestEpochRef = useRef(0);
  const mountedRef = useRef(true);

  // Tracks the last rendered nodeId so switching machines permanently closes any open popover (no A->B->A resurrection).
  const [trackedNodeId, setTrackedNodeId] = useState(targetNodeId);
  // Tracks which bottom-bar operational popover is currently open for the active node.
  const [activePopover, setActivePopover] = useState<'quota' | 'health' | null>(null);
  if (trackedNodeId !== targetNodeId) {
    setTrackedNodeId(targetNodeId);
    if (activePopover !== null) {
      setActivePopover(null);
    }
  }
  // Mirrors Wave 1's persisted remaining/used % preference so status pills match QuotaBoardPanel.
  const [percentMode, setPercentMode] = useState<StatusBarQuotaPercentMode>(() => readPersistedPercentMode());
  // Tracks container width to collapse excess quota pills into `+N` on narrow desktop windows.
  const [barWidthPx, setBarWidthPx] = useState(0);

  // Holds the runtime health snapshot scoped by nodeId so node switches never show stale telemetry.
  const [healthRecord, setHealthRecord] = useState<{
    nodeId: string;
    snapshot: NodeRuntimeHealthSnapshot;
  } | null>(null);
  // Tracks which node + request epoch currently has an in-flight non-silent runtime health request.
  const [healthLoadingState, setHealthLoadingState] = useState<{
    nodeId: string;
    epoch: number;
  } | null>(null);
  // Tracks which node + request epoch currently has an in-flight orphan/selected PTY cleanup mutation.
  const [healthCleaningState, setHealthCleaningState] = useState<{
    nodeId: string;
    epoch: number;
  } | null>(null);
  // Holds sanitized runtime health error text scoped to the owning nodeId.
  const [healthErrorRecord, setHealthErrorRecord] = useState<{
    nodeId: string;
    message: string;
  } | null>(null);
  // Holds feedback banner text from the latest cleanup action scoped to the owning nodeId.
  const [cleanupNoticeRecord, setCleanupNoticeRecord] = useState<{
    nodeId: string;
    text: string;
  } | null>(null);

  const healthSnapshot = !offline && healthRecord?.nodeId === targetNodeId ? healthRecord.snapshot : null;
  const healthLoading = !offline && healthLoadingState?.nodeId === targetNodeId;
  const healthCleaning = !offline && healthCleaningState?.nodeId === targetNodeId;
  const healthError = !offline && healthErrorRecord?.nodeId === targetNodeId ? healthErrorRecord.message : null;
  const cleanupNotice = !offline && cleanupNoticeRecord?.nodeId === targetNodeId ? cleanupNoticeRecord.text : null;

  const {
    data: quotaData,
    isRefreshing: quotaRefreshing,
    error: quotaError,
    refresh: refreshQuota,
  } = useQuotaSnapshot({
    autoFetch: !offline,
    silent: true,
    pollIntervalMs: QUOTA_STATUS_POLL_INTERVAL_MS,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      healthAbortRef.current?.abort();
      cleanupAbortRef.current?.abort();
      cleanupInFlightRef.current = false;
    };
  }, []);

  // Keep percent display mode synchronized with changes from QuotaBoardPanel across storage or focus transitions.
  useEffect(() => {
    const syncPercentMode = () => setPercentMode(readPersistedPercentMode());
    window.addEventListener('storage', syncPercentMode);
    window.addEventListener('focus', syncPercentMode);
    return () => {
      window.removeEventListener('storage', syncPercentMode);
      window.removeEventListener('focus', syncPercentMode);
    };
  }, []);

  // Observe status bar width so narrow desktop viewports fold overflow quota pills into `+N`.
  useEffect(() => {
    const el = barRef.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;
    const updateWidth = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setBarWidthPx(next);
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const loadRuntimeHealth = useCallback(async (opts?: { silent?: boolean }) => {
    if (!targetNodeId || offline || cleanupInFlightRef.current) return;
    healthAbortRef.current?.abort();
    const controller = new AbortController();
    healthAbortRef.current = controller;
    const reqEpoch = ++healthRequestEpochRef.current;
    if (!opts?.silent) {
      setHealthLoadingState({ nodeId: targetNodeId, epoch: reqEpoch });
    }
    try {
      const next = await fetchNodeRuntimeHealth(targetNodeId, selfPeerId, controller.signal);
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== healthRequestEpochRef.current) {
        return;
      }
      setHealthRecord({ nodeId: targetNodeId, snapshot: next });
      setHealthErrorRecord((prev) => (prev?.nodeId === targetNodeId ? null : prev));
    } catch {
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== healthRequestEpochRef.current) {
        return;
      }
      if (!opts?.silent) {
        setHealthErrorRecord({ nodeId: targetNodeId, message: '获取运行体检失败，请稍后重试' });
      }
    } finally {
      if (mountedRef.current) {
        setHealthLoadingState((prev) => (prev?.epoch === reqEpoch ? null : prev));
      }
    }
  }, [offline, selfPeerId, targetNodeId]);

  // Poll active node runtime health while online and abort stale requests on machine switch.
  useEffect(() => {
    healthAbortRef.current?.abort();
    cleanupAbortRef.current?.abort();
    cleanupInFlightRef.current = false;
    healthRequestEpochRef.current += 1;
    if (!targetNodeId || offline) return undefined;
    const kickOffId = window.setTimeout(() => {
      void loadRuntimeHealth({ silent: true });
    }, 0);
    const pollId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void loadRuntimeHealth({ silent: true });
    }, RUNTIME_HEALTH_POLL_INTERVAL_MS);
    return () => {
      window.clearTimeout(kickOffId);
      window.clearInterval(pollId);
    };
  }, [loadRuntimeHealth, offline, targetNodeId]);

  const handleToggleQuotaPopover = useCallback(() => {
    setPercentMode(readPersistedPercentMode());
    setActivePopover((prev) => (prev === 'quota' ? null : 'quota'));
  }, []);

  const handleToggleHealthPopover = useCallback(() => {
    const opening = activePopover !== 'health';
    setActivePopover(opening ? 'health' : null);
    if (opening && !offline) {
      void loadRuntimeHealth({ silent: Boolean(healthSnapshot) });
    }
  }, [activePopover, healthSnapshot, loadRuntimeHealth, offline]);

  const executeCleanup = useCallback(async (mode: 'orphans' | 'selected', ptyKeys?: string[]) => {
    if (!targetNodeId || offline || healthCleaning || cleanupInFlightRef.current) return;
    healthAbortRef.current?.abort();
    cleanupAbortRef.current?.abort();
    const controller = new AbortController();
    cleanupAbortRef.current = controller;
    cleanupInFlightRef.current = true;
    const reqEpoch = ++healthRequestEpochRef.current;
    setHealthCleaningState({ nodeId: targetNodeId, epoch: reqEpoch });
    setHealthErrorRecord((prev) => (prev?.nodeId === targetNodeId ? null : prev));
    try {
      const result = await cleanupNodeRuntimePtys(
        targetNodeId,
        mode === 'selected' && ptyKeys ? { mode: 'selected', ptyKeys } : { mode: 'orphans' },
        selfPeerId,
        controller.signal,
      );
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== healthRequestEpochRef.current) return;
      setHealthRecord({ nodeId: targetNodeId, snapshot: result.snapshot });
      setCleanupNoticeRecord({ nodeId: targetNodeId, text: formatCleanupResultNotice(result) });
    } catch {
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== healthRequestEpochRef.current) return;
      setHealthErrorRecord({ nodeId: targetNodeId, message: '清理终端失败，请刷新后重试' });
    } finally {
      if (cleanupAbortRef.current === controller) {
        cleanupAbortRef.current = null;
        cleanupInFlightRef.current = false;
      }
      if (mountedRef.current) {
        setHealthCleaningState((prev) => (prev?.epoch === reqEpoch ? null : prev));
      }
    }
  }, [healthCleaning, offline, selfPeerId, targetNodeId]);

  const quotaItems = useMemo(() => quotaData?.items ?? [], [quotaData?.items]);
  const quotaPills = useMemo(() => {
    const ordered = [...quotaItems].sort((a, b) => {
      const idxA = QUOTA_PROVIDER_ORDER.indexOf(a.provider);
      const idxB = QUOTA_PROVIDER_ORDER.indexOf(b.provider);
      return (idxA >= 0 ? idxA : 999) - (idxB >= 0 ? idxB : 999);
    });
    return ordered
      .map((item) => summarizeProviderPill(item, percentMode))
      .filter((pill): pill is QuotaPillSummary => pill !== null);
  }, [percentMode, quotaItems]);

  const pillBudget = maxVisibleQuotaPills ?? computeVisiblePillBudget(barWidthPx);
  const visiblePills = quotaPills.slice(0, pillBudget);
  const overflowCount = Math.max(0, quotaPills.length - visiblePills.length);

  const orphanCount = healthSnapshot?.summary.orphanPtys ?? 0;
  const { ptyCount: totalPtys, headlessCount } = resolveRuntimeSessionCounts(healthSnapshot);
  const rssLabel = healthSnapshot ? formatRuntimeMemoryBytes(healthSnapshot.processMemory.rssBytes) : null;

  return (
    <footer
      ref={barRef}
      data-testid="desktop-status-bar"
      aria-label="桌面运维状态栏"
      className="hidden h-[28px] shrink-0 select-none items-center justify-between gap-3 border-t border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-3 text-[11px] text-muted-foreground md:flex"
    >
      {/* Left: Compact active-node quota pills (read-only mirror of top-left Pokéball node selection) */}
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          ref={quotaTriggerRef}
          type="button"
          data-testid="desktop-status-bar-quota-trigger"
          aria-expanded={activePopover === 'quota'}
          aria-haspopup="dialog"
          onClick={handleToggleQuotaPopover}
          className={`inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-sm px-1.5 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary ${
            activePopover === 'quota' ? 'bg-[var(--surface-hover)] text-foreground' : ''
          }`}
          title={`查看 ${nodeName} 实时额度详情`}
        >
          <Gauge className="h-3.5 w-3.5 shrink-0 text-primary dark:text-[var(--gba-blue)]" />
          {offline ? (
            <span className="truncate text-muted-foreground">额度 · 离线</span>
          ) : visiblePills.length > 0 ? (
            <span className="flex min-w-0 items-center gap-1">
              {visiblePills.map((pill) => (
                <span
                  key={pill.provider}
                  data-testid={`desktop-status-bar-quota-pill-${pill.provider}`}
                  data-tone={pill.tone}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-mono text-[10px] leading-none ${
                    pill.tone === 'critical'
                      ? 'bg-[color-mix(in_srgb,#d93848_16%,transparent)] font-semibold text-[#C62C3B] dark:text-[#FF7885]'
                      : pill.tone === 'warning'
                        ? 'bg-[color-mix(in_srgb,#f59e0b_16%,transparent)] font-medium text-amber-700 dark:text-amber-400'
                        : 'bg-[color-mix(in_srgb,hsl(var(--foreground))_7%,transparent)] text-foreground'
                  }`}
                >
                  <span className="font-sans text-muted-foreground">{pill.label}</span>
                  <span>{pill.text}</span>
                </span>
              ))}
              {overflowCount > 0 && (
                <span
                  data-testid="desktop-status-bar-quota-overflow"
                  className="shrink-0 rounded-sm bg-[color-mix(in_srgb,hsl(var(--foreground))_7%,transparent)] px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground"
                >
                  +{overflowCount}
                </span>
              )}
            </span>
          ) : (
            <span className="truncate">实时额度</span>
          )}
        </button>
      </div>

      {/* Right: Runtime PTY & memory health entry */}
      <div className="flex shrink-0 items-center gap-2">
        <button
          ref={healthTriggerRef}
          type="button"
          data-testid="desktop-status-bar-health-trigger"
          aria-expanded={activePopover === 'health'}
          aria-haspopup="dialog"
          onClick={handleToggleHealthPopover}
          className={`inline-flex h-[22px] items-center gap-1.5 rounded-sm px-1.5 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary ${
            activePopover === 'health' ? 'bg-[var(--surface-hover)] text-foreground' : ''
          }`}
          title={`查看 ${nodeName} 进程内存与孤儿终端体检`}
        >
          {orphanCount > 0 ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          ) : (
            <Activity className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
          {offline ? (
            <span>节点离线</span>
          ) : healthSnapshot ? (
            <>
              {headlessCount > 0 && (
                <span
                  data-testid="desktop-status-bar-headless-count"
                  className="rounded-sm bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-primary dark:text-[var(--gba-blue)]"
                >
                  后台 {headlessCount}
                </span>
              )}
              <span className="font-mono text-[10px] text-foreground">
                PTY {totalPtys}
              </span>
              {rssLabel && (
                <span className="font-mono text-[10px] text-muted-foreground">
                  {rssLabel}
                </span>
              )}
              {orphanCount > 0 && (
                <span
                  data-testid="desktop-status-bar-orphan-badge"
                  className="rounded-sm bg-[color-mix(in_srgb,var(--gba-gold)_22%,transparent)] px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-[var(--gba-gold-text)]"
                >
                  孤儿 {orphanCount}
                </span>
              )}
            </>
          ) : (
            <span>运行体检</span>
          )}
        </button>
      </div>

      <QuotaStatusPopover
        open={activePopover === 'quota'}
        onClose={() => setActivePopover(null)}
        triggerRef={quotaTriggerRef}
        nodeName={nodeName}
        offline={offline}
        items={quotaItems}
        percentMode={percentMode}
        isRefreshing={quotaRefreshing}
        queriedAt={quotaData?.queriedAt}
        error={quotaError}
        onRefresh={() => {
          void refreshQuota();
        }}
        onOpenQuotaBoard={onOpenQuotaBoard}
      />

      <ResourceHealthPopover
        open={activePopover === 'health'}
        onClose={() => setActivePopover(null)}
        triggerRef={healthTriggerRef}
        nodeName={nodeName}
        offline={offline}
        snapshot={healthSnapshot}
        loading={healthLoading}
        cleaning={healthCleaning}
        error={healthError}
        cleanupNotice={cleanupNotice}
        onDismissNotice={() => setCleanupNoticeRecord(null)}
        onRefresh={() => {
          void loadRuntimeHealth();
        }}
        onCleanupOrphans={() => {
          void executeCleanup('orphans');
        }}
        onCleanupSelected={(ptyKey) => {
          void executeCleanup('selected', [ptyKey]);
        }}
      />
    </footer>
  );
}
