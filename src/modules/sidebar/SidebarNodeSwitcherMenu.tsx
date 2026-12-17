import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Server } from 'lucide-react';

import { NodeManagerModal, useNodes } from '@/modules/nodes';
import { formatPlatformDisplayName } from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo } from '@/shared/types';
import { PixelPokeBallBrandMark, PixelPokeBallIcon } from '@/shared/ui';

export function formatUltraCompactNodeLabel(node: WorkbenchNodeInfo): string {
  if (node.platform) {
    const platformLabel = formatPlatformDisplayName(node.platform, !node.isLocal);
    if (platformLabel === 'Mac' || platformLabel === 'Win' || platformLabel === 'Linux') {
      return platformLabel;
    }
  }
  const raw = (node.displayName || '').trim();
  const combined = [
    node.displayName,
    node.name,
    node.machineName,
    node.remoteHostname,
    node.hostname,
  ]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(' ');
  if (/mac|mbp|mba|darwin/i.test(combined)) return 'Mac';
  if (/^desktop-/i.test(raw) || /\bwin(?:32|dows)?\b|desktop-/i.test(combined) || /win/i.test(raw)) return 'Win';
  if (/linux|ubuntu|debian/i.test(combined)) return 'Linux';
  if (!raw) return node.isLocal ? '本机' : node.id.slice(0, 6);
  if (node.isLocal && (raw === '本机' || raw.length > 6)) return '本机';
  return raw.length > 8 ? `${raw.slice(0, 7)}…` : raw;
}

function formatNodeTooltip(node: WorkbenchNodeInfo): string {
  if (node.isLocal) {
    return `${node.displayName}（本机）`;
  }
  const hostSuffix =
    node.name && node.remoteHostname && node.remoteHostname !== node.name
      ? ` · ${node.remoteHostname}`
      : '';
  return `${node.displayName}${hostSuffix} (${node.status === 'online' ? '在线' : '离线'})`;
}

type SidebarNodeSwitcherMenuProps = {
  /**
   * - `default`: labeled dropdown capsule for mobile drawer headers.
   * - `rail`: compact lower Activity Rail utility trigger with upward-right popover.
   * - `rail-brand`: full top-left 40px brand slot showing a 22px color pixel Poké Ball + status dot with downward-right popover.
   */
  variant?: 'default' | 'rail' | 'rail-brand';
};

