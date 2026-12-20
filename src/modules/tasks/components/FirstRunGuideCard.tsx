import { useEffect, useState } from 'react';
import { CheckCircle2, FolderOpen, MessageSquare, Sparkles } from 'lucide-react';

import { api } from '@/shared/api';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import { getProviderDisplayLabel, PixelCloseIcon } from '@/shared/ui';

export const FIRST_RUN_GUIDE_DISMISSED_KEY = 'friday.v3521.first-run-guide.dismissed';

type ProviderAvailabilitySummary = {
  provider: string;
  installed: boolean;
  supportsManagedAgent?: boolean;
};

export function readFirstRunGuideDismissed(): boolean {
  try {
    return localStorage.getItem(FIRST_RUN_GUIDE_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeFirstRunGuideDismissed(dismissed: boolean): void {
  try {
    if (dismissed) {
      localStorage.setItem(FIRST_RUN_GUIDE_DISMISSED_KEY, '1');
    } else {
      localStorage.removeItem(FIRST_RUN_GUIDE_DISMISSED_KEY);
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export type FirstRunGuideCardProps = {
  nodeId?: string;
  selfPeerId?: string;
  disabled?: boolean;
  onOpenFolder: () => void;
  onCreateEmptyProject: () => void;
  onOpenGroupChat?: () => void;
  onDismiss: () => void;
};

/**
 * Dismissible 3-step lightweight onboarding card displayed at the top of the Workbench
 * ONLY for fresh installations / workspaces with zero active projects.
 * Strictly read-only engine overview via `api.providers.available()`.
 */
export function FirstRunGuideCard({
  nodeId,
  selfPeerId,
  disabled = false,
  onOpenFolder,
  onCreateEmptyProject,
  onOpenGroupChat,
  onDismiss,
}: FirstRunGuideCardProps) {
  const targetNode = normalizePeerId(nodeId, selfPeerId);
  const requestNode = targetNode && !isLocalNode(targetNode, selfPeerId) ? targetNode : undefined;
  const requestNodeKey = `${targetNode || 'local'}::${selfPeerId ?? ''}`;
  const hasProviderFetcher = typeof api.providers?.available === 'function';

  const [probeState, setProbeState] = useState<{
    nodeKey: string;
    loading: boolean;
    providers: string[];
  }>({ nodeKey: '', loading: true, providers: [] });

  useEffect(() => {
    let cancelled = false;
    const fetcher = api.providers?.available;
    if (typeof fetcher !== 'function') {
      return undefined;
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void (async () => {
      try {
        const response = await fetcher(requestNode, controller ? { signal: controller.signal } : undefined);
        if (cancelled) return;
        if (!response?.ok) {
          setProbeState({ nodeKey: requestNodeKey, loading: false, providers: [] });
          return;
        }
        const json = (await response.json().catch(() => null)) as
          | { data?: { providers?: ProviderAvailabilitySummary[] }; providers?: ProviderAvailabilitySummary[] }
          | null;
        if (cancelled) return;
        const rawList = Array.isArray(json?.data?.providers)
          ? json.data.providers
          : Array.isArray(json?.providers)
            ? json.providers
            : [];
        const ready = rawList
          .filter((item) => item && item.installed === true && item.supportsManagedAgent !== false && typeof item.provider === 'string')
          .map((item) => item.provider.trim().toLowerCase())
          .filter(Boolean);
        setProbeState({
          nodeKey: requestNodeKey,
          loading: false,
          providers: Array.from(new Set(ready)),
        });
      } catch {
        // Pure read-only overview silently degrades if probe request is unavailable.
        if (!cancelled) {
          setProbeState({ nodeKey: requestNodeKey, loading: false, providers: [] });
        }
      }
    })();

    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [requestNode, requestNodeKey]);

  const isCurrentNodeProbe = probeState.nodeKey === requestNodeKey;
  const loadingProviders = hasProviderFetcher && (!isCurrentNodeProbe || probeState.loading);
  const installedProviders = hasProviderFetcher && isCurrentNodeProbe ? probeState.providers : [];

  const handleDismiss = () => {
    writeFirstRunGuideDismissed(true);
    onDismiss();
  };

  return (
    <section
      data-testid="first-run-guide-card"
      aria-label="首次使用工作台引导"
      className="friday-gba-card mb-5 p-4 text-foreground"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-[var(--gba-gold-text)]" aria-hidden="true" />
            <h3 className="text-[15px] font-semibold leading-snug text-foreground">
              欢迎来到 FRIDAY，3 步直接开工
            </h3>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            无需预建总工作目录，按项目直接打开本机任意代码或文档文件夹，随时与团队成员协作。
          </p>
        </div>
        <button
          type="button"
          data-testid="first-run-guide-dismiss"
          aria-label="关闭新手引导"
          title="关闭引导"
          onClick={handleDismiss}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        >
          <PixelCloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
        {/* Step 1: Read-only engine availability overview */}
        <div
          data-testid="first-run-step-engines"
          className="flex flex-col justify-between gap-2.5 rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-3"
        >
          <div>
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <span className="font-pixel text-[11px] text-[var(--gba-gold-text)]">01</span>
              <span>本机引擎就绪</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {loadingProviders ? (
                <span className="text-[11.5px] text-muted-foreground">正在检测本机 CLI 引擎…</span>
              ) : installedProviders.length > 0 ? (
                installedProviders.map((provider) => (
                  <span
                    key={provider}
                    data-testid={`first-run-engine-pill-${provider}`}
                    className="inline-flex items-center gap-1 rounded-sm bg-[color-mix(in_srgb,var(--gba-green)_14%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--gba-green)]"
                  >
                    <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>{getProviderDisplayLabel(provider)}</span>
                  </span>
                ))
              ) : (
                <span className="text-[11.5px] leading-relaxed text-muted-foreground">
                  暂未检测到已安装的 CLI 引擎（如 Claude Code / Codex / AGY），安装后即可自动识别。
                </span>
              )}
            </div>
          </div>
          <span className="text-[11px] text-muted-foreground">
            只读检测 · 随时可在人员档案或终端中直接使用
          </span>
        </div>

        {/* Step 2: Open Folder primary entry + Create Empty Project secondary */}
        <div
          data-testid="first-run-step-folder"
          className="flex flex-col justify-between gap-2.5 rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-3"
        >
          <div>
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <span className="font-pixel text-[11px] text-[var(--gba-gold-text)]">02</span>
              <span>打开项目文件夹</span>
            </div>
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted-foreground">
              任选本机已有目录立即建项开工，绝不往你的源码目录写入多余模板文件。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <button
              type="button"
              data-testid="first-run-open-folder-btn"
              disabled={disabled}
              onClick={onOpenFolder}
              className="friday-gba-btn-primary inline-flex h-8 items-center gap-1.5 px-3 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-45"
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>打开文件夹</span>
            </button>
            <button
              type="button"
              data-testid="first-run-create-empty-btn"
              disabled={disabled}
              onClick={onCreateEmptyProject}
              className="friday-gba-btn-secondary inline-flex h-8 items-center px-2.5 text-xs text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
            >
              创建空项目
            </button>
          </div>
        </div>

        {/* Step 3: Start first collaboration */}
        <div
          data-testid="first-run-step-collab"
          className="flex flex-col justify-between gap-2.5 rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-3"
        >
          <div>
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <span className="font-pixel text-[11px] text-[var(--gba-gold-text)]">03</span>
              <span>开启首条协作</span>
            </div>
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted-foreground">
              项目创建后自动关联专属群聊，随时 <span className="font-mono text-foreground">@成员</span> 委派任务并协同审阅文件。
            </p>
          </div>
          {onOpenGroupChat ? (
            <div>
              <button
                type="button"
                data-testid="first-run-open-chat-btn"
                onClick={onOpenGroupChat}
                className="friday-gba-btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-xs font-medium"
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>前往消息</span>
              </button>
            </div>
          ) : (
            <span className="text-[11px] text-muted-foreground">
              在左侧「消息」随时发起群聊与单聊
            </span>
          )}
        </div>
      </div>
    </section>
  );
}

export default FirstRunGuideCard;
