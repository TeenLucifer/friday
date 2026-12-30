import { useEffect, useMemo, useRef, type WheelEvent as ReactWheelEvent } from 'react';
import {
  Copy,
  File,
  FileAudio,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileVideo,
  Globe,
  LocateFixed,
  X,
} from 'lucide-react';

import { AppContextMenu, useContextMenu, type ContextMenuItem } from '@/shared/ui';

export type FileWorkspaceTabItem = {
  filePath: string;
  fileName: string;
  isDirty: boolean;
};

export type FileWorkspaceTabBarProps = {
  tabs: readonly FileWorkspaceTabItem[];
  activeTabPath: string | null;
  onSelectTab: (filePath: string) => void;
  onCloseTab: (filePath: string) => void;
  onCloseOtherTabs: (filePath: string) => void;
  onCloseTabsToRight: (filePath: string) => void;
  onCopyTabPath: (filePath: string) => void;
  onLocateTabInTree: (filePath: string) => void;
};

function renderTabFileIcon(fileName: string) {
  const lower = fileName.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  const iconClass = 'h-3.5 w-3.5 shrink-0';

  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') {
    return <FileText className={`${iconClass} text-sky-600 dark:text-sky-400`} aria-hidden="true" />;
  }
  if (ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts') {
    return <FileCode2 className={`${iconClass} text-blue-600 dark:text-blue-400`} aria-hidden="true" />;
  }
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') {
    return <FileCode2 className={`${iconClass} text-amber-600 dark:text-amber-400`} aria-hidden="true" />;
  }
  if (ext === 'json' || ext === 'jsonc' || ext === 'yaml' || ext === 'yml' || ext === 'toml') {
    return <FileJson className={`${iconClass} text-yellow-600 dark:text-yellow-400`} aria-hidden="true" />;
  }
  if (ext === 'csv' || ext === 'tsv' || ext === 'xlsx' || ext === 'xls') {
    return <FileSpreadsheet className={`${iconClass} text-emerald-600 dark:text-emerald-400`} aria-hidden="true" />;
  }
  if (ext === 'html' || ext === 'htm' || ext === 'css' || ext === 'scss' || ext === 'less') {
    return <Globe className={`${iconClass} text-orange-600 dark:text-orange-400`} aria-hidden="true" />;
  }
  if (ext === 'sh' || ext === 'bash' || ext === 'zsh' || ext === 'ps1') {
    return <FileTerminal className={`${iconClass} text-teal-600 dark:text-teal-400`} aria-hidden="true" />;
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico'].includes(ext)) {
    return <FileImage className={`${iconClass} text-purple-600 dark:text-purple-400`} aria-hidden="true" />;
  }
  if (['mp4', 'webm', 'mov', 'ogv'].includes(ext)) {
    return <FileVideo className={`${iconClass} text-pink-600 dark:text-pink-400`} aria-hidden="true" />;
  }
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) {
    return <FileAudio className={`${iconClass} text-indigo-600 dark:text-indigo-400`} aria-hidden="true" />;
  }
  if (['py', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'hpp', 'rb', 'php', 'sql', 'swift', 'kt'].includes(ext)) {
    return <FileCode2 className={`${iconClass} text-emerald-600 dark:text-emerald-400`} aria-hidden="true" />;
  }
  return <File className={`${iconClass} text-muted-foreground`} aria-hidden="true" />;
}

function extractParentFolderHint(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length < 2) return '';
  return parts[parts.length - 2] ?? '';
}

