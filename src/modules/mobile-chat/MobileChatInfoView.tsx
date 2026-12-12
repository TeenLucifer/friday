import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileCode2,
  FileText,
  Loader2,
  Pin,
  Search,
} from 'lucide-react';

import {
  GROUP_MAIN_CHANNEL_ID,
  isArchivedAgentTarget,
  isProjectGroupChannel,
  lookupAuthoritativeAgentMeta,
  PokemonAvatar,
  readAvatarPokemonId,
  useGroupChat,
  usePinnedDmChannels,
} from '@/modules/group-chat';
import {
  extractMessageFileRefs,
  type MobileMessageFileRef,
} from '@/modules/mobile-chat/MobileMessageBubble';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import { COORDINATOR_TASK_ID, getCurrentSelfPeerId, normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupMessage,
  GroupMessageSearchPayload,
  MobileFilePreviewTarget,
} from '@/shared/types';

export type MobileChatInfoViewProps = {
  channelId: string;
  onBack: () => void;
  onOpenSearch: (channelId: string) => void;
  onOpenFile: (target: MobileFilePreviewTarget) => void;
  onStartDmChannel: (channelId: string) => void;
};

type InfoMemberGridItem = {
  key: string;
  displayName: string;
  nodeId: string;
  taskId: string;
  agentId: string | null;
  sessionId: string | null;
  avatarPokemonId: number | null;
  isOwner: boolean;
};

const EMPTY_FILE_MESSAGES: GroupMessage[] = [];

function normalizeSearchItems(payload: unknown): GroupMessage[] {
  const body =
    payload && typeof payload === 'object' && 'data' in payload && (payload as { data?: unknown }).data != null
      ? (payload as { data: unknown }).data
      : payload;
  const rec = (body && typeof body === 'object' ? body : {}) as Partial<GroupMessageSearchPayload>;
  return Array.isArray(rec.items) ? rec.items : [];
}

function isCodeFile(name: string): boolean {
  return /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|sh|json|ya?ml|toml|css|html|sql)$/i.test(name);
}

/**
 * Full-screen mobile chat info secondary page:
 * - Single 48px + safe-area topbar (`‹` back + `聊天信息 (N)`)
 * - Top soft rounded card with 5-column compact Pokémon avatar grid (48px avatar + short name only, zero role/level subtitles)
 *   - Tapping any member avatar in a group directly starts/opens a 1v1 DM channel (in a DM info page, returns to the current DM)
 * - Bottom iOS grouped list card: `查找聊天记录 ›`, `聊天文件 (N) ›` (expandable read-only file list), and `置顶会话` toggle for DMs
 */