/** Compact machine switcher dropdown capsule mounted inside the 44px Activity Rail or mobile drawer header. */
export default function SidebarNodeSwitcherMenu({ variant = 'default' }: SidebarNodeSwitcherMenuProps) {
  const { selfPeerId, nodes, activeNodeId, activeNode, setActiveNodeId } = useNodes();
  const [menuOpen, setMenuOpen] = useState(false);
  const [nodeModalOpen, setNodeModalOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const visibleNodes = useMemo(
    () =>
      [...nodes].sort((a, b) => {
        if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
        return (a.displayName || a.id).localeCompare(b.displayName || b.id, 'zh-CN');
      }),
    [nodes],
  );

  const missingPeer = Boolean(activeNodeId && activeNodeId !== selfPeerId);
  const resolvedActiveNode: WorkbenchNodeInfo = activeNode ?? {
    id: activeNodeId || selfPeerId,
    displayName: missingPeer ? activeNodeId : '本机',
    status: missingPeer ? 'offline' : 'online',
    isLocal: !missingPeer,
  };

  useEffect(() => {
    if (!menuOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const activeCompactLabel = formatUltraCompactNodeLabel(resolvedActiveNode);
  const isRail = variant === 'rail';
  const isRailBrand = variant === 'rail-brand';

  return (
    <div
      ref={containerRef}
      data-testid="node-switcher"
      className={isRailBrand ? 'relative w-full shrink-0' : 'relative shrink-0'}
    >
      {isRailBrand ? (
        <button
          type="button"
          data-testid="node-switcher-trigger"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`FRIDAY · 切换机器：${activeCompactLabel}`}
          title={`FRIDAY · ${formatNodeTooltip(resolvedActiveNode)}`}
          onClick={() => setMenuOpen((prev) => !prev)}
          className={`relative flex h-10 w-full shrink-0 items-center justify-center transition-colors ${
            menuOpen ? 'bg-[var(--surface-active)]' : 'hover:bg-[var(--surface-hover)]'
          }`}
        >
          <PixelPokeBallBrandMark variant="color" className="h-[22px] w-[22px] shrink-0" />
          {resolvedActiveNode.status !== 'online' && (
            <span
              data-testid="friday-online-dot"
              aria-hidden="true"
              className="absolute bottom-1.5 right-1.5 h-1.5 w-1.5 rounded-[1px] bg-destructive ring-1 ring-background"
            />
          )}
        </button>
      ) : isRail ? (
        <button
          type="button"
          data-testid="node-switcher-trigger"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`切换机器：${activeCompactLabel}`}
          title={formatNodeTooltip(resolvedActiveNode)}
          onClick={() => setMenuOpen((prev) => !prev)}
          className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
            menuOpen
              ? 'bg-[var(--surface-active)] text-foreground'
              : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
          }`}
        >
          <PixelPokeBallIcon className="h-[18px] w-[18px] shrink-0" />
          <span
            aria-hidden="true"
            className={`absolute bottom-1 right-1 h-1.5 w-1.5 rounded-[1px] ${
              resolvedActiveNode.status === 'online' ? 'bg-[#16A34A] dark:bg-[#34D399]' : 'bg-muted-foreground/45'
            }`}
          />
        </button>
      ) : (
        <button
          type="button"
          data-testid="node-switcher-trigger"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`切换机器：${activeCompactLabel}`}
          title={formatNodeTooltip(resolvedActiveNode)}
          onClick={() => setMenuOpen((prev) => !prev)}
          className={`inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
            menuOpen
              ? 'bg-[var(--surface-active)] text-foreground'
              : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
          }`}
        >
          <PixelPokeBallIcon className="h-3.5 w-3.5 shrink-0" />
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-[1px] ${
              resolvedActiveNode.status === 'online' ? 'bg-[#16A34A] dark:bg-[#34D399]' : 'bg-muted-foreground/45'
            }`}
          />
          <span
            className={`max-w-[68px] truncate ${
              /^[A-Za-z0-9._-]+$/.test(activeCompactLabel) ? 'font-pixel text-[10px]' : ''
            }`}
          >
            {activeCompactLabel}
          </span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
        </button>
      )}

      {menuOpen && (
        <div
          role="menu"
          data-testid="node-switcher-menu"
          aria-label="选择工作机器"
          className={
            isRailBrand
              ? 'friday-gba-menu friday-gba-step-enter absolute left-[calc(100%+6px)] top-1 z-50 w-56 p-2'
              : isRail
                ? 'friday-gba-menu friday-gba-step-enter absolute bottom-0 left-full z-50 ml-1.5 w-56 p-2'
                : 'friday-gba-menu friday-gba-step-enter absolute right-0 top-full z-40 mt-1.5 w-56 p-2'
          }
        >
          <div className="space-y-0.5">
            {visibleNodes.map((node) => {
              const isActive = node.id === activeNodeId;
              return (
                <button
                  key={node.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  title={formatNodeTooltip(node)}
                  onClick={() => {
                    setActiveNodeId(node.id);
                    setMenuOpen(false);
                  }}
                  className={`group relative flex w-full items-center gap-2 py-1.5 pl-5 pr-2 text-left text-xs transition-colors ${
                    isActive
                      ? 'bg-[var(--gba-cta)] font-medium text-foreground'
                      : 'text-foreground/85 hover:bg-[var(--gba-cta)]'
                  }`}
                  style={isActive ? { clipPath: 'var(--gba-cut-sm)' } : undefined}
                >
                  <span
                    aria-hidden="true"
                    className={`friday-gba-cursor pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 ${
                      isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                    }`}
                  />
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-[1px] ${
                      node.status === 'online' ? 'bg-[#16A34A] dark:bg-[#34D399]' : 'bg-muted-foreground/45'
                    }`}
                  />
                  <span className="min-w-0 flex-1 truncate">{node.displayName}</span>
                  {node.isLocal && (
                    <span className="shrink-0 bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[9px] font-normal text-muted-foreground">
                      本机
                    </span>
                  )}
                  {!node.isLocal && node.status !== 'online' && (
                    <span className="shrink-0 bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[9px] font-normal text-muted-foreground">
                      离线
                    </span>
                  )}
                  {isActive && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                </button>
              );
            })}
          </div>

          <div className="mt-1 border-t border-[var(--surface-hairline)] pt-1">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                setNodeModalOpen(true);
              }}
              className="group relative flex w-full items-center gap-2 py-1.5 pl-5 pr-2 text-left text-xs text-muted-foreground transition-colors hover:bg-[var(--gba-cta)] hover:text-foreground"
            >
              <span
                aria-hidden="true"
                className="friday-gba-cursor pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100"
              />
              <Server className="h-3.5 w-3.5 shrink-0" />
              <span>管理机器…</span>
            </button>
          </div>
        </div>
      )}

      <NodeManagerModal isOpen={nodeModalOpen} onClose={() => setNodeModalOpen(false)} />
    </div>
  );
}