/** Used by FilesWorkspaceView to render the single-row scrollable multi-file tab bar and tab context menu. */
export function FileWorkspaceTabBar({
  tabs,
  activeTabPath,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onCopyTabPath,
  onLocateTabInTree,
}: FileWorkspaceTabBarProps) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  const contextMenu = useContextMenu<FileWorkspaceTabItem>();

  // Disambiguate tabs sharing the same basename with their immediate parent directory name.
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of tabs) {
      const key = tab.fileName.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const duplicates = new Set<string>();
    for (const [key, count] of counts) {
      if (count > 1) duplicates.add(key);
    }
    return duplicates;
  }, [tabs]);

  useEffect(() => {
    const el = activeTabRef.current;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [activeTabPath]);

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const container = stripRef.current;
    if (!container || container.scrollWidth <= container.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      container.scrollLeft += event.deltaY;
    }
  };

  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    const target = contextMenu.state?.data;
    if (!target) return [];
    const targetIndex = tabs.findIndex((tab) => tab.filePath === target.filePath);
    const hasOthers = tabs.length > 1;
    const hasRight = targetIndex >= 0 && targetIndex < tabs.length - 1;

    return [
      {
        id: 'close-current',
        label: '关闭当前',
        icon: <X className="h-3.5 w-3.5" />,
        onSelect: () => onCloseTab(target.filePath),
      },
      {
        id: 'close-others',
        label: '关闭其他',
        disabled: !hasOthers,
        onSelect: () => onCloseOtherTabs(target.filePath),
      },
      {
        id: 'close-right',
        label: '关闭右侧',
        disabled: !hasRight,
        onSelect: () => onCloseTabsToRight(target.filePath),
      },
      { type: 'separator', id: 'sep-actions' },
      {
        id: 'copy-path',
        label: '复制路径',
        icon: <Copy className="h-3.5 w-3.5" />,
        onSelect: () => onCopyTabPath(target.filePath),
      },
      {
        id: 'locate-in-tree',
        label: '在文件树中定位',
        icon: <LocateFixed className="h-3.5 w-3.5" />,
        onSelect: () => onLocateTabInTree(target.filePath),
      },
    ];
  }, [
    contextMenu.state?.data,
    onCloseOtherTabs,
    onCloseTab,
    onCloseTabsToRight,
    onCopyTabPath,
    onLocateTabInTree,
    tabs,
  ]);

  if (tabs.length === 0) return null;

  return (
    <>
      <div
        ref={stripRef}
        role="tablist"
        aria-label="已打开的文件标签"
        data-testid="file-workspace-tab-bar"
        onWheel={handleWheel}
        className="flex h-9 shrink-0 select-none items-stretch overflow-x-auto border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)]"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.filePath === activeTabPath;
          const parentHint = duplicateNames.has(tab.fileName.toLowerCase())
            ? extractParentFolderHint(tab.filePath)
            : '';

          return (
            <div
              key={tab.filePath}
              ref={isActive ? activeTabRef : undefined}
              role="tab"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              title={tab.filePath}
              data-testid={`file-workspace-tab-${index}`}
              data-file-path={tab.filePath}
              data-active={isActive ? 'true' : 'false'}
              data-dirty={tab.isDirty ? 'true' : 'false'}
              onClick={() => onSelectTab(tab.filePath)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelectTab(tab.filePath);
                }
              }}
              onMouseDown={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                }
              }}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  event.stopPropagation();
                  onCloseTab(tab.filePath);
                }
              }}
              onContextMenu={(event) => contextMenu.open(event, tab)}
              className={`group relative flex h-full max-w-[240px] shrink-0 cursor-pointer items-center gap-1.5 border-r border-[var(--surface-hairline)] px-2.5 text-xs transition-colors ${
                isActive
                  ? 'border-t-2 border-t-[var(--gba-brand)] bg-[var(--surface-chat)] font-medium text-foreground'
                  : 'border-t-2 border-t-transparent text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
            >
              {renderTabFileIcon(tab.fileName)}
              <span className="truncate">{tab.fileName}</span>
              {parentHint && (
                <span className="max-w-[72px] shrink-0 truncate text-[10.5px] font-normal text-muted-foreground/75">
                  {parentHint}
                </span>
              )}
              {tab.isDirty && (
                <span
                  data-testid={`file-workspace-tab-dirty-${index}`}
                  aria-label="未保存"
                  title="有未保存修改"
                  className="h-2 w-2 shrink-0 rounded-full bg-[var(--gba-gold-fill)]"
                />
              )}
              <button
                type="button"
                data-testid={`file-workspace-tab-close-${index}`}
                aria-label={`关闭 ${tab.fileName}`}
                title={`关闭 ${tab.fileName}`}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onCloseTab(tab.filePath);
                }}
                className={`ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground ${
                  isActive ? 'opacity-80 hover:opacity-100' : 'opacity-60 group-hover:opacity-100'
                }`}
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>

      <AppContextMenu
        anchor={contextMenu.state?.anchor ?? null}
        items={contextMenuItems}
        onClose={contextMenu.close}
        ariaLabel="文件标签操作菜单"
        testId="file-tab-context-menu"
      />
    </>
  );
}