export const MobileChatInfoView = memo(function MobileChatInfoView({
  channelId,
  onBack,
  onOpenSearch,
  onOpenFile,
  onStartDmChannel,
}: MobileChatInfoViewProps) {
  const {
    channels,
    activeChannel,
    messagesByChannel,
    messages: activeMessages,
    activeChannelId,
    members,
    agentAvatarIndex,
    startDmChannel,
  } = useGroupChat();

  const { selfPeerId: ctxSelfPeerId } = useNodes();
  const selfPeerId = ctxSelfPeerId || getCurrentSelfPeerId();
  const { isPinned: isChannelPinned, togglePin } = usePinnedDmChannels();

  // Controls whether the inline chat files section is expanded.
  const [filesExpanded, setFilesExpanded] = useState(false);
  // Cached file-bearing messages fetched from backend search API for this channel.
  const [fileQueryState, setFileQueryState] = useState<{
    channelId: string;
    items: GroupMessage[];
    loading: boolean;
  }>({ channelId, items: [], loading: false });
  // Member key currently awaiting `startDmChannel` resolution.
  const [startingDmKey, setStartingDmKey] = useState<string | null>(null);
  // Inline feedback banner shown when starting a 1v1 DM fails.
  const [dmError, setDmError] = useState<string | null>(null);

  const remoteFileMessages =
    fileQueryState.channelId === channelId ? fileQueryState.items : EMPTY_FILE_MESSAGES;
  const loadingFiles = fileQueryState.channelId === channelId ? fileQueryState.loading : true;

  const channel = useMemo(() => {
    if (activeChannel?.id === channelId) return activeChannel;
    return channels.find((item) => item.id === channelId) ?? null;
  }, [activeChannel, channelId, channels]);

  const isProjectGroup = channel ? isProjectGroupChannel(channel) : channelId.startsWith('project:');
  const isMainGroup = channelId === GROUP_MAIN_CHANNEL_ID;
  const isGroupChannel = isProjectGroup || isMainGroup || channel?.kind === 'group';

  // Build deduplicated 5-column member grid items using unified canonical agent/session/task keys (M-P1-8).
  const memberGridItems = useMemo<InfoMemberGridItem[]>(() => {
    const items: InfoMemberGridItem[] = [];
    const seenAgentKeys = new Set<string>();
    const seenSessionKeys = new Set<string>();
    const seenTaskKeys = new Set<string>();

    const pushItem = (item: InfoMemberGridItem) => {
      const agentKey = item.agentId ? `${item.nodeId}:agent:${item.agentId}` : null;
      const sessionKey = item.sessionId
        ? `${item.nodeId}:session:${item.sessionId.toLowerCase()}`
        : null;
      const fallbackTaskKey =
        !agentKey && !sessionKey && item.taskId ? `${item.nodeId}:task:${item.taskId}` : null;

      if (agentKey && seenAgentKeys.has(agentKey)) return;
      if (sessionKey && seenSessionKeys.has(sessionKey)) return;
      if (fallbackTaskKey && seenTaskKeys.has(fallbackTaskKey)) return;

      if (agentKey) seenAgentKeys.add(agentKey);
      if (sessionKey) seenSessionKeys.add(sessionKey);
      if (fallbackTaskKey) seenTaskKeys.add(fallbackTaskKey);
      items.push(item);
    };

    for (const p of channel?.participants ?? []) {
      if (p.kind === 'user') continue;
      const nodeId = normalizePeerId(p.nodeId, selfPeerId);
      const isOwner = p.kind === 'owner' || p.taskId === COORDINATOR_TASK_ID;
      const pMeta = p as typeof p & { agentId?: string | null; avatarPokemonId?: number | null };
      const rawAgentId = pMeta.agentId?.trim() || null;
      const rawTaskId = isOwner ? COORDINATOR_TASK_ID : (p.taskId?.trim() || rawAgentId || '');
      const rawSessionId = p.sessionId?.trim() || null;
      if (!rawTaskId && !rawAgentId) continue;

      const authMeta = lookupAuthoritativeAgentMeta(
        { nodeId, agentId: rawAgentId, taskId: rawTaskId, sessionId: rawSessionId },
        agentAvatarIndex,
      );
      const canonicalAgentId = authMeta?.id ?? rawAgentId;
      const canonicalSessionId = rawSessionId ?? authMeta?.sessionId ?? null;

      if (
        isArchivedAgentTarget(
          { nodeId, agentId: canonicalAgentId, taskId: rawTaskId, sessionId: canonicalSessionId },
          agentAvatarIndex,
        )
      ) {
        continue;
      }

      const rawLabel = p.label?.trim() || p.sessionLabel?.trim() || '';
      const displayName =
        authMeta?.name?.trim()
        || (isOwner
          ? (rawLabel && rawLabel !== COORDINATOR_TASK_ID ? rawLabel : '星期五')
          : rawLabel || p.taskTitle?.trim() || rawTaskId);

      pushItem({
        key: p.key || `${nodeId}:${canonicalAgentId || rawTaskId}:${canonicalSessionId ?? ''}`,
        displayName,
        nodeId,
        taskId: rawTaskId,
        agentId: canonicalAgentId,
        sessionId: canonicalSessionId,
        avatarPokemonId: authMeta?.avatarPokemonId ?? pMeta.avatarPokemonId ?? null,
        isOwner,
      });
    }

    // For main group, also include live registered members not explicitly listed in participants.
    if (isMainGroup) {
      for (const m of members) {
        const nodeId = normalizePeerId(m.nodeId, selfPeerId);
        const isOwner = m.role === 'owner' || m.taskId === COORDINATOR_TASK_ID;
        const authMeta = lookupAuthoritativeAgentMeta(
          {
            nodeId,
            agentId: m.agentId,
            taskId: isOwner ? COORDINATOR_TASK_ID : m.taskId,
            sessionId: m.sessionId,
          },
          agentAvatarIndex,
        );
        const canonicalAgentId = authMeta?.id ?? m.agentId?.trim() ?? null;
        const canonicalSessionId = m.sessionId?.trim() ?? authMeta?.sessionId ?? null;

        if (
          isArchivedAgentTarget(
            {
              nodeId,
              agentId: canonicalAgentId,
              taskId: m.taskId,
              sessionId: canonicalSessionId,
              memberId: m.memberId,
            },
            agentAvatarIndex,
          )
        ) {
          continue;
        }
        const displayName =
          authMeta?.name?.trim()
          || m.sessionLabel?.trim()
          || (isOwner ? '星期五' : m.taskTitle?.trim() || m.taskId);
        pushItem({
          key: m.memberId || `${nodeId}:${canonicalAgentId || m.taskId}:${canonicalSessionId ?? ''}`,
          displayName,
          nodeId,
          taskId: isOwner ? COORDINATOR_TASK_ID : m.taskId,
          agentId: canonicalAgentId,
          sessionId: canonicalSessionId,
          avatarPokemonId:
            authMeta?.avatarPokemonId
            ?? readAvatarPokemonId(m as typeof m & { avatarPokemonId?: number | null }),
          isOwner,
        });
      }
    }

    return items;
  }, [agentAvatarIndex, channel?.participants, isMainGroup, members, selfPeerId]);

  // Query backend for file messages in this channel so chat files count & list cover full history.
  useEffect(() => {
    let cancelled = false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const load = async () => {
      if (typeof api.groupChat?.searchMessages !== 'function') return;
      try {
        const response = await api.groupChat.searchMessages(
          { channelId, kind: 'file', limit: 50 },
          controller ? { signal: controller.signal } : undefined,
        );
        if (!response.ok || cancelled) {
          if (!cancelled) {
            setFileQueryState({ channelId, items: [], loading: false });
          }
          return;
        }
        const payload = await response.json().catch(() => null);
        if (!cancelled) {
          setFileQueryState({
            channelId,
            items: normalizeSearchItems(payload),
            loading: false,
          });
        }
      } catch {
        if (!cancelled) {
          setFileQueryState({ channelId, items: [], loading: false });
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [channelId]);

  const chatFiles = useMemo<MobileMessageFileRef[]>(() => {
    const localMsgs = activeChannelId === channelId ? activeMessages : (messagesByChannel[channelId] ?? []);
    const allMsgs = [...remoteFileMessages, ...localMsgs];
    const files: MobileMessageFileRef[] = [];
    const seen = new Set<string>();
    for (const msg of allMsgs) {
      for (const ref of extractMessageFileRefs(msg, selfPeerId)) {
        if (seen.has(ref.key)) continue;
        seen.add(ref.key);
        files.push(ref);
      }
    }
    return files;
  }, [activeChannelId, activeMessages, channelId, messagesByChannel, remoteFileMessages, selfPeerId]);

  const handleMemberTap = useCallback(
    async (member: InfoMemberGridItem) => {
      if (startingDmKey) return;
      setDmError(null);

      // In a 1v1 DM info page, tapping the current partner simply returns to the active DM (no duplicate stack push).
      if (!isGroupChannel) {
        onBack();
        return;
      }

      setStartingDmKey(member.key);
      try {
        const dmChannel = await startDmChannel({
          toTaskId: member.taskId,
          toNodeId: member.nodeId,
          ...(member.agentId ? { toAgentId: member.agentId } : {}),
          ...(member.sessionId ? { toSessionId: member.sessionId } : {}),
        });
        if (dmChannel?.id) {
          onStartDmChannel(dmChannel.id);
        } else {
          setDmError(`无法发起与 ${member.displayName} 的私聊，请稍后重试`);
        }
      } catch {
        setDmError(`无法发起与 ${member.displayName} 的私聊，请稍后重试`);
      } finally {
        setStartingDmKey(null);
      }
    },
    [isGroupChannel, onBack, onStartDmChannel, startDmChannel, startingDmKey],
  );

  const topbarTitle =
    isGroupChannel && memberGridItems.length > 0
      ? `聊天信息 (${memberGridItems.length})`
      : '聊天信息';

  const isDmPinned = !isGroupChannel && isChannelPinned(channelId);

  return (
    <div
      data-testid="mobile-chat-info-view"
      className="flex h-full w-full flex-col overflow-hidden bg-[#F4F5F7] text-[#111827] dark:bg-[#0D0F14] dark:text-[#F3F4F6]"
    >
      {/* Topbar */}
      <header
        data-testid="mobile-chat-info-topbar"
        className="shrink-0 bg-[#FFFFFF] dark:bg-[#171B24]"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div className="flex h-12 items-center justify-between px-1">
          <button
            type="button"
            data-testid="mobile-chat-info-back"
            aria-label="返回"
            onClick={onBack}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#111827] active:bg-black/[0.06] dark:text-[#F3F4F6] dark:active:bg-white/[0.08]"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>

          <h1
            data-testid="mobile-chat-info-title"
            className="min-w-0 flex-1 truncate px-2 text-center text-[16px] font-semibold tracking-tight"
          >
            {topbarTitle}
          </h1>

          <span aria-hidden="true" className="h-11 w-11 shrink-0" />
        </div>
      </header>

      {/* Scrollable info body */}
      <div
        className="min-h-0 flex-1 overflow-y-auto px-3.5 py-4"
        style={{ paddingBottom: 'max(24px, env(safe-area-inset-bottom))' }}
      >
        {/* Top soft rounded card: 5-column Pokémon avatar grid */}
        <section
          aria-label="聊天成员"
          data-testid="mobile-chat-info-members-card"
          className="rounded-2xl bg-[#FFFFFF] px-3.5 pb-3.5 pt-4 dark:bg-[#171B24]"
        >
          {memberGridItems.length > 0 ? (
            <div
              data-testid="mobile-chat-info-member-grid"
              className="grid grid-cols-5 gap-x-2 gap-y-4"
            >
              {memberGridItems.map((member) => {
                const isBusyStarting = startingDmKey === member.key;
                return (
                  <button
                    key={member.key}
                    type="button"
                    data-testid={`mobile-info-member-${member.agentId || member.taskId}`}
                    disabled={Boolean(startingDmKey)}
                    onClick={() => void handleMemberTap(member)}
                    className="flex min-w-0 flex-col items-center gap-1.5 rounded-xl py-1 transition-opacity active:opacity-70 disabled:opacity-60"
                  >
                    <span className="relative flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-2xl bg-[#F4F5F7] dark:bg-[#1D222E]">
                      <PokemonAvatar
                        taskId={member.isOwner ? COORDINATOR_TASK_ID : member.taskId}
                        nodeId={member.nodeId}
                        sessionId={member.sessionId}
                        avatarPokemonId={member.avatarPokemonId}
                        label={member.displayName}
                        size="lg"
                      />
                      {isBusyStarting && (
                        <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white">
                          <Loader2 className="h-4 w-4 animate-spin" />
                        </span>
                      )}
                    </span>
                    <span className="w-full truncate text-center text-[12px] leading-tight text-[#7C8598]">
                      {member.displayName}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="py-4 text-center text-[13px] text-[#7C8598]">暂无其他成员</div>
          )}

          {dmError && (
            <p
              role="alert"
              data-testid="mobile-info-dm-error"
              className="mt-3 text-center text-[12px] text-red-500 dark:text-red-400"
            >
              {dmError}
            </p>
          )}

          {isGroupChannel && memberGridItems.length > 0 && (
            <p className="mt-3.5 text-center text-[12px] text-[#8E96A4] dark:text-[#6B7280]">
              点击任意成员头像直接发起私聊
            </p>
          )}
        </section>

        {/* Bottom iOS grouped action list card */}
        <section
          aria-label="聊天功能"
          data-testid="mobile-chat-info-actions-card"
          className="mt-3.5 overflow-hidden rounded-2xl bg-[#FFFFFF] dark:bg-[#171B24]"
        >
          {/* Row 1: Search chat history */}
          <button
            type="button"
            data-testid="mobile-info-search-row"
            onClick={() => onOpenSearch(channelId)}
            className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left transition-colors active:bg-black/[0.04] dark:active:bg-white/[0.05]"
          >
            <Search className="h-[19px] w-[19px] shrink-0 text-[#7C8598]" />
            <span className="min-w-0 flex-1 text-[15px] font-medium">查找聊天记录</span>
            <ChevronRight className="h-4 w-4 shrink-0 text-[#9CA3AF]" />
          </button>

          <div className="mx-4 h-px bg-black/[0.04] dark:bg-white/[0.05]" />

          {/* Row 2: Chat files (expandable read-only file list) */}
          <button
            type="button"
            data-testid="mobile-info-files-row"
            aria-expanded={filesExpanded}
            onClick={() => setFilesExpanded((prev) => !prev)}
            className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left transition-colors active:bg-black/[0.04] dark:active:bg-white/[0.05]"
          >
            <FileText className="h-[19px] w-[19px] shrink-0 text-[#7C8598]" />
            <span className="min-w-0 flex-1 text-[15px] font-medium">
              聊天文件{chatFiles.length > 0 ? ` (${chatFiles.length})` : ''}
            </span>
            {loadingFiles && chatFiles.length === 0 ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#9CA3AF]" />
            ) : filesExpanded ? (
              <ChevronDown className="h-4 w-4 shrink-0 text-[#9CA3AF]" />
            ) : (
              <ChevronRight className="h-4 w-4 shrink-0 text-[#9CA3AF]" />
            )}
          </button>

          {filesExpanded && (
            <div
              data-testid="mobile-info-files-list"
              className="bg-[#F9FAFB] px-3 pb-3 pt-1 dark:bg-[#131720]"
            >
              {loadingFiles && chatFiles.length === 0 ? (
                <div className="flex items-center justify-center gap-1.5 py-4 text-[13px] text-[#7C8598]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>正在加载聊天文件…</span>
                </div>
              ) : chatFiles.length === 0 ? (
                <div className="py-4 text-center text-[13px] text-[#7C8598]">
                  本会话暂无聊天文件
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {chatFiles.map((file) => (
                    <button
                      key={file.key}
                      type="button"
                      data-testid="mobile-info-file-item"
                      onClick={() =>
                        onOpenFile({
                          filePath: file.filePath,
                          nodeId: file.nodeId,
                          title: file.title,
                          channelId,
                        })
                      }
                      className="flex min-h-[48px] w-full items-center gap-2.5 rounded-xl bg-[#FFFFFF] px-3 py-2 text-left transition-colors active:bg-[#ECEFF4] dark:bg-[#1D222E] dark:active:bg-[#252B3B]"
                    >
                      {isCodeFile(file.title) ? (
                        <FileCode2 className="h-4 w-4 shrink-0 text-[#60A5FA]" />
                      ) : (
                        <FileText className="h-4 w-4 shrink-0 text-[#60A5FA]" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[14px] font-medium text-[#111827] dark:text-[#E5E7EB]">
                          {file.title}
                        </div>
                        <div className="truncate text-[11px] text-[#7C8598]">{file.filePath}</div>
                      </div>
                      <ChevronRight className="h-4 w-4 shrink-0 text-[#9CA3AF]" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Row 3: Pin DM channel toggle (1v1 DMs only) */}
          {!isGroupChannel && (
            <>
              <div className="mx-4 h-px bg-black/[0.04] dark:bg-white/[0.05]" />
              <div className="flex min-h-[52px] items-center justify-between gap-3 px-4 py-3">
                <div className="flex items-center gap-3">
                  <Pin className="h-[19px] w-[19px] shrink-0 text-[#7C8598]" />
                  <span className="text-[15px] font-medium">置顶会话</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isDmPinned}
                  data-testid="mobile-info-pin-toggle"
                  onClick={() => togglePin(channelId)}
                  className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors ${
                    isDmPinned ? 'bg-[#2563EB]' : 'bg-black/15 dark:bg-white/15'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                      isDmPinned ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
});
