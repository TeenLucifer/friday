import * as React from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronRight,
  FileText,
  FolderOpen,
  GitMerge,
  Home,
  MessageSquarePlus,
  RefreshCw,
  Server,
  Settings,
  SunMoon,
} from 'lucide-react';

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Dialog,
  DialogContent,
  DialogTitle,
  PixelCloseIcon,
} from '@/shared/ui';
import { useTheme } from '@/shared/context/ThemeContext';
import { usePaletteOps } from '@/modules/command-palette/context/PaletteOpsContext';
import { SETTINGS_MAIN_TABS } from '@/shared/constants';
import type { Project } from '@/shared/types';
import { useFilesSource } from '@/modules/command-palette/hooks/useFilesSource';
import { useBranchesSource } from '@/modules/command-palette/hooks/useBranchesSource';
import { useGitActions } from '@/modules/command-palette/hooks/useGitActions';

type Page = 'actions' | 'files' | 'branches';

type CommandPaletteProps = {
  selectedProject: Project | null;
  onStartNewChat: (project: Project) => void;
  onOpenSettings: (tab?: string) => void;
  onReturnHome?: () => void;
};

/** Rendered by the project-workspace module to search projects, sessions, files, branches and commits and run their actions. */
function CommandPalette({
  selectedProject,
  onStartNewChat,
  onOpenSettings,
  onReturnHome,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [search, setSearch] = React.useState('');
  const [pages, setPages] = React.useState<Page[]>([]);
  const { toggleDarkMode } = useTheme();
  const ops = usePaletteOps();

  const page = pages.at(-1);

  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isCmdK = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k';
      if (!isCmdK) return;
      e.preventDefault();
      setOpen((prev) => !prev);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  React.useEffect(() => {
    if (!open) {
      setSearch('');
      setPages([]);
    }
  }, [open]);

  const projectId = selectedProject?.projectId;

  const showActions = !page || page === 'actions';
  const showFiles = !page || page === 'files';
  const showBranches = !page || page === 'branches' || page === 'actions';

  const files = useFilesSource(projectId, open && showFiles);
  const branches = useBranchesSource(projectId, open && showBranches);
  const git = useGitActions(projectId);

  const run = React.useCallback((fn: () => void) => {
    setOpen(false);
    fn();
  }, []);

  const pushPage = React.useCallback((next: Page) => {
    setSearch('');
    setPages((prev) => [...prev, next]);
  }, []);

  const popPage = React.useCallback(() => {
    setSearch('');
    setPages((prev) => prev.slice(0, -1));
  }, []);

  const handleKeyDown = React.useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Backspace' && !search && pages.length > 0) {
      e.preventDefault();
      popPage();
    }
  }, [search, pages.length, popPage]);

  const visibleSettingsTabs = React.useMemo(() => {
    const base = SETTINGS_MAIN_TABS.filter((tab) => tab.id !== 'about');
    const nodesEntry = {
      id: 'nodes' as const,
      label: '远程机器',
      keywords: 'nodes remote machine pairing 远程 机器 节点 配对',
      icon: Server,
    };
    const appearanceIndex = base.findIndex((tab) => tab.id === 'appearance');
    if (appearanceIndex === -1) return [nodesEntry, ...base];
    return [...base.slice(0, appearanceIndex + 1), nodesEntry, ...base.slice(appearanceIndex + 1)];
  }, []);
  const browseLimit = 5;
  const filesShown = page === 'files' ? files : files.slice(0, browseLimit);
  const branchesShown = page === 'branches' ? branches : branches.slice(0, browseLimit);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className="max-w-xl bg-transparent p-0 shadow-none"
        style={{ clipPath: 'none', borderTop: 'none', boxShadow: 'none', backgroundColor: 'transparent' }}
      >
        <div className="friday-gba-menu overflow-hidden bg-[var(--surface-card,var(--surface-sidebar))]">
        <DialogTitle>{t('commandPalette.title')}</DialogTitle>
        <Command label={t('commandPalette.title')} onKeyDown={handleKeyDown}>
          {page && (
            <div className="flex items-center gap-2 border-b border-[var(--surface-hairline)] px-3 py-2">
              <span className="friday-gba-card inline-flex items-center gap-1 bg-[var(--surface-active)] px-2 py-0.5 text-xs font-medium text-foreground">
                {t(`commandPalette.pages.${page}`)}
                <button
                  type="button"
                  onClick={popPage}
                  aria-label={t('commandPalette.backToAll')}
                  className="ml-0.5 opacity-70 hover:opacity-100"
                >
                  <PixelCloseIcon className="h-3 w-3" />
                </button>
              </span>
            </div>
          )}
          <CommandInput
            placeholder={page
              ? `搜索${t(`commandPalette.pages.${page}`)}…`
              : '搜索命令、文件…'}
            value={search}
            onValueChange={setSearch}
          />
          <CommandList>
            <CommandEmpty>{t('commandPalette.noResults')}</CommandEmpty>

            {showActions && (
              <CommandGroup heading={t('commandPalette.groupActions')}>
                <CommandItem
                  data-testid="command-palette-return-home"
                  className={CMD_ITEM_CLASS}
                  value="返回首页 首页 湖岸 继续冒险 return home welcome"
                  onSelect={() => {
                    run(() => {
                      if (onReturnHome) {
                        onReturnHome();
                      } else if (typeof window !== 'undefined') {
                        window.dispatchEvent(new CustomEvent('friday:return-home'));
                      }
                    });
                  }}
                >
                  <GbaRowCursor />
                  <Home className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">返回首页</span>
                </CommandItem>
                <CommandItem
                  data-testid="command-palette-open-files"
                  className={CMD_ITEM_CLASS}
                  value="打开文件 文件浏览器 目录树 files workspace"
                  onSelect={() => {
                    run(() => {
                      if (typeof window !== 'undefined') {
                        window.dispatchEvent(new CustomEvent('friday:open-files-workspace'));
                      }
                    });
                  }}
                >
                  <GbaRowCursor />
                  <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">打开文件</span>
                </CommandItem>
                {selectedProject && (
                  <CommandItem
                    className={CMD_ITEM_CLASS}
                    value={`${t('commandPalette.startNewChat')} 新建 对话 聊天 new chat`}
                    onSelect={() => {
                      run(() => onStartNewChat(selectedProject));
                    }}
                  >
                    <GbaRowCursor />
                    <MessageSquarePlus className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1">{t('commandPalette.startNewChat')}</span>
                  </CommandItem>
                )}
                <CommandItem className={CMD_ITEM_CLASS} value={`${t('commandPalette.openSettings')} 打开 设置 配置 settings`} onSelect={() => run(() => onOpenSettings())}>
                  <GbaRowCursor />
                  <Settings className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">{t('commandPalette.openSettings')}</span>
                </CommandItem>
                <CommandItem className={CMD_ITEM_CLASS} value={`${t('commandPalette.toggleTheme')} 切换 主题 深色 浅色 夜间 日间 dark light mode theme`} onSelect={() => run(toggleDarkMode)}>
                  <GbaRowCursor />
                  <SunMoon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">{t('commandPalette.toggleTheme')}</span>
                </CommandItem>
              </CommandGroup>
            )}

            {showActions && projectId && (
              <CommandGroup heading={t('commandPalette.groupGit')}>
                <CommandItem
                  className={CMD_ITEM_CLASS}
                  value={`${t('commandPalette.gitFetch')} Git 拉取 远程 fetch remote`}
                  onSelect={() => run(() => { void git.fetch(); })}
                >
                  <GbaRowCursor />
                  <RefreshCw className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">Fetch</span>
                </CommandItem>
                <CommandItem
                  className={CMD_ITEM_CLASS}
                  value={`${t('commandPalette.gitPull')} Git 拉取 合并 pull merge upstream`}
                  onSelect={() => run(() => { void git.pull(); })}
                >
                  <GbaRowCursor />
                  <ArrowDownToLine className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">Pull</span>
                </CommandItem>
                <CommandItem
                  className={CMD_ITEM_CLASS}
                  value={`${t('commandPalette.gitPush')} Git 推送 远程 push origin remote`}
                  onSelect={() => run(() => { void git.push(); })}
                >
                  <GbaRowCursor />
                  <ArrowUpFromLine className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">Push</span>
                </CommandItem>
              </CommandGroup>
            )}

            {showActions && (
              <CommandGroup heading={t('commandPalette.groupSettings')}>
                {visibleSettingsTabs.map(({ id, label, keywords, icon: Icon }) => {
                  const localizedLabel = t(`commandPalette.settingsTabs.${id}`, { defaultValue: label });
                  return (
                    <CommandItem
                      key={id}
                      className={CMD_ITEM_CLASS}
                      value={`设置 ${localizedLabel} Settings ${label} ${keywords}`}
                      onSelect={() => run(() => onOpenSettings(id))}
                    >
                      <GbaRowCursor />
                      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="flex-1">{localizedLabel}</span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )}

            {showFiles && projectId && filesShown.length > 0 && (
              <CommandGroup heading={t('commandPalette.groupFiles')}>
                {filesShown.map((f) => (
                  <CommandItem
                    key={f.path}
                    className={CMD_ITEM_CLASS}
                    value={f.path}
                    onSelect={() => run(() => ops.openFile(f.path))}
                  >
                    <GbaRowCursor />
                    <FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1 truncate">{f.name}</span>
                    {f.path !== f.name && (
                      <span className="truncate text-xs text-muted-foreground">{f.path}</span>
                    )}
                  </CommandItem>
                ))}
                {!page && files.length > browseLimit && (
                  <BrowseAllItem label={t('commandPalette.browseAllFiles', { count: files.length })} onSelect={() => pushPage('files')} />
                )}
              </CommandGroup>
            )}

            {showBranches && projectId && branchesShown.length > 0 && (
              <CommandGroup heading={t('commandPalette.groupBranches')}>
                {branchesShown.map((b) => (
                  <CommandItem
                    key={`branch-${b.name}`}
                    className={CMD_ITEM_CLASS}
                    value={`切换 分支 switch checkout ${b.name}`}
                    onSelect={() => run(() => { void git.checkout(b.name); })}
                  >
                    <GbaRowCursor />
                    <GitMerge className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1 truncate">{b.name}</span>
                  </CommandItem>
                ))}
                {!page && branches.length > browseLimit && (
                  <BrowseAllItem label={t('commandPalette.browseAllBranches', { count: branches.length })} onSelect={() => pushPage('branches')} />
                )}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default React.memo(CommandPalette);

const CMD_ITEM_CLASS = 'group data-[selected=true]:bg-[var(--gba-cta)] data-[selected=true]:text-foreground';

function GbaRowCursor() {
  return (
    <span
      aria-hidden="true"
      className="friday-gba-cursor opacity-0 group-data-[selected=true]:opacity-100"
    />
  );
}

function BrowseAllItem({ label, onSelect }: { label: string; onSelect: () => void }) {
  return (
    <CommandItem className={CMD_ITEM_CLASS} value={label} onSelect={onSelect}>
      <GbaRowCursor />
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="flex-1 text-muted-foreground">{label}</span>
    </CommandItem>
  );
}
