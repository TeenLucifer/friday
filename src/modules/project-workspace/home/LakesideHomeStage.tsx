import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { IWatermarkPanelProps } from 'dockview-react';

import {
  useGroupChatOptional,
  usePublishedAgentsSnapshot,
  useTasksSafe,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { FRIDAY_OPEN_COMPANION_TERMINAL_EVENT } from '@/modules/project-workspace/CompanionTerminalDockHost';
import {
  buildAllActiveLakesideCrew,
  buildRecentHomeProjects,
  collectOnlineHomeNodeTokens,
  computeHomeUnreadSummary,
  stabilizeCrewOrder,
  type HomeRecentProjectItem,
  type LakesideCrewMember,
} from '@/modules/project-workspace/home/homeCrewModel';
import { LakesideCanvas } from '@/modules/project-workspace/home/LakesideCanvas';
import {
  LAKESIDE_DARK_PALETTE,
  LAKESIDE_LIGHT_PALETTE,
} from '@/modules/project-workspace/home/lakesidePalette';
import { FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT } from '@/modules/project-workspace/workbenchDetailNav';
import { useTheme } from '@/shared/context/ThemeContext';
import { useMegaVariantMap, useShinyVariantMap } from '@/shared/megaVariantStore';
import { useProviderProbesVersion } from '@/shared/providerProbesStore';
import { FridayPokemonLogo, PixelBusyMatrix } from '@/shared/ui';

export type LakesideHomeActions = {
  openKanban?: () => void;
  openGroupChat?: () => void;
  /** True when the Lakeside Home is displayed non-destructively over live open Dockview panels. */
  hasBackgroundPanels?: boolean;
  /** Dismisses the non-destructive Home overlay and restores the underlying active panel. */
  onDismissHomeOverlay?: () => void;
};

const LakesideHomeActionsContext = createContext<LakesideHomeActions>({});

/** Provides dock-level navigation callbacks (`openKanban` / `openGroupChat`) to `LakesideHomeStage`. */
export const LakesideHomeActionsProvider = LakesideHomeActionsContext.Provider;

function useThemeSafe() {
  try {
    // `useTheme()` unconditionally invokes `useContext(ThemeContext)` before throwing if absent,
    // so hook call order is strictly preserved across renders AND legacy test mocks of `useTheme` work seamlessly.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useTheme();
  } catch {
    return null;
  }
}

function getHomeShortcutLabel(platformHint?: string): string {
  const source = platformHint !== undefined
    ? platformHint
    : typeof navigator !== 'undefined'
      ? `${navigator.platform || ''} ${navigator.userAgent || ''}`
      : '';
  return /mac|iphone|ipad|ipod/i.test(source) ? '⌘K' : 'Ctrl+K';
}

function isEditableOrModalTarget(target: EventTarget | null, stageEl: HTMLElement | null): boolean {
  if (typeof document !== 'undefined') {
    if (
      document.querySelector(
        '[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"], [data-escape-layer]',
      )
    ) {
      return true;
    }
  }
  const activeEl =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const el = target instanceof HTMLElement ? target : activeEl;
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (el.isContentEditable) return true;
  if (el.closest('.xterm')) return true;

  // Never hijack keyboard events when focus sits on an interactive control outside the Lakeside Home stage
  // (e.g. left activity rail buttons, node switcher, companion terminal tabs).
  if (
    activeEl
    && activeEl !== document.body
    && activeEl !== document.documentElement
    && stageEl
    && !stageEl.contains(activeEl)
  ) {
    if (
      activeEl.matches(
        'button, a, [role="button"], [role="tab"], [role="menuitem"], [role="option"], [tabindex]',
      )
      || activeEl.closest('button, a, [role="tab"], [role="menuitem"], [role="option"], .xterm')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * FRIDAY v3.4.4 Desktop Lakeside Home ("湖岸继续冒险") rendered as Dockview's watermark when all
 * panels are closed or when returning home via ⌘K.
 */
export const LakesideHomeStage = memo(function LakesideHomeStage(_props: IWatermarkPanelProps) {
  const theme = useThemeSafe();
  const isDarkMode = theme ? theme.isDarkMode : true;
  const reducedMotion = Boolean(theme?.reducedMotion);
  const { nodes, selfPeerId } = useNodes();
  const groupChat = useGroupChatOptional();
  const tasksCtx = useTasksSafe();
  const dockActions = useContext(LakesideHomeActionsContext);
  const publishedAgents = usePublishedAgentsSnapshot();
  const megaVariantMap = useMegaVariantMap();
  const shinyVariantMap = useShinyVariantMap();
  const providerProbesVersion = useProviderProbesVersion();

  const stageRef = useRef<HTMLDivElement | null>(null);
  const crewContainerRef = useRef<HTMLDivElement | null>(null);
  const projectListRef = useRef<HTMLDivElement | null>(null);
  const primaryRowRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const projectRowRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [horizonAnchorY, setHorizonAnchorY] = useState<number | undefined>(undefined);
  const [isCompactStage, setIsCompactStage] = useState(false);

  // Menu navigation state: Level 1 (`recent` / `unread`) vs Level 2 (project list with live crew preview)
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [primaryIndex, setPrimaryIndex] = useState(0);
  const [projectIndex, setProjectIndex] = useState(0);
  const [hoveredMemberKey, setHoveredMemberKey] = useState<string | null>(null);

  // Measure stage height (compact mode when companion terminal is open) & crew sprite feet Y anchor
  // (excluding the 18px busy-matrix footer beneath the sprites) so the pixel grass horizon sits cleanly
  // right underneath the sprites' feet and shadows, and resets outer scroll when resizing.
  useEffect(() => {
    const stage = stageRef.current;
    const crewEl = crewContainerRef.current;
    if (!stage || !crewEl) return;

    const measureAnchor = () => {
      if (stage.scrollTop !== 0) {
        stage.scrollTop = 0;
      }
      const stageRect = stage.getBoundingClientRect();
      const crewRect = crewEl.getBoundingClientRect();
      if (stageRect.height > 0) {
        const nextCompact = stageRect.height < 520;
        setIsCompactStage((prev) => (prev === nextCompact ? prev : nextCompact));
        if (crewRect.bottom > stageRect.top) {
          setHorizonAnchorY(Math.round(crewRect.bottom - stageRect.top - 22));
        }
      }
    };
    measureAnchor();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measureAnchor);
      ro.observe(stage);
      ro.observe(crewEl);
    }
    return () => ro?.disconnect();
  }, []);

  // Re-measure grass horizon anchor right after compact <-> normal layout reflow (e.g. toggling companion terminal).
  useEffect(() => {
    const stage = stageRef.current;
    const crewEl = crewContainerRef.current;
    if (!stage || !crewEl) return;
    const stageRect = stage.getBoundingClientRect();
    const crewRect = crewEl.getBoundingClientRect();
    if (stageRect.height > 0 && crewRect.bottom > stageRect.top) {
      setHorizonAnchorY(Math.round(crewRect.bottom - stageRect.top - 22));
    }
  }, [isCompactStage]);

  // Build real all-active lakeside crew with stable slot order (status changes never reshuffle standing slots).
  const rawAllCrew = useMemo(
    () =>
      buildAllActiveLakesideCrew({
        members: groupChat?.members ?? [],
        agents: publishedAgents,
        agentAvatarIndex: groupChat?.agentAvatarIndex,
        megaVariantMap,
        shinyVariantMap,
        selfPeerId,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      groupChat?.agentAvatarIndex,
      groupChat?.members,
      megaVariantMap,
      providerProbesVersion,
      publishedAgents,
      selfPeerId,
      shinyVariantMap,
    ],
  );

  const prevStableKeysByScopeRef = useRef<Map<string, string[]>>(new Map());
  const stableAllCrew = useMemo(() => {
    const prevOrder = prevStableKeysByScopeRef.current.get('global') ?? [];
    const stabilized = stabilizeCrewOrder(prevOrder, rawAllCrew);
    prevStableKeysByScopeRef.current.set(
      'global',
      stabilized.map((item) => item.key),
    );
    return stabilized;
  }, [rawAllCrew]);

  // Build recent projects with per-project crew lineups for Level-2 live lakeside switching.
  const recentProjects = useMemo(
    () =>
      buildRecentHomeProjects({
        tasks: tasksCtx?.tasks ?? [],
        channels: groupChat?.channels ?? [],
        allCrew: stableAllCrew,
        members: groupChat?.members ?? [],
        agentAvatarIndex: groupChat?.agentAvatarIndex,
      }),
    [groupChat?.agentAvatarIndex, groupChat?.channels, groupChat?.members, stableAllCrew, tasksCtx?.tasks],
  );

  // Clamp projectIndex whenever recentProjects shrinks; auto-close submenu if 0 projects remain.
  const clampedProjectIndex = recentProjects.length > 0
    ? Math.min(projectIndex, recentProjects.length - 1)
    : 0;
  const effectiveSubmenuOpen = submenuOpen && recentProjects.length > 0;

  // Displayed crew: exact per-project lineup while browsing Level 2 (empty project -> empty lakeside, NO global fallback),
  // stabilized per scope so busy/idle transitions NEVER reshuffle standing slots.
  const activeProject = effectiveSubmenuOpen ? recentProjects[clampedProjectIndex] ?? null : null;
  const displayedCrew: readonly LakesideCrewMember[] = useMemo(() => {
    if (activeProject) {
      if (activeProject.crew.length === 0) return [];
      const scopeKey = `project:${activeProject.key}`;
      const prevOrder = prevStableKeysByScopeRef.current.get(scopeKey) ?? [];
      const stabilized = stabilizeCrewOrder(prevOrder, activeProject.crew);
      prevStableKeysByScopeRef.current.set(
        scopeKey,
        stabilized.map((item) => item.key),
      );
      return stabilized;
    }
    return stableAllCrew;
  }, [activeProject, stableAllCrew]);

  // Unread summary prioritized by `待拍板 > @我 > 未读`.
  const unreadSummary = useMemo(
    () =>
      computeHomeUnreadSummary({
        channels: groupChat?.channels ?? [],
        messagesByChannel: groupChat?.messagesByChannel ?? {},
        totalUnreadCount: groupChat?.totalUnreadCount,
      }),
    [groupChat?.channels, groupChat?.messagesByChannel, groupChat?.totalUnreadCount],
  );

  const onlineNodeTokens = useMemo(() => collectOnlineHomeNodeTokens(nodes), [nodes]);
  const quickJumpShortcut = useMemo(() => getHomeShortcutLabel(), []);
  const palette = isDarkMode ? LAKESIDE_DARK_PALETTE : LAKESIDE_LIGHT_PALETTE;

  const handleOpenProject = useCallback(
    (project: HomeRecentProjectItem) => {
      setSubmenuOpen(false);
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
          detail: {
            kind: 'project',
            id: project.taskId,
            nodeId: project.nodeId,
          },
        }),
      );
    },
    [],
  );

  const handleOpenUnread = useCallback(() => {
    dockActions?.onDismissHomeOverlay?.();
    if (groupChat?.openGroupChat) {
      groupChat.openGroupChat(unreadSummary.topChannelId ?? undefined);
      return;
    }
    dockActions?.openGroupChat?.();
  }, [dockActions, groupChat, unreadSummary.topChannelId]);

  // Focus a menu row without letting the browser scroll the outer `overflow-hidden` stage (which would clip the Logo);
  // for Level-2 project rows, scroll ONLY the inner project list container to keep the active row fully visible.
  const focusMenuRow = useCallback((el: HTMLButtonElement | null, scrollInProjectList = false) => {
    if (!el) return;
    el.focus({ preventScroll: true });
    if (scrollInProjectList) {
      const list = projectListRef.current;
      if (list) {
        const listRect = list.getBoundingClientRect();
        const rowRect = el.getBoundingClientRect();
        if (listRect.height > 0 && rowRect.height > 0) {
          if (rowRect.top < listRect.top) {
            list.scrollTop = Math.max(0, list.scrollTop - (listRect.top - rowRect.top));
          } else if (rowRect.bottom > listRect.bottom) {
            list.scrollTop += rowRect.bottom - listRect.bottom;
          }
        } else {
          const rowTop = el.offsetTop;
          const rowBottom = rowTop + el.offsetHeight;
          if (rowTop < list.scrollTop) {
            list.scrollTop = rowTop;
          } else if (rowBottom > list.scrollTop + list.clientHeight) {
            list.scrollTop = Math.max(0, rowBottom - list.clientHeight);
          }
        }
      }
    }
    if (stageRef.current && stageRef.current.scrollTop !== 0) {
      stageRef.current.scrollTop = 0;
    }
  }, []);

  // Sync DOM focus cleanly when opening/closing Level-2 submenu so focus lands on the active menu row
  // rather than straying onto the back button (while still respecting explicit Tab navigation).
  const prevSubmenuOpenRef = useRef(effectiveSubmenuOpen);
  useEffect(() => {
    const wasOpen = prevSubmenuOpenRef.current;
    prevSubmenuOpenRef.current = effectiveSubmenuOpen;
    if (wasOpen === effectiveSubmenuOpen) return;
    if (effectiveSubmenuOpen) {
      if (projectListRef.current) {
        projectListRef.current.scrollTop = 0;
      }
      focusMenuRow(projectRowRefs.current[clampedProjectIndex] ?? null, true);
    } else if (
      !document.activeElement
      || document.activeElement === document.body
      || stageRef.current?.contains(document.activeElement)
    ) {
      focusMenuRow(primaryRowRefs.current[primaryIndex] ?? null, false);
    }
  }, [clampedProjectIndex, effectiveSubmenuOpen, focusMenuRow, primaryIndex]);

  const handleTriggerPrimaryRow = useCallback(
    (index: number) => {
      if (index === 0) {
        if (recentProjects.length > 0) {
          setProjectIndex(0);
          setSubmenuOpen(true);
        } else {
          dockActions?.openKanban?.();
        }
        return;
      }
      handleOpenUnread();
    },
    [dockActions, handleOpenUnread, recentProjects.length],
  );

  const handleClickCrewMember = useCallback(
    (member: LakesideCrewMember) => {
      if (member.busy) {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: {
              nodeId: member.nodeId,
              taskId: member.taskId,
              sessionId: member.sessionId ?? undefined,
              agentId: member.agentId ?? undefined,
              avatarPokemonId: member.pokemonId,
              label: member.displayName,
              focus: true,
            },
          }),
        );
        return;
      }

      if (groupChat?.startDmChannel) {
        void groupChat
          .startDmChannel({
            toNodeId: member.nodeId,
            toTaskId: member.taskId,
            toSessionId: member.sessionId ?? undefined,
            toAgentId: member.agentId ?? undefined,
          })
          .then((dm) => {
            groupChat.openGroupChat(dm?.id);
          })
          .catch(() => {
            groupChat.openGroupChat();
          });
        return;
      }
      dockActions?.openGroupChat?.();
    },
    [dockActions, groupChat],
  );

  const handleOpenCommandPalette = useCallback(() => {
    const isMac = quickJumpShortcut === '⌘K';
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'k',
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, [quickJumpShortcut]);

  // Keyboard navigation (`↑/↓/Enter/Esc`) strictly guarded so it NEVER hijacks ⌘K, modals, or text inputs.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(event.key)) return;
      if (isEditableOrModalTarget(event.target, stageRef.current)) return;

      if (event.key === 'Escape') {
        if (effectiveSubmenuOpen) {
          event.preventDefault();
          setSubmenuOpen(false);
        } else if (dockActions?.hasBackgroundPanels && dockActions.onDismissHomeOverlay) {
          event.preventDefault();
          dockActions.onDismissHomeOverlay();
        }
        return;
      }

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        if (effectiveSubmenuOpen) {
          const count = recentProjects.length;
          if (count > 0) {
            const nextIdx = (clampedProjectIndex + delta + count) % count;
            setProjectIndex(nextIdx);
            focusMenuRow(projectRowRefs.current[nextIdx] ?? null, true);
          }
        } else {
          const nextIdx = (primaryIndex + delta + 2) % 2;
          setPrimaryIndex(nextIdx);
          focusMenuRow(primaryRowRefs.current[nextIdx] ?? null, false);
        }
        return;
      }

      if (event.key === 'Enter') {
        // Respect explicit focus on a crew button or footer button — let its native click fire instead.
        const activeEl = document.activeElement;
        if (
          activeEl instanceof HTMLButtonElement
          && stageRef.current?.contains(activeEl)
          && !activeEl.dataset.homeMenuRow
        ) {
          return;
        }
        event.preventDefault();
        if (effectiveSubmenuOpen) {
          const target = recentProjects[clampedProjectIndex];
          if (target) handleOpenProject(target);
        } else {
          handleTriggerPrimaryRow(primaryIndex);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    clampedProjectIndex,
    dockActions,
    effectiveSubmenuOpen,
    focusMenuRow,
    handleOpenProject,
    handleTriggerPrimaryRow,
    primaryIndex,
    recentProjects,
  ]);

  return (
    <div
      ref={stageRef}
      data-testid="friday-home-watermark"
      data-home-mode={effectiveSubmenuOpen ? 'projects' : 'primary'}
      data-theme={isDarkMode ? 'dark' : 'light'}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      data-compact-stage={isCompactStage ? 'true' : 'false'}
      className="relative flex h-full w-full select-none flex-col items-center justify-between overflow-hidden bg-[var(--surface-chat)] px-4"
    >
      {/* Procedural pixel lakeside backdrop (`3x/2x/1x` integer scale + ultrawide extension + reduced-motion) */}
      <LakesideCanvas
        isDarkMode={isDarkMode}
        reducedMotion={reducedMotion}
        containerRef={stageRef}
        horizonAnchorY={horizonAnchorY}
      />

      {/* Upper half: frameless FRIDAY pixel logo + lakeside crew anchored onto the grass bank */}
      <div
        className={`relative z-10 flex min-h-0 w-full flex-col items-center justify-end ${
          isCompactStage ? 'shrink-0 pt-2 pb-1' : 'flex-1 pb-2'
        }`}
      >
        <div
          data-testid="friday-home-brand-stack"
          className={`flex flex-col items-center ${isCompactStage ? 'mb-1.5' : 'mb-8 sm:mb-10'}`}
        >
          <FridayPokemonLogo
            variant={isDarkMode ? 'silver' : 'classic'}
            className={`h-auto select-none ${
              isCompactStage ? 'w-[164px]' : 'w-[220px] sm:w-[268px]'
            }`}
          />
        </div>

        {/* Lakeside crew row (max 6 real partners; fixed 104px height prevents empty<->populated layout shift) */}
        <div
          ref={crewContainerRef}
          data-testid="lakeside-home-crew"
          data-crew-source={activeProject ? `project:${activeProject.key}` : 'all-active'}
          className="flex h-[104px] shrink-0 items-end justify-center gap-1.5 sm:gap-2.5"
        >
          {displayedCrew.map((member) => {
            const isHovered = hoveredMemberKey === member.key;
            const statusText = member.busy ? '工作中' : member.alive ? '待命' : '空闲';
            const actionHint = member.busy ? '打开终端' : '发起单聊';
            return (
              <div
                key={member.key}
                data-testid={`lakeside-crew-slot-${member.key}`}
                data-member-busy={member.busy ? 'true' : 'false'}
                data-pokemon-id={String(member.pokemonId)}
                data-shiny-active={member.isShiny ? 'true' : 'false'}
                className="relative flex w-[68px] flex-col items-center sm:w-[82px]"
              >
                {/* Hover / focus pixel nameplate (zero visual clutter at rest) */}
                {isHovered && (
                  <div
                    role="tooltip"
                    data-testid={`lakeside-crew-nameplate-${member.key}`}
                    className="friday-gba-card pointer-events-none absolute bottom-full z-20 mb-2 flex w-max max-w-[220px] flex-col items-center gap-0.5 bg-[var(--surface-card,var(--surface-bubble))] px-2.5 py-1.5 text-center shadow-sm"
                  >
                    <div className="flex max-w-full items-center gap-1.5">
                      <span className="truncate text-[12px] font-semibold leading-tight text-foreground">
                        {member.displayName}
                      </span>
                      {member.easterEggTitle && (
                        <span className="shrink-0 text-[10px] font-medium leading-none text-[var(--gba-gold-text,#975800)] dark:text-[#FFD16A]">
                          {member.easterEggTitle}
                        </span>
                      )}
                    </div>
                    {member.formName && (
                      <div
                        data-testid={`lakeside-crew-form-${member.key}`}
                        className={`flex max-w-full items-center gap-0.5 text-[10px] leading-tight ${
                          member.isShiny
                            ? 'font-semibold text-amber-700 dark:text-amber-300'
                            : 'font-medium text-fuchsia-700 dark:text-fuchsia-300'
                        }`}
                      >
                        {member.isShiny && <span aria-hidden="true">★</span>}
                        <span className="truncate">{member.formName}</span>
                      </div>
                    )}
                    <div className="flex items-center gap-1 text-[10px] leading-none text-muted-foreground">
                      <span
                        className={
                          member.busy
                            ? 'font-medium text-[var(--gba-green)]'
                            : 'text-muted-foreground'
                        }
                      >
                        {statusText}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{actionHint}</span>
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  data-testid={`lakeside-crew-btn-${member.key}`}
                  aria-label={`${member.displayName}${member.easterEggTitle ? ` ${member.easterEggTitle}` : ''}${member.formName ? ` ${member.isShiny ? `★${member.formName}` : member.formName}` : ''} · ${statusText} · ${actionHint}`}
                  onMouseEnter={() => setHoveredMemberKey(member.key)}
                  onMouseLeave={() => setHoveredMemberKey((cur) => (cur === member.key ? null : cur))}
                  onFocus={() => setHoveredMemberKey(member.key)}
                  onBlur={() => setHoveredMemberKey((cur) => (cur === member.key ? null : cur))}
                  onClick={() => handleClickCrewMember(member)}
                  className="group relative flex h-[86px] w-full cursor-pointer items-end justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-border-focus,var(--gba-brand))]"
                >
                  {/* Pixelated ground shadow ellipse */}
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute bottom-0 h-[9px] w-[52px]"
                    style={{
                      backgroundColor: palette.spriteShadow,
                      clipPath:
                        'polygon(0 33%, 15% 33%, 15% 0, 85% 0, 85% 33%, 100% 33%, 100% 66%, 82% 66%, 82% 100%, 18% 100%, 18% 66%, 0 66%)',
                    }}
                  />
                  <img
                    src={member.pokemonSrc}
                    alt={member.displayName}
                    draggable={false}
                    className={`relative z-10 max-h-[76px] max-w-[76px] object-contain transition-transform duration-150 group-hover:-translate-y-0.5 ${
                      member.isFloating ? 'mb-3.5' : 'mb-1'
                    }`}
                    style={{
                      imageRendering: 'pixelated',
                      filter: member.isShiny
                        ? 'drop-shadow(0 0 6px rgba(251, 191, 36, 0.48)) drop-shadow(0 2px 0 rgba(17, 27, 39, 0.28))'
                        : 'drop-shadow(0 2px 0 rgba(17, 27, 39, 0.22))',
                    }}
                  />
                </button>

                {/* Busy 4-dot green array underfoot (keeps exact 14px vertical reserve so slots never shift) */}
                <div className="mt-1 flex h-[14px] items-center justify-center">
                  {member.busy && (
                    <span
                      data-testid={`lakeside-crew-busy-${member.key}`}
                      className="inline-flex items-center justify-center"
                    >
                      <PixelBusyMatrix className="h-2.5 w-2.5" />
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Lower half: GBA 2-row riveted selection menu + node status / ⌘K footer */}
      <div
        className={`relative z-10 flex min-h-0 w-full flex-1 flex-col items-center justify-start overflow-hidden ${
          isCompactStage ? 'pt-2 pb-2' : 'pt-4 pb-3 sm:pt-6'
        }`}
      >
        <div
          data-testid="lakeside-home-menu"
          className="friday-gba-menu flex min-h-0 max-h-full w-full max-w-[408px] flex-col overflow-hidden bg-[var(--surface-card,var(--surface-sidebar))] px-4 py-2 text-left"
        >
          {effectiveSubmenuOpen ? (
            <div
              data-testid="lakeside-home-submenu"
              className="flex min-h-0 flex-col overflow-hidden"
            >
              <button
                type="button"
                data-testid="lakeside-home-submenu-back"
                onClick={() => setSubmenuOpen(false)}
                className="flex w-full shrink-0 cursor-pointer items-center justify-between border-b border-[var(--surface-divider,var(--surface-hairline))] px-2 py-2 text-xs text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus-visible:text-foreground"
              >
                <span className="flex items-center gap-1.5 font-medium">
                  <span aria-hidden="true">‹</span>
                  <span>最近项目</span>
                </span>
                <kbd className="font-pixel text-[9px] tracking-wider text-muted-foreground">
                  ESC
                </kbd>
              </button>

              <div
                ref={projectListRef}
                data-testid="lakeside-home-project-list"
                className="min-h-0 divide-y divide-[var(--surface-divider,var(--surface-hairline))] overflow-y-auto overscroll-contain"
              >
                {recentProjects.map((project, idx) => {
                  const isActive = idx === clampedProjectIndex;
                  return (
                    <button
                      key={project.key}
                      ref={(el) => {
                        projectRowRefs.current[idx] = el;
                      }}
                      type="button"
                      data-home-menu-row="project"
                      data-testid={`lakeside-home-project-row-${idx}`}
                      aria-current={isActive ? 'true' : undefined}
                      onMouseEnter={() => setProjectIndex(idx)}
                      onFocus={() => setProjectIndex(idx)}
                      onClick={() => handleOpenProject(project)}
                      className="flex h-11 w-full shrink-0 cursor-pointer items-center gap-3 px-2 text-left transition-colors focus:outline-none"
                    >
                      <span className="flex w-3 shrink-0 items-center justify-center">
                        {isActive && <span aria-hidden="true" className="friday-gba-cursor" />}
                      </span>
                      <span
                        className={`min-w-0 flex-1 truncate text-[15px] ${
                          isActive ? 'font-semibold text-foreground' : 'font-medium text-foreground/85'
                        }`}
                      >
                        {project.title}
                      </span>
                      {project.relativeTimeLabel && (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {project.relativeTimeLabel}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div
              data-testid="lakeside-home-primary-menu"
              className="divide-y divide-[var(--surface-divider,var(--surface-hairline))]"
            >
              {/* Row 0: 最近项目 (default active; Enter expands project picker or opens workbench if 0 projects) */}
              <button
                ref={(el) => {
                  primaryRowRefs.current[0] = el;
                }}
                type="button"
                data-home-menu-row="primary"
                data-testid="lakeside-home-menu-recent"
                aria-current={primaryIndex === 0 ? 'true' : undefined}
                onMouseEnter={() => setPrimaryIndex(0)}
                onFocus={() => setPrimaryIndex(0)}
                onClick={() => handleTriggerPrimaryRow(0)}
                className="flex h-12 w-full cursor-pointer items-center gap-3 px-2 text-left transition-colors focus:outline-none"
              >
                <span className="flex w-3 shrink-0 items-center justify-center">
                  {primaryIndex === 0 && <span aria-hidden="true" className="friday-gba-cursor" />}
                </span>
                <span className="flex-1 text-[16px] font-semibold tracking-wide text-foreground">
                  {recentProjects.length > 0 ? '最近项目' : '打开工作台'}
                </span>
                {recentProjects.length > 0 && (
                  <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                    <span>{recentProjects.length} 个项目</span>
                    <span aria-hidden="true" className="text-base leading-none">
                      ›
                    </span>
                  </span>
                )}
              </button>

              {/* Row 1: 查看未读 (prioritizes 待拍板 > @我 > 未读; never steals default Enter) */}
              <button
                ref={(el) => {
                  primaryRowRefs.current[1] = el;
                }}
                type="button"
                data-home-menu-row="primary"
                data-testid="lakeside-home-menu-unread"
                data-unread-priority={
                  unreadSummary.attentionCount > 0
                    ? 'attention'
                    : unreadSummary.mentionCount > 0
                      ? 'mention'
                      : unreadSummary.badgeCount > 0
                        ? 'unread'
                        : 'none'
                }
                aria-current={primaryIndex === 1 ? 'true' : undefined}
                onMouseEnter={() => setPrimaryIndex(1)}
                onFocus={() => setPrimaryIndex(1)}
                onClick={() => handleTriggerPrimaryRow(1)}
                className="flex h-12 w-full cursor-pointer items-center gap-3 px-2 text-left transition-colors focus:outline-none"
              >
                <span className="flex w-3 shrink-0 items-center justify-center">
                  {primaryIndex === 1 && <span aria-hidden="true" className="friday-gba-cursor" />}
                </span>
                <span className="flex-1 text-[16px] font-semibold tracking-wide text-foreground">
                  {unreadSummary.label}
                </span>
                {unreadSummary.badgeCount > 0 && (
                  <span
                    data-testid="lakeside-home-unread-count"
                    className="font-pixel shrink-0 text-[15px] leading-none text-[var(--gba-gold-text,#975800)] dark:text-[#FFD16A]"
                  >
                    {unreadSummary.badgeCount}
                  </span>
                )}
              </button>
            </div>
          )}
        </div>

        {/* Minimal footer: MAC · WIN · LINUX | ⌘K 命令面板 */}
        <footer
          data-testid="friday-home-footer"
          className={`flex shrink-0 flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground ${
            isCompactStage ? 'mt-2' : 'mt-6'
          }`}
        >
          <div
            data-testid="friday-home-status"
            className="flex items-center gap-1.5"
          >
            {onlineNodeTokens.length > 0 ? (
              onlineNodeTokens.map((token, idx) => (
                <span key={token} className="inline-flex items-center gap-1.5">
                  {idx > 0 && (
                    <span aria-hidden="true" className="text-muted-foreground/60">
                      {' · '}
                    </span>
                  )}
                  <span
                    aria-hidden="true"
                    className="inline-block h-1.5 w-1.5 shrink-0 bg-[var(--gba-green)]"
                  />
                  <span className="font-pixel text-[10px] uppercase leading-none tracking-[0.12em]">
                    {token}
                  </span>
                </span>
              ))
            ) : (
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-block h-1.5 w-1.5 shrink-0 bg-[var(--gba-green)]"
                />
                <span className="font-pixel text-[10px] uppercase leading-none tracking-[0.12em]">
                  FRIDAY ONLINE
                </span>
              </span>
            )}
          </div>

          <span
            aria-hidden="true"
            className="mx-1 h-3 w-px bg-[var(--surface-divider,var(--surface-hairline))]"
          />

          <button
            type="button"
            data-testid="friday-home-shortcuts"
            onClick={handleOpenCommandPalette}
            className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus-visible:text-foreground"
          >
            <kbd className="font-pixel text-[10px] leading-none tracking-wider text-muted-foreground">
              {quickJumpShortcut}
            </kbd>
            <span>命令面板</span>
          </button>
        </footer>
      </div>
    </div>
  );
});
