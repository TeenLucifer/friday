import { useMemo } from 'react';
import type { ReactElement } from 'react';

import { isNodeOnline, useNodes } from '@/modules/nodes/NodesContext';
import { formatPlatformBadge, normalizePeerId } from '@/shared/nodeRouting';

export type NodePillSwitcherProps = {
  selectedNodeId: string;
  onSelectNode: (nodeId: string) => void;
  ariaLabel?: string;
  testIdPrefix?: string;
  containerTestId?: string;
  /** When true, hides offline peers (defaults to false in v3.0.0 so all paired peers stay visible with offline badge). */
  onlineOnly?: boolean;
  className?: string;
};

/** Shared single-select Pokémon ball pill switcher showing paired machine nodes (local first, then remote sorted by name). */
export function NodePillSwitcher({
  selectedNodeId,
  onSelectNode,
  ariaLabel = '切换机器节点',
  testIdPrefix,
  containerTestId = 'node-pill-switcher',
  onlineOnly = false,
  className = '',
}: NodePillSwitcherProps): ReactElement | null {
  const { nodes, mirroredNodes = [], onlineNodes, selfPeerId } = useNodes();

  const orderedNodes = useMemo(() => {
    const source = onlineOnly
      ? (Array.isArray(onlineNodes) ? onlineNodes : nodes.filter((node) => isNodeOnline(node)))
      : (() => {
          const seen = new Set(nodes.map((node) => node.id));
          const merged = [...nodes];
          for (const mirrored of mirroredNodes) {
            if (mirrored.id && !seen.has(mirrored.id)) {
              seen.add(mirrored.id);
              merged.push(mirrored);
            }
          }
          return merged;
        })();
    return [...source].sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return (a.displayName || a.id).localeCompare(b.displayName || b.id, 'zh-CN');
    });
  }, [mirroredNodes, nodes, onlineNodes, onlineOnly]);

  if (orderedNodes.length === 0) return null;

  const normalizedSelected = normalizePeerId(selectedNodeId, selfPeerId);

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-testid={containerTestId}
      className={`flex flex-wrap items-center gap-1.5 ${className}`.trim()}
    >
      {orderedNodes.map((node) => {
        const nid = node.id;
        const isSelected = normalizedSelected === nid;
        const isRemote = !node.isLocal;
        const online = isNodeOnline(node);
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
            data-node-offline={online ? 'false' : 'true'}
            title={online ? label : `${label}（离线只读）`}
            onClick={() => onSelectNode(nid)}
            className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors ${
              isSelected
                ? 'bg-[var(--surface-active)] text-foreground'
                : 'bg-transparent text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
            } ${online ? '' : 'opacity-65'}`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                online ? 'bg-emerald-500' : 'bg-muted-foreground/45'
              }`}
            />
            <span className="whitespace-nowrap">{label}</span>
            <span className="text-[10px] font-medium uppercase leading-none opacity-65">
              {platformBadge}
            </span>
            {!online && (
              <span className="rounded-md bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                离线
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
