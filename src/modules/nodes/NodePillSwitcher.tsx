import { useMemo } from 'react';
import type { ReactElement } from 'react';

import { useNodes } from '@/modules/nodes/NodesContext';
import {
  formatPlatformBadge,
  isRemoteNodeId,
  LOCAL_NODE_ID,
  normalizeNodeId,
} from '@/shared/nodeRouting';
import { PixelPokeBallIcon } from '@/shared/ui';

export type NodePillSwitcherProps = {
  selectedNodeId: string;
  onSelectNode: (nodeId: string) => void;
  ariaLabel?: string;
  testIdPrefix?: string;
  containerTestId?: string;
  className?: string;
};

/** Shared single-select Pokémon ball pill switcher showing only currently online machine nodes (local first, then remote nodes sorted by display name). */
export function NodePillSwitcher({
  selectedNodeId,
  onSelectNode,
  ariaLabel = '切换机器节点',
  testIdPrefix,
  containerTestId = 'node-pill-switcher',
  className = '',
}: NodePillSwitcherProps): ReactElement | null {
  const { nodes, onlineNodes } = useNodes();

  const orderedNodes = useMemo(() => {
    const source = Array.isArray(onlineNodes)
      ? onlineNodes
      : nodes.filter(
          (node) => node.isLocal || normalizeNodeId(node.id) === LOCAL_NODE_ID || node.status === 'online',
        );
    return [...source].sort((a, b) => {
      const aLocal = a.isLocal || normalizeNodeId(a.id) === LOCAL_NODE_ID;
      const bLocal = b.isLocal || normalizeNodeId(b.id) === LOCAL_NODE_ID;
      if (aLocal !== bLocal) return aLocal ? -1 : 1;
      return (a.displayName || a.id).localeCompare(b.displayName || b.id, 'zh-CN');
    });
  }, [nodes, onlineNodes]);

  if (orderedNodes.length === 0) return null;

  const normalizedSelected = normalizeNodeId(selectedNodeId);

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-testid={containerTestId}
      className={`flex flex-wrap items-center gap-1.5 ${className}`.trim()}
    >
      {orderedNodes.map((node) => {
        const nid = normalizeNodeId(node.id);
        const isSelected = normalizedSelected === nid;
        const isRemote = isRemoteNodeId(nid);
        const platformBadge = formatPlatformBadge(node.platform, isRemote);
        const label = node.displayName?.trim() || (isRemote ? nid : '本机');
        const testId = testIdPrefix ? `${testIdPrefix}-${nid}` : `node-pill-${nid}`;

        return (
          <button
            key={nid}
            type="button"
            role="tab"
            aria-selected={isSelected}
            data-testid={testId}
            title={label}
            onClick={() => onSelectNode(nid)}
            className={`inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors ${
              isSelected
                ? 'border-primary/50 bg-primary/15 text-foreground'
                : 'border-border/70 bg-background/70 text-muted-foreground hover:border-foreground/30 hover:text-foreground'
            }`}
          >
            <PixelPokeBallIcon className="h-3 w-3 shrink-0" />
            <span className="font-pixel text-[9px] uppercase leading-none opacity-80">
              {platformBadge}
            </span>
            <span className="whitespace-nowrap">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
