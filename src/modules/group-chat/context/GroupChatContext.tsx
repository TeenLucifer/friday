import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject, ReactNode } from 'react';
import type { JSONContent } from '@tiptap/core';

import {
  buildLegacyMessageSortKey,
  compareHlc,
  parseCanonicalAgentKey,
  parseCanonicalDmChannelId,
  type SyncChangesResponse,
  type SyncDeltaEvent,
  type SyncDomain,
} from '@shared/sync-contract';
import {
  buildAgentAvatarIndex,
  EMPTY_AGENT_AVATAR_INDEX,
  hydrateChannelWithAgentAvatarIndex,
  hydrateMembersWithAgentAvatarIndex,
  isArchivedAgentTarget,
  type AgentAvatarIndex,
  type AgentAvatarSourceRecord,
} from '@/modules/group-chat/agentAvatarIndex';
import type { ComposerReplyQuote } from '@/modules/group-chat/chatContextMenuHelpers';
import {
  hideChannel,
  isChannelHidden,
  unhideChannel,
  useHiddenChannels,
} from '@/modules/group-chat/hiddenChannelsStore';
import { clearComposerDraftSelection } from '@/modules/group-chat/tiptap/composerDraftSelectionStore';
import {
  isAgentToAgentDmChannel,
  isArchivedProjectChannel,
  isProjectGroupChannel,
  resolveChannelOwnerNodeId,
} from '@/modules/group-chat/channelDisplay';
import {
  buildOfflineRemoteNodeIdSet,
  isRemoteNodeOffline,
  mergeChatNodeStatuses,
  resolveStructuredMentionBadge,
} from '@/modules/group-chat/structuredMentions';
import { subscribeMegaVariantMap, subscribeShinyVariantMap } from '@/shared/megaVariantStore';
import {
  fetchAndCacheNodeProviderProbes,
  getNodeProviderProbes,
  subscribeProviderProbes,
} from '@/shared/providerProbesStore';
import { useAuth } from '@/modules/auth';
import { useNodes } from '@/modules/nodes';
import {
  api,
  getFreshAgentsSnapshot,
  readApiErrorMessage,
  readApiJson,
  subscribeAgentsSnapshot,
} from '@/shared/api';
import { expireAuthSession, isAuthTokenExpired } from '@/shared/authToken';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import {
  FRIDAY_NODES_UPDATED_EVENT,
  FRIDAY_NODE_UNPAIRED_EVENT,
  FRIDAY_SYNC_DELTA_EVENT,
  isLocalNode,
  normalizePeerId,
  OWNER_NODE_OFFLINE_CODE,
  setCurrentSelfPeerId,
} from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupChannelsPayload,
  GroupCreateDmPayload,
  GroupMarkReadPayload,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMembersPayload,
  GroupMessage,
  GroupMessagesPayload,
  GroupNotification,
  GroupPostMessagePayload,
  GroupUnassignedTaskRecord,
} from '@/shared/types';
import { IS_PLATFORM } from '@/shared/utils';

export const GROUP_MAIN_CHANNEL_ID = 'group' as const;
export const GROUP_CHAT_DRAFTS_STORAGE_KEY = 'friday.v3.groupChat.drafts';
export const GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY = 'friday.v3.groupChat.activeChannelId';
export const FRIDAY_GROUP_MESSAGE_DELETED_EVENT = 'friday:group-chat-message-deleted' as const;

export type DeleteGroupMessageEventDetail = {
  msgUid: string;
  channelId: string;
  deletedAt?: string;
};

export type DeleteGroupMessageResult = {
  ok: boolean;
  msgUid: string;
  channelId: string;
  deletedAt?: string;
  error?: string;
};

const MAX_ACTIVE_TOASTS = 2;
const TOAST_AUTO_DISMISS_MS = 4_500;
const PAGE_SIZE = 20;
const MAX_RECONNECT_GAP_PAGES = 5;
const MAX_CACHED_MESSAGES_ON_SWITCH = PAGE_SIZE;
const BUSY_CHANGE_MEMBER_REFRESH_DEBOUNCE_MS = 300;
const WS_MESSAGE_MEMBER_REFRESH_DELAY_MS = 400;
const SYNC_DELTA_REFRESH_DEBOUNCE_MS = 180;
const OPEN_CHAT_MEMBER_POLL_INTERVAL_MS = 10_000;
const MIN_MEMBER_POLL_COOLDOWN_MS = 3_000;
const EMPTY_MESSAGES: GroupMessage[] = [];
const EMPTY_PENDING_OUTGOING: PendingOutgoingMessage[] = [];

type GroupSocketStatus = 'connecting' | 'connected' | 'disconnected';

type AgentProgressionUpdatedWsFrame = {
  type: 'agent.progression_updated';
  nodeId: string;
  agentId: string;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  expTokens?: number;
  exp?: number;
  level?: number;
  currentLevelExp?: number;
  nextLevelExp?: number;
  levelProgressPct?: number;
  isMaxLevel?: boolean;
  everstone?: boolean;
  availableEvolutions?: Array<{
    to: number;
    minLevel: number;
    trigger: string;
  }>;
  leveledUp?: boolean;
  evolutionUnlocked?: boolean;
};

type GroupWsIncomingFrame =
  | {
      type: 'group_chat.connected';
      selfPeerId?: string;
      localChangeSeq?: number;
      channels?: GroupChannelSummary[];
      unreadCount?: number;
      totalUnreadCount?: number;
    }
  | {
      type: 'sync_delta';
      localChangeSeq?: number;
      domains?: SyncDomain[];
      changedChannels?: string[];
    }
  | {
      type: 'group_chat.message';
      channelId?: string;
      channel?: GroupChannelSummary;
      message?: GroupMessage;
      unreadCount?: number;
      channelUnreadCount?: number;
      totalUnreadCount?: number;
    }
  | {
      type: 'group_chat.message_deleted';
      channelId?: string;
      msgUid?: string;
      deletedAt?: string;
      channel?: GroupChannelSummary;
      unreadCount?: number;
      channelUnreadCount?: number;
      totalUnreadCount?: number;
    }
  | {
      type: 'group_chat.read' | 'group_chat.unread' | 'read_cursor_updated';
      channelId?: string;
      readerId?: string;
      lastReadSortKey?: string | null;
      unreadCount?: number;
      channelUnreadCount?: number;
      totalUnreadCount?: number;
    }
  | {
      type: 'group_chat.channel';
      channel?: GroupChannelSummary;
      totalUnreadCount?: number;
    }
  | {
      type: 'group_chat.notification';
      channelId?: string;
      notification?: GroupNotification;
    }
  | {
      type: 'group_chat.focus' | 'focus_channel';
      channelId?: string | null;
      msgUid?: string | null;
      sortKey?: string | null;
    }
  | {
      type: 'nodes_updated';
      nodeId?: string;
      peerId?: string;
      status?: string;
      unpaired?: boolean;
    }
  | {
      type: 'agents_updated' | 'agent_meta_updated';
      nodeId?: string;
      agentId?: string;
    }
  | {
      type: 'tasks_updated';
      nodeId?: string;
      taskId?: string;
    }
  | AgentProgressionUpdatedWsFrame;

export type SendNoticeState = {
  channelId: string;
  kind: 'info' | 'warning';
  message: string;
};

export type ChatFilesDrawerRequest = {
  requestId: number;
  channelId?: string | null;
  path: string;
  label: string;
  nodeId: string;
  mode: 'project' | 'ad-hoc';
};

export type ChatMessageSearchRequest = {
  requestId: number;
  channelId?: string | null;
  initialQuery?: string;
};

export type ChatHistoryBrowseState = {
  channelId: string;
  anchorMsgUid: string;
  messages: GroupMessage[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  isLoadingBefore: boolean;
  isLoadingAfter: boolean;
};

export type StartDmTarget = {
  toTaskId?: string;
  toNodeId?: string;
  toSessionId?: string;
  toMemberId?: string;
  toAgentId?: string;
};

export type PendingChatImage = {
  id: string;
  name: string;
  previewUrl: string;
  status: 'uploading' | 'ready' | 'error';
  uploadedPath?: string;
  errorMessage?: string;
};

export type SelectedComposerMention = {
  id: string;
  displayName: string;
  nodeTag: string | null;
  avatarPokemonId?: number | null;
  nodeId: string;
  taskId: string;
  sessionId?: string | null;
  isOwner?: boolean;
  isAll?: boolean;
};

export type ChannelComposerDraft = {
  /** Authoritative Tiptap rich inline-mention document JSON when edited via GroupChatTiptapEditor. */
  doc?: JSONContent | null;
  text: string;
  pendingImages: PendingChatImage[];
  mentions: SelectedComposerMention[];
  /** Optional Phase 1 lightweight reply quote attached to this channel draft. */
  replyQuote?: ComposerReplyQuote | null;
};

export const EMPTY_CHANNEL_DRAFT: ChannelComposerDraft = {
  doc: null,
  text: '',
  pendingImages: [],
  mentions: [],
  replyQuote: null,
};

export type GroupChatDraftsContextValue = {
  draftsByChannel: Record<string, ChannelComposerDraft>;
  /** Monotonic per-channel version bumped when a draft is externally restored (e.g. 403 rollback) so mounted Tiptap editors sync visibly. */
  draftSyncVersionByChannel?: Record<string, number>;
  setChannelDraftDocument: (
    channelId: string,
    payload: {
      doc: JSONContent | null;
      text: string;
      mentions: SelectedComposerMention[];
    },
  ) => void;
  setChannelDraftText: (channelId: string, updater: string | ((prev: string) => string)) => void;
  setChannelDraftImages: (
    channelId: string,
    updater: PendingChatImage[] | ((prev: PendingChatImage[]) => PendingChatImage[]),
  ) => void;
  setChannelDraftMentions: (
    channelId: string,
    updater: SelectedComposerMention[] | ((prev: SelectedComposerMention[]) => SelectedComposerMention[]),
  ) => void;
  setChannelDraftReplyQuote: (channelId: string, quote: ComposerReplyQuote | null) => void;
  clearChannelDraft: (channelId: string, options?: { revokeObjectUrls?: boolean }) => void;
};

export type PendingOutgoingMessage = {
  clientMsgId: string;
  channelId: string;
  content: string;
  mentions: string[];
  artifacts: string[];
  status: 'sending' | 'failed';
  errorMessage?: string | null;
  createdAt: string;
  /** Optional one-shot cleanup callback to revoke staged image object URLs once delivered or dismissed. */
  revokePreviewUrls?: () => void;
};

export type SendMessageOptions = {
  clientMsgId?: string;
  /** Frozen draft restored ONLY on `OWNER_NODE_OFFLINE` (403) when the channel composer is still empty. */
  offlineDraftFallback?: ChannelComposerDraft | null;
  /** One-shot callback invoked when the pending entry is delivered or dismissed. */
  revokePreviewUrls?: () => void;
};

export type GroupChatContextValue = {
  isOpen: boolean;
  channels: GroupChannelSummary[];
  activeChannelId: string;
  activeChannel: GroupChannelSummary;
  messagesByChannel: Record<string, GroupMessage[]>;
  messages: GroupMessage[];
  /** Per-channel in-flight / failed optimistic outgoing messages keyed by channelId. */
  pendingOutgoingByChannel?: Record<string, PendingOutgoingMessage[]>;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingChannels: boolean;
  isLoadingMembers: boolean;
  isLoadingOlder: boolean;
  /** True only when the active channel has an outgoing message currently in flight (isolated per channel). */
  isSending: boolean;
  error: string | null;
  unreadCount: number;
  totalUnreadCount: number;
  connectionStatus: GroupSocketStatus;
  notifications: GroupNotification[];
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  memberNodes: GroupMemberNodeStatus[];
  /** Node-scoped authoritative Pokémon avatar lookup built from `/api/agents?scope=all` (covers remote nodes). */
  agentAvatarIndex: AgentAvatarIndex;
  /** Incremented whenever a `sync_delta` with domain `'blob'` arrives so missing image attachments auto-retry. */
  blobSyncVersion: number;
  /** Non-blocking notice for the active channel (e.g. `OWNER_NODE_OFFLINE` draft preservation or `skippedOfflineMentions`). */
  sendNotice: SendNoticeState | null;
  clearSendNotice: () => void;
  selectChannel: (channelId: string) => void;
  setChannelHidden: (channelId: string, hidden: boolean) => Promise<void>;
  startDmChannel: (target: StartDmTarget) => Promise<GroupChannelSummary | null>;
  openGroupChat: (channelId?: string) => void;
  setPanelActive: (active: boolean) => void;
  registerOpenGroupChatPanel: (handler: () => void) => () => void;
  refreshChannels: (options?: { silent?: boolean }) => Promise<void>;
  refreshMembers: (options?: { silent?: boolean }) => Promise<void>;
  refreshAgentAvatars: () => Promise<void>;
  refreshMessages: (channelId?: string) => Promise<void>;
  loadOlderMessages: (channelId?: string) => Promise<void>;
  sendMessage: (
    content: string,
    mentions?: string[],
    channelId?: string,
    artifacts?: string[],
    options?: SendMessageOptions,
  ) => Promise<GroupMessage | null>;
  retryPendingMessage?: (channelId: string, clientMsgId: string) => Promise<GroupMessage | null>;
  dismissPendingMessage?: (channelId: string, clientMsgId: string) => void;
  deleteMessage?: (msgUid: string, channelId?: string) => Promise<DeleteGroupMessageResult>;
  markRead: (lastReadSortKey?: string, channelId?: string) => Promise<void>;
  resumeAutoWakeup: (channelId: string) => Promise<GroupChannelSummary | null>;
  dismissNotification: (id: string) => void;
  pauseNotificationTimer?: (id: string) => void;
  resumeNotificationTimer?: (id: string) => void;
  /** Latest pending request to open the right-hand chat Files drawer (used by channel menu, member menu, and detail drawer). */
  pendingFilesDrawerRequest?: ChatFilesDrawerRequest | null;
  requestChatFilesDrawer?: (request: Omit<ChatFilesDrawerRequest, 'requestId'>) => void;
  clearChatFilesDrawerRequest?: (requestId?: number) => void;
  /** Latest pending request to open the in-chat message search panel (used by left sidebar global search). */
  pendingSearchRequest?: ChatMessageSearchRequest | null;
  requestChatMessageSearch?: (request: Omit<ChatMessageSearchRequest, 'requestId'>) => void;
  clearChatMessageSearchRequest?: (requestId?: number) => void;
  /** Non-null while viewing historical context around a searched message (isolated from live tail). */
  historyBrowse?: ChatHistoryBrowseState | null;
  jumpToMessageAround?: (channelId: string, msgUid: string) => Promise<boolean>;
  loadHistoryBrowseBefore?: () => Promise<void>;
  loadHistoryBrowseAfter?: () => Promise<void>;
  exitHistoryBrowse?: () => void;
};

const GroupChatContext = createContext<GroupChatContextValue | null>(null);
const GroupChatDraftsContext = createContext<GroupChatDraftsContextValue | null>(null);

function areShallowJsonEqual<T>(prev: T, next: T): boolean {
  if (prev === next) return true;
  try {
    return JSON.stringify(prev) === JSON.stringify(next);
  } catch {
    return false;
  }
}

function readPersistedDraftsByChannel(): Record<string, ChannelComposerDraft> {
  if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(GROUP_CHAT_DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const restored: Record<string, ChannelComposerDraft> = {};
    for (const [rawChannelId, rawEntry] of Object.entries(parsed as Record<string, unknown>)) {
      const channelId = rawChannelId.trim();
      if (!channelId || !rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        continue;
      }
      const entry = rawEntry as Partial<ChannelComposerDraft>;
      const text = typeof entry.text === 'string' ? entry.text : '';
      const doc = entry.doc && typeof entry.doc === 'object' && !Array.isArray(entry.doc)
        ? entry.doc
        : null;
      const mentions = Array.isArray(entry.mentions)
        ? entry.mentions.filter(
            (m): m is SelectedComposerMention =>
              Boolean(m && typeof m === 'object' && typeof m.id === 'string' && typeof m.displayName === 'string'),
          )
        : [];
      const pendingImages = Array.isArray(entry.pendingImages)
        ? entry.pendingImages
            .filter(
              (img): img is PendingChatImage =>
                Boolean(
                  img
                  && typeof img === 'object'
                  && img.status === 'ready'
                  && typeof img.uploadedPath === 'string'
                  && img.uploadedPath.trim(),
                ),
            )
            .map((img) => ({
              id: typeof img.id === 'string' ? img.id : `restored-${Math.random().toString(36).slice(2, 8)}`,
              name: typeof img.name === 'string' ? img.name : 'image.png',
              previewUrl: '',
              status: 'ready' as const,
              uploadedPath: img.uploadedPath!.trim(),
            }))
        : [];
      const replyQuote =
        entry.replyQuote
        && typeof entry.replyQuote === 'object'
        && typeof entry.replyQuote.msgUid === 'string'
        && entry.replyQuote.msgUid.trim().length > 0
        && typeof entry.replyQuote.senderName === 'string'
        && typeof entry.replyQuote.excerpt === 'string'
          ? entry.replyQuote
          : null;
      if (!text && mentions.length === 0 && pendingImages.length === 0 && !replyQuote) {
        continue;
      }
      restored[channelId] = {
        doc,
        text,
        pendingImages,
        mentions,
        replyQuote,
      };
    }
    return restored;
  } catch {
    return {};
  }
}

function writePersistedDraftsByChannel(drafts: Record<string, ChannelComposerDraft>): void {
  if (typeof window === 'undefined' || typeof window.localStorage?.setItem !== 'function') {
    return;
  }
  try {
    const serializable: Record<string, ChannelComposerDraft> = {};
    let count = 0;
    for (const [channelId, draft] of Object.entries(drafts)) {
      const readyImages = draft.pendingImages
        .filter((img) => img.status === 'ready' && Boolean(img.uploadedPath?.trim()))
        .map((img) => ({
          id: img.id,
          name: img.name,
          previewUrl: '',
          status: 'ready' as const,
          uploadedPath: img.uploadedPath!.trim(),
        }));
      if (!draft.text && draft.mentions.length === 0 && readyImages.length === 0 && !draft.replyQuote) {
        continue;
      }
      serializable[channelId] = {
        doc: draft.doc ?? null,
        text: draft.text,
        pendingImages: readyImages,
        mentions: draft.mentions,
        replyQuote: draft.replyQuote ?? null,
      };
      count += 1;
    }
    if (count === 0) {
      window.localStorage.removeItem?.(GROUP_CHAT_DRAFTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(GROUP_CHAT_DRAFTS_STORAGE_KEY, JSON.stringify(serializable));
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function readPersistedActiveChannelId(): string | null {
  if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') {
    return null;
  }
  try {
    const stored = window.localStorage.getItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY)?.trim();
    return stored || null;
  } catch {
    return null;
  }
}

function writePersistedActiveChannelId(channelId: string): void {
  if (typeof window === 'undefined' || typeof window.localStorage?.setItem !== 'function') {
    return;
  }
  try {
    const trimmed = channelId.trim();
    if (!trimmed) {
      window.localStorage.removeItem?.(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY);
    } else {
      window.localStorage.setItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY, trimmed);
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

const MAX_SYNC_CATCHUP_PAGES = 5;
const ALL_SYNC_DOMAINS: readonly SyncDomain[] = [
  'node',
  'agent',
  'task',
  'subtask',
  'task_member',
  'channel',
  'message',
  'read_cursor',
  'blob',
];

function extractReadCursorChannelId(
  payload: Record<string, unknown> | null | undefined,
  entityKey: string | null | undefined,
): string {
  const fromPayload = typeof payload?.channelId === 'string' ? payload.channelId.trim() : '';
  if (fromPayload) return fromPayload;
  const rawKey = typeof entityKey === 'string' ? entityKey.trim() : '';
  if (!rawKey) return '';
  const atIndex = rawKey.indexOf('@');
  if (atIndex >= 0) {
    return rawKey.slice(atIndex + 1).trim();
  }
  return rawKey;
}

/** Isolates high-frequency per-channel composer draft edits so typing never re-renders unrelated GroupChatContext consumers. */
function GroupChatDraftsProvider({
  children,
  clearDraftRef,
  restoreDraftIfEmptyRef,
}: {
  children: ReactNode;
  clearDraftRef: MutableRefObject<((channelId: string, options?: { revokeObjectUrls?: boolean }) => void) | null>;
  restoreDraftIfEmptyRef: MutableRefObject<((channelId: string, snapshot: ChannelComposerDraft) => boolean) | null>;
}) {
  // Persists unsent per-channel drafts across page refreshes so typed text/mentions/quotes are never silently lost.
  const [draftsByChannel, setDraftsByChannel] = useState<Record<string, ChannelComposerDraft>>(
    readPersistedDraftsByChannel,
  );
  const [draftSyncVersionByChannel, setDraftSyncVersionByChannel] = useState<Record<string, number>>({});
  const draftsByChannelRef = useRef<Record<string, ChannelComposerDraft>>(draftsByChannel);
  useEffect(() => {
    draftsByChannelRef.current = draftsByChannel;
    writePersistedDraftsByChannel(draftsByChannel);
  }, [draftsByChannel]);

  const updateDraftsByChannel = useCallback(
    (updater: (prev: Record<string, ChannelComposerDraft>) => Record<string, ChannelComposerDraft>) => {
      const next = updater(draftsByChannelRef.current);
      if (next === draftsByChannelRef.current) return;
      draftsByChannelRef.current = next;
      setDraftsByChannel(next);
    },
    [],
  );

  const setChannelDraftDocument = useCallback(
    (
      channelId: string,
      payload: {
        doc: JSONContent | null;
        text: string;
        mentions: SelectedComposerMention[];
      },
    ) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      if (payload.text === '' && payload.mentions.length === 0) {
        clearComposerDraftSelection(normalizedId);
      }
      updateDraftsByChannel((prev) => {
        const current = prev[normalizedId] ?? EMPTY_CHANNEL_DRAFT;
        const isEmptyText = payload.text === '';
        const isEmptyMentions = payload.mentions.length === 0;
        if (isEmptyText && isEmptyMentions && current.pendingImages.length === 0 && !current.replyQuote) {
          if (!(normalizedId in prev)) return prev;
          const rest = { ...prev };
          delete rest[normalizedId];
          return rest;
        }
        return {
          ...prev,
          [normalizedId]: {
            ...current,
            doc: isEmptyText && isEmptyMentions ? null : payload.doc,
            text: payload.text,
            mentions: payload.mentions,
          },
        };
      });
    },
    [updateDraftsByChannel],
  );

  const setChannelDraftText = useCallback(
    (channelId: string, updater: string | ((prev: string) => string)) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      updateDraftsByChannel((prev) => {
        const current = prev[normalizedId] ?? EMPTY_CHANNEL_DRAFT;
        const nextText = typeof updater === 'function' ? updater(current.text) : updater;
        if (nextText === current.text) return prev;
        if (nextText === '' && current.pendingImages.length === 0 && current.mentions.length === 0 && !current.replyQuote) {
          if (!(normalizedId in prev)) return prev;
          const rest = { ...prev };
          delete rest[normalizedId];
          return rest;
        }
        return {
          ...prev,
          [normalizedId]: {
            ...current,
            text: nextText,
          },
        };
      });
    },
    [updateDraftsByChannel],
  );

  const setChannelDraftImages = useCallback(
    (
      channelId: string,
      updater: PendingChatImage[] | ((prev: PendingChatImage[]) => PendingChatImage[]),
    ) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      updateDraftsByChannel((prev) => {
        const current = prev[normalizedId] ?? EMPTY_CHANNEL_DRAFT;
        const nextImages = typeof updater === 'function' ? updater(current.pendingImages) : updater;
        if (nextImages === current.pendingImages) return prev;
        if (current.text === '' && nextImages.length === 0 && current.mentions.length === 0 && !current.replyQuote) {
          if (!(normalizedId in prev)) return prev;
          const rest = { ...prev };
          delete rest[normalizedId];
          return rest;
        }
        return {
          ...prev,
          [normalizedId]: {
            ...current,
            pendingImages: nextImages,
          },
        };
      });
    },
    [updateDraftsByChannel],
  );

  const setChannelDraftMentions = useCallback(
    (
      channelId: string,
      updater: SelectedComposerMention[] | ((prev: SelectedComposerMention[]) => SelectedComposerMention[]),
    ) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      updateDraftsByChannel((prev) => {
        const current = prev[normalizedId] ?? EMPTY_CHANNEL_DRAFT;
        const nextMentions = typeof updater === 'function' ? updater(current.mentions) : updater;
        if (nextMentions === current.mentions) return prev;
        if (current.text === '' && current.pendingImages.length === 0 && nextMentions.length === 0 && !current.replyQuote) {
          if (!(normalizedId in prev)) return prev;
          const rest = { ...prev };
          delete rest[normalizedId];
          return rest;
        }
        return {
          ...prev,
          [normalizedId]: {
            ...current,
            mentions: nextMentions,
          },
        };
      });
    },
    [updateDraftsByChannel],
  );

  const setChannelDraftReplyQuote = useCallback(
    (channelId: string, quote: ComposerReplyQuote | null) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      updateDraftsByChannel((prev) => {
        const current = prev[normalizedId] ?? EMPTY_CHANNEL_DRAFT;
        if (!quote) {
          if (!current.replyQuote) return prev;
          if (current.text === '' && current.pendingImages.length === 0 && current.mentions.length === 0) {
            if (!(normalizedId in prev)) return prev;
            const rest = { ...prev };
            delete rest[normalizedId];
            return rest;
          }
          return {
            ...prev,
            [normalizedId]: {
              ...current,
              replyQuote: null,
            },
          };
        }
        return {
          ...prev,
          [normalizedId]: {
            ...current,
            replyQuote: quote,
          },
        };
      });
    },
    [updateDraftsByChannel],
  );

  const clearChannelDraft = useCallback(
    (channelId: string, options?: { revokeObjectUrls?: boolean }) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      clearComposerDraftSelection(normalizedId);
      const shouldRevoke = options?.revokeObjectUrls ?? false;
      updateDraftsByChannel((prev) => {
        const existing = prev[normalizedId];
        if (!existing) return prev;
        if (shouldRevoke && typeof URL.revokeObjectURL === 'function') {
          for (const item of existing.pendingImages) {
            if (item.previewUrl) {
              URL.revokeObjectURL(item.previewUrl);
            }
          }
        }
        const rest = { ...prev };
        delete rest[normalizedId];
        return rest;
      });
    },
    [updateDraftsByChannel],
  );

  const restoreChannelDraftIfEmpty = useCallback(
    (channelId: string, snapshot: ChannelComposerDraft): boolean => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      const existing = draftsByChannelRef.current[normalizedId];
      const existingHasContent = Boolean(
        existing
        && (existing.text.trim().length > 0
          || existing.mentions.length > 0
          || existing.pendingImages.length > 0
          || Boolean(existing.replyQuote)),
      );
      if (existingHasContent) return false;
      const snapshotHasContent = Boolean(
        snapshot.text.trim().length > 0
        || snapshot.mentions.length > 0
        || snapshot.pendingImages.length > 0
        || Boolean(snapshot.replyQuote),
      );
      if (!snapshotHasContent) return false;
      updateDraftsByChannel((prev) => ({
        ...prev,
        [normalizedId]: snapshot,
      }));
      setDraftSyncVersionByChannel((prev) => ({
        ...prev,
        [normalizedId]: (prev[normalizedId] ?? 0) + 1,
      }));
      return true;
    },
    [updateDraftsByChannel],
  );

  useEffect(() => {
    clearDraftRef.current = clearChannelDraft;
    restoreDraftIfEmptyRef.current = restoreChannelDraftIfEmpty;
    return () => {
      if (clearDraftRef.current === clearChannelDraft) {
        clearDraftRef.current = null;
      }
      if (restoreDraftIfEmptyRef.current === restoreChannelDraftIfEmpty) {
        restoreDraftIfEmptyRef.current = null;
      }
    };
  }, [clearChannelDraft, clearDraftRef, restoreChannelDraftIfEmpty, restoreDraftIfEmptyRef]);

  // Release all remaining blob: object URLs when the workspace provider unmounts.
  useEffect(
    () => () => {
      if (typeof URL.revokeObjectURL !== 'function') return;
      for (const draft of Object.values(draftsByChannelRef.current)) {
        for (const item of draft.pendingImages) {
          if (item.previewUrl) {
            URL.revokeObjectURL(item.previewUrl);
          }
        }
      }
    },
    [],
  );

  const value = useMemo<GroupChatDraftsContextValue>(
    () => ({
      draftsByChannel,
      draftSyncVersionByChannel,
      setChannelDraftDocument,
      setChannelDraftText,
      setChannelDraftImages,
      setChannelDraftMentions,
      setChannelDraftReplyQuote,
      clearChannelDraft,
    }),
    [
      clearChannelDraft,
      draftSyncVersionByChannel,
      draftsByChannel,
      setChannelDraftDocument,
      setChannelDraftImages,
      setChannelDraftMentions,
      setChannelDraftReplyQuote,
      setChannelDraftText,
    ],
  );

  return (
    <GroupChatDraftsContext.Provider value={value}>
      {children}
    </GroupChatDraftsContext.Provider>
  );
}

function createDefaultGroupChannel(): GroupChannelSummary {
  const now = new Date().toISOString();
  return {
    id: GROUP_MAIN_CHANNEL_ID,
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: now,
    updatedAt: now,
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };
}

function sortChannels(list: GroupChannelSummary[]): GroupChannelSummary[] {
  const byId = new Map<string, GroupChannelSummary>();
  for (const item of list) {
    byId.set(item.id, item);
  }
  if (!byId.has(GROUP_MAIN_CHANNEL_ID)) {
    // Older servers omit hidden channels. A search result can explicitly restore it via PATCH.
    byId.set(GROUP_MAIN_CHANNEL_ID, { ...createDefaultGroupChannel(), hidden: true });
  }
  return Array.from(byId.values()).sort((a, b) => {
    // Align with sidebar ordering (`lastMessageAt -> createdAt -> id`) so non-message `updatedAt`
    // bumps (e.g. background metadata sync) never reorder channels or defeat `areShallowJsonEqual`.
    const aLastMsg = Date.parse(a.lastMessageAt || '') || 0;
    const bLastMsg = Date.parse(b.lastMessageAt || '') || 0;
    if (aLastMsg !== bLastMsg) return bLastMsg - aLastMsg;
    const aCreated = Date.parse(a.createdAt || '') || 0;
    const bCreated = Date.parse(b.createdAt || '') || 0;
    if (aCreated !== bCreated) return bCreated - aCreated;
    return a.id.localeCompare(b.id);
  });
}

function upsertChannel(list: GroupChannelSummary[], incoming: GroupChannelSummary): GroupChannelSummary[] {
  const existingIndex = list.findIndex((item) => item.id === incoming.id);
  if (existingIndex === -1) {
    return sortChannels([...list, incoming]);
  }
  const next = list.map((item, idx) => (idx === existingIndex ? { ...item, ...incoming } : item));
  return sortChannels(next);
}

function readDeepLinkParams(): { openGroup: boolean; channelId: string | null } {
  try {
    if (typeof window === 'undefined') return { openGroup: false, channelId: null };
    const params = new URLSearchParams(window.location.search);
    const rawOpen = params.get('openGroup')?.trim().toLowerCase();
    const openGroup = rawOpen === '1' || rawOpen === 'true';
    const rawChannel = params.get('channelId')?.trim() || null;
    return { openGroup, channelId: rawChannel };
  } catch {
    return { openGroup: false, channelId: null };
  }
}

function consumeDeepLinkParams(): { openGroup: boolean; channelId: string | null } {
  const parsed = readDeepLinkParams();
  if (!parsed.openGroup && !parsed.channelId) return parsed;
  try {
    const url = new URL(window.location.href);
    if (parsed.openGroup) url.searchParams.delete('openGroup');
    if (parsed.channelId) url.searchParams.delete('channelId');
    const nextSearch = url.searchParams.toString();
    const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`;
    window.history.replaceState(window.history.state, '', nextUrl);
  } catch {
    // Ignore history restrictions in sandboxed environments.
  }
  return parsed;
}

function buildGroupWebSocketUrl(token: string | null): string | null {
  if (typeof window === 'undefined') return null;
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (IS_PLATFORM) return `${protocol}//${window.location.host}/ws/group`;
  if (!token) return null;
  if (isAuthTokenExpired(token)) {
    expireAuthSession();
    return null;
  }
  return `${protocol}//${window.location.host}/ws/group?token=${encodeURIComponent(token)}`;
}

function resolveMessageSortKey(msg: Pick<GroupMessage, 'msgUid' | 'sortKey' | 'createdAt'>): string {
  const explicit = msg.sortKey?.trim();
  if (explicit) return explicit;
  return buildLegacyMessageSortKey(msg.createdAt || new Date(0).toISOString(), msg.msgUid);
}

function compareMessagesDeterministically(a: GroupMessage, b: GroupMessage): number {
  const sortCmp = compareHlc(resolveMessageSortKey(a), resolveMessageSortKey(b));
  if (sortCmp !== 0) return sortCmp;
  return a.msgUid.localeCompare(b.msgUid);
}

function mergeMessagesOrdered(existing: GroupMessage[], incoming: GroupMessage[]): GroupMessage[] {
  const byUid = new Map<string, GroupMessage>();
  for (const item of existing) {
    const key = item.msgUid?.trim();
    if (key) byUid.set(key, item);
  }
  for (const item of incoming) {
    const key = item.msgUid?.trim();
    if (key) byUid.set(key, item);
  }
  return Array.from(byUid.values()).sort(compareMessagesDeterministically);
}

function hasMessageOverlap(existing: readonly GroupMessage[], incoming: readonly GroupMessage[]): boolean {
  if (existing.length === 0 || incoming.length === 0) return false;
  const existingUids = new Set<string>();
  for (const msg of existing) {
    const uid = msg.msgUid?.trim();
    if (uid) existingUids.add(uid);
  }
  for (const msg of incoming) {
    const uid = msg.msgUid?.trim();
    if (uid && existingUids.has(uid)) return true;
  }
  return false;
}

/**
 * Sums unread counts across ALL visible channels in v3 local-first mode:
 * - Includes paired offline channels (they remain visible and readable so users can open and markRead them).
 * - Excludes archived project channels, hidden channels, and DMs with archived agents.
 */
function computeVisibleTotalUnreadCount(params: {
  channels: readonly GroupChannelSummary[];
  hiddenMap: ReturnType<typeof useHiddenChannels>['hiddenMap'];
  agentAvatarIndex: AgentAvatarIndex;
}): number {
  const { channels, hiddenMap, agentAvatarIndex } = params;
  let sum = 0;
  for (const ch of channels) {
    const unread = Math.max(0, Number(ch.unreadCount ?? 0));
    if (unread === 0) continue;
    if (isArchivedProjectChannel(ch)) continue;
    if (isAgentToAgentDmChannel(ch)) continue;
    if (isChannelHidden(ch, hiddenMap)) continue;
    if (ch.id !== GROUP_MAIN_CHANNEL_ID) {
      if (!isProjectGroupChannel(ch)) {
        const hasArchivedPeer = ch.participants.some((participant) => {
          if (participant.kind === 'user') return false;
          const pMeta = participant as typeof participant & { agentId?: string | null };
          return isArchivedAgentTarget(
            {
              nodeId: participant.nodeId,
              agentId: pMeta.agentId,
              taskId: participant.taskId,
              sessionId: participant.sessionId,
              key: participant.key,
            },
            agentAvatarIndex,
          );
        });
        if (hasArchivedPeer) continue;
      }
    }
    sum += unread;
  }
  return sum;
}

function readInitialWindowFocus(): boolean {
  if (typeof document === 'undefined') return true;
  try {
    return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  } catch {
    return true;
  }
}

function computeBrowserVisibility(isWindowFocused: boolean): 'visible' | 'hidden' {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return 'hidden';
  }
  return isWindowFocused ? 'visible' : 'hidden';
}

/** Mounted by ProjectWorkspaceRoute to own multi-channel IM state, live members, Dockview tab bridge, /ws/group push, and Toasts. */
export function GroupChatProvider({ children }: { children: ReactNode }) {
  const { isLoading: isAuthLoading, token, user } = useAuth();
  const hasAuthenticatedUser = Boolean(user);
  const nodesContext = useNodes();
  const selfPeerId = nodesContext?.selfPeerId;
  const isNodesLoading = Boolean(nodesContext?.isLoading);
  const onlineNodeIds = useMemo(() => {
    const source = Array.isArray(nodesContext?.onlineNodes)
      ? nodesContext.onlineNodes
      : Array.isArray(nodesContext?.nodes)
        ? nodesContext.nodes.filter((node) => Boolean(node.isLocal || isLocalNode(node.id, selfPeerId) || node.status === 'online'))
        : [];
    return Array.from(new Set(source.map((node) => normalizePeerId(node.id, selfPeerId)))).sort();
  }, [nodesContext?.nodes, nodesContext?.onlineNodes, selfPeerId]);
  const onlineNodeKey = onlineNodeIds.join('|');
  const prevOnlineNodeKeyRef = useRef<string | null>(null);
  const didCheckInitialMissingRemoteRef = useRef(false);
  const [hasCompletedInitialMembersLoad, setHasCompletedInitialMembersLoad] = useState(false);
  const membersRef = useRef<GroupMemberRecord[]>([]);
  const memberNodesRef = useRef<GroupMemberNodeStatus[]>([]);

  const initialDeepLink = useMemo(() => readDeepLinkParams(), []);
  const initialPersistedChannelId = useMemo(
    () => (initialDeepLink.channelId ? null : readPersistedActiveChannelId()),
    [initialDeepLink.channelId],
  );
  const initialShouldOpen = initialDeepLink.openGroup || Boolean(initialDeepLink.channelId);
  const { hiddenMap } = useHiddenChannels();

  // Tracks whether the chat Dockview tab is currently open and visible.
  const [isOpen, setIsOpen] = useState<boolean>(initialShouldOpen);
  // Group and DM summaries ordered by recency. Pinning is a presentation preference.
  const [channels, setChannels] = useState<GroupChannelSummary[]>(() => [createDefaultGroupChannel()]);
  // Tracks whether the authoritative channel list has loaded so global unread badge filters offline/hidden channels accurately.
  const [hasLoadedChannels, setHasLoadedChannels] = useState<boolean>(false);
  // Authoritative local + remote agent avatar lookup fetched from `/api/agents?scope=all&includeArchived=true`.
  const [agentAvatarIndex, setAgentAvatarIndex] = useState<AgentAvatarIndex>(EMPTY_AGENT_AVATAR_INDEX);
  // Currently selected channel ID in the 3-column chat workspace (restored from localStorage on refresh unless overridden by deep link).
  const [activeChannelId, setActiveChannelId] = useState<string>(
    () => initialDeepLink.channelId || initialPersistedChannelId || GROUP_MAIN_CHANNEL_ID,
  );
  // Per-channel cached message timelines keyed by channelId.
  const [messagesByChannel, setMessagesByChannel] = useState<Record<string, GroupMessage[]>>({});
  // Per-channel pagination flag indicating whether older history exists.
  const [hasMoreByChannel, setHasMoreByChannel] = useState<Record<string, boolean>>({});
  // Indicates active-channel message history fetch is in flight.
  const [isLoading, setIsLoading] = useState<boolean>(false);
  // Indicates channel list fetch is in flight.
  const [isLoadingChannels, setIsLoadingChannels] = useState<boolean>(false);
  // Indicates live members query is in flight.
  const [isLoadingMembers, setIsLoadingMembers] = useState<boolean>(false);
  // Indicates an older-page pagination request is currently in flight.
  const [isLoadingOlder, setIsLoadingOlder] = useState<boolean>(false);
  // Per-channel in-flight / failed optimistic outgoing messages (isolated per channelId + clientMsgId).
  const [pendingOutgoingByChannel, setPendingOutgoingByChannel] = useState<
    Record<string, PendingOutgoingMessage[]>
  >({});
  const pendingOutgoingByChannelRef = useRef<Record<string, PendingOutgoingMessage[]>>({});
  const pendingOutgoingSeqRef = useRef(0);

  const updatePendingOutgoingByChannel = useCallback(
    (
      updater: (
        prev: Record<string, PendingOutgoingMessage[]>,
      ) => Record<string, PendingOutgoingMessage[]>,
    ) => {
      const next = updater(pendingOutgoingByChannelRef.current);
      pendingOutgoingByChannelRef.current = next;
      setPendingOutgoingByChannel(next);
    },
    [],
  );

  const removePendingOutgoingEntry = useCallback(
    (channelId: string, clientMsgId: string, options?: { revokeUrls?: boolean }) => {
      let removed: PendingOutgoingMessage | undefined;
      updatePendingOutgoingByChannel((prev) => {
        const list = prev[channelId];
        if (!list || list.length === 0) return prev;
        removed = list.find((item) => item.clientMsgId === clientMsgId);
        const filtered = list.filter((item) => item.clientMsgId !== clientMsgId);
        if (filtered.length === list.length) return prev;
        if (filtered.length === 0) {
          const rest = { ...prev };
          delete rest[channelId];
          return rest;
        }
        return { ...prev, [channelId]: filtered };
      });
      if (options?.revokeUrls && removed?.revokePreviewUrls) {
        removed.revokePreviewUrls();
      }
    },
    [updatePendingOutgoingByChannel],
  );
  // Surfaces transient network or load failures inside the chat panel.
  const [error, setError] = useState<string | null>(null);
  // Server-reported fallback total unread count used only before initial channels load completes.
  const [serverTotalUnreadCount, setServerTotalUnreadCount] = useState<number>(0);
  // Live state of the dedicated /ws/group realtime WebSocket connection.
  const [connectionStatus, setConnectionStatus] = useState<GroupSocketStatus>('connecting');
  // Active foreground Toast alerts emitted when the server targets the visible browser.
  const [notifications, setNotifications] = useState<GroupNotification[]>([]);
  const notificationsRef = useRef<GroupNotification[]>([]);
  // Real-time local + remote online/idle session members.
  const [members, setMembers] = useState<GroupMemberRecord[]>([]);
  // Live session busy set from SessionProtectionContext for 0ms busy overlay across chat surfaces.
  const busySessionIds = useBusySessionIdSetOptional();
  // Active workbench tasks with no started session yet.
  const [unassignedTasks, setUnassignedTasks] = useState<GroupUnassignedTaskRecord[]>([]);
  // Per-node reachability status returned by GET /api/group/members.
  const [memberNodes, setMemberNodes] = useState<GroupMemberNodeStatus[]>([]);
  // Increments on `sync_delta` containing `'blob'` so image cards auto-retry missing blobs.
  const [blobSyncVersion, setBlobSyncVersion] = useState<number>(0);
  // Gentle non-blocking composer notice (e.g. skipped offline mentions or OWNER_NODE_OFFLINE draft retention).
  const [sendNotice, setSendNotice] = useState<SendNoticeState | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const lastLocalChangeSeqRef = useRef<number | null>(null);
  const syncCatchupInFlightRef = useRef<boolean>(false);
  const pendingCatchupTargetSeqRef = useRef<number | null>(null);
  const clearDraftRef = useRef<((channelId: string, options?: { revokeObjectUrls?: boolean }) => void) | null>(null);
  const restoreDraftIfEmptyRef = useRef<((channelId: string, snapshot: ChannelComposerDraft) => boolean) | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsMessageMemberRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduledSyncRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSyncRefreshFlagsRef = useRef<{
    channels: boolean;
    members: boolean;
    avatars: boolean;
    forceAvatars: boolean;
  }>({ channels: false, members: false, avatars: false, forceAvatars: false });
  const lastMembersRefreshAtRef = useRef<number>(0);
  const prevBusyMembershipKeyRef = useRef<string | null>(null);
  const toastTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const messagesByChannelRef = useRef<Record<string, GroupMessage[]>>(messagesByChannel);
  const channelsRef = useRef<GroupChannelSummary[]>(channels);
  const activeChannelIdRef = useRef<string>(activeChannelId);
  const pendingRestoredChannelIdRef = useRef<string | null>(initialDeepLink.channelId ? null : activeChannelId);
  const hasMoreByChannelRef = useRef<Record<string, boolean>>(hasMoreByChannel);
  const messagesRequestSeqByChannelRef = useRef(new Map<string, number>());
  const loadingOlderChannelsRef = useRef(new Set<string>());
  const loadedChannelsRef = useRef<Set<string>>(new Set());
  const skipInitialOpenRefreshRef = useRef<boolean>(initialShouldOpen);
  const isOpenRef = useRef<boolean>(isOpen);
  const windowFocusedRef = useRef<boolean>(readInitialWindowFocus());
  const lastReportedVisibilityRef = useRef<'visible' | 'hidden' | null>(null);
  const unmountedRef = useRef(false);
  const openPanelHandlerRef = useRef<(() => void) | null>(null);
  const reconcileSelectionRef = useRef<(snapshot: GroupChannelSummary[]) => void>(() => {});
  const openGroupChatRef = useRef<(channelId?: string) => void>(() => {});
  const pendingAutoOpenRef = useRef<boolean>(initialShouldOpen);

  useEffect(() => {
    messagesByChannelRef.current = messagesByChannel;
  }, [messagesByChannel]);

  useEffect(() => {
    channelsRef.current = channels;
  }, [channels]);

  useEffect(() => {
    activeChannelIdRef.current = activeChannelId;
  }, [activeChannelId]);

  useEffect(() => {
    hasMoreByChannelRef.current = hasMoreByChannel;
  }, [hasMoreByChannel]);

  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);

  // Honor one-shot ?openGroup=1&channelId=... deep-links and strip query parameters immediately.
  useEffect(() => {
    const consumed = consumeDeepLinkParams();
    const targetChannelId = consumed.channelId || initialDeepLink.channelId;
    const shouldOpen = consumed.openGroup || initialDeepLink.openGroup || Boolean(targetChannelId);
    if (targetChannelId) {
      unhideChannel(targetChannelId);
      activeChannelIdRef.current = targetChannelId;
    }
    if (shouldOpen) {
      pendingAutoOpenRef.current = true;
      isOpenRef.current = true;
      if (openPanelHandlerRef.current) {
        pendingAutoOpenRef.current = false;
        openPanelHandlerRef.current();
      }
    }
  }, [initialDeepLink]);

  const dismissNotification = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    const prev = notificationsRef.current;
    const next = prev.filter((item) => item.id !== id);
    if (next.length !== prev.length) {
      notificationsRef.current = next;
      setNotifications(next);
    }
  }, []);

  const clearChannelNotifications = useCallback((channelId: string) => {
    const normalized = channelId.trim();
    if (!normalized) return;
    const prev = notificationsRef.current;
    const removedIds: string[] = [];
    const next: GroupNotification[] = [];
    for (const item of prev) {
      if (item.channelId === normalized) {
        removedIds.push(item.id);
      } else {
        next.push(item);
      }
    }
    if (removedIds.length === 0) return;
    for (const removedId of removedIds) {
      const timer = toastTimersRef.current.get(removedId);
      if (timer) {
        clearTimeout(timer);
        toastTimersRef.current.delete(removedId);
      }
    }
    notificationsRef.current = next;
    setNotifications(next);
  }, []);

  const scheduleNotificationDismiss = useCallback((id: string) => {
    const existingTimer = toastTimersRef.current.get(id);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(id);
      const prev = notificationsRef.current;
      const next = prev.filter((item) => item.id !== id);
      if (next.length !== prev.length) {
        notificationsRef.current = next;
        setNotifications(next);
      }
    }, TOAST_AUTO_DISMISS_MS);
    toastTimersRef.current.set(id, timer);
  }, []);

  const pauseNotificationTimer = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
  }, []);

  const resumeNotificationTimer = useCallback((id: string) => {
    if (!notificationsRef.current.some((item) => item.id === id)) return;
    scheduleNotificationDismiss(id);
  }, [scheduleNotificationDismiss]);

  const clearSendNotice = useCallback(() => {
    setSendNotice(null);
  }, []);

  const pushNotification = useCallback((notification: GroupNotification) => {
    const prev = notificationsRef.current;
    const removedIds: string[] = [];
    const merged: GroupNotification[] = [];
    for (const item of prev) {
      // Deduplicate & merge rapid consecutive notifications from the same channel into the latest one.
      if (
        item.id === notification.id
        || item.msgUid === notification.msgUid
        || item.channelId === notification.channelId
      ) {
        removedIds.push(item.id);
        continue;
      }
      merged.push(item);
    }
    const combined = [...merged, notification];
    let next = combined;
    if (combined.length > MAX_ACTIVE_TOASTS) {
      const evicted = combined.slice(0, combined.length - MAX_ACTIVE_TOASTS);
      for (const item of evicted) {
        removedIds.push(item.id);
      }
      next = combined.slice(-MAX_ACTIVE_TOASTS);
    }

    // Perform all timer cleanup strictly outside React state updaters, BEFORE registering the new timer.
    for (const oldId of removedIds) {
      const oldTimer = toastTimersRef.current.get(oldId);
      if (oldTimer) {
        clearTimeout(oldTimer);
        toastTimersRef.current.delete(oldId);
      }
    }

    notificationsRef.current = next;
    setNotifications(next);
    scheduleNotificationDismiss(notification.id);
  }, [scheduleNotificationDismiss]);

  const avatarRefreshSeqRef = useRef(0);
  const membersRefreshSeqRef = useRef(0);
  const lastAvatarAgentsRef = useRef<AgentAvatarSourceRecord[]>([]);

  const isNodeOfflineRef = useRef(nodesContext?.isNodeOffline);
  isNodeOfflineRef.current = nodesContext?.isNodeOffline;
  const applyAvatarAgentsSnapshot = useCallback(
    (rawAgents: readonly AgentAvatarSourceRecord[]) => {
      lastAvatarAgentsRef.current = [...rawAgents];
      setAgentAvatarIndex(
        buildAgentAvatarIndex(rawAgents, { resolveMega: true, selfPeerId }),
      );
      const seenNodes = new Set<string>();
      for (const item of rawAgents) {
        if (item.status === 'archived') continue;
        const normNode = normalizePeerId(item.nodeId, selfPeerId);
        if (seenNodes.has(normNode)) continue;
        seenNodes.add(normNode);
        if (isNodeOfflineRef.current?.(normNode)) continue;
        if (getNodeProviderProbes(normNode).length === 0) {
          void fetchAndCacheNodeProviderProbes(normNode, selfPeerId);
        }
      }
    },
    [selfPeerId],
  );

  useEffect(() => {
    const rebuildFromLast = () => {
      if (lastAvatarAgentsRef.current.length === 0) return;
      setAgentAvatarIndex(
        buildAgentAvatarIndex(lastAvatarAgentsRef.current, { resolveMega: true, selfPeerId }),
      );
    };
    const unsubProbes = subscribeProviderProbes(rebuildFromLast);
    const unsubVariants = subscribeMegaVariantMap(rebuildFromLast);
    const unsubShiny = subscribeShinyVariantMap(rebuildFromLast);
    return () => {
      unsubProbes();
      unsubVariants();
      unsubShiny();
    };
  }, [selfPeerId]);

  useEffect(() => {
    if (typeof subscribeAgentsSnapshot !== 'function') return undefined;
    return subscribeAgentsSnapshot((agents) => {
      if (Array.isArray(agents)) {
        avatarRefreshSeqRef.current += 1;
        applyAvatarAgentsSnapshot(agents as unknown as AgentAvatarSourceRecord[]);
      }
    });
  }, [applyAvatarAgentsSnapshot]);

  const refreshAgentAvatars = useCallback(async (options?: { force?: boolean }) => {
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
    if (!options?.force) {
      const freshSnapshot = typeof getFreshAgentsSnapshot === 'function' ? getFreshAgentsSnapshot() : null;
      if (freshSnapshot) {
        avatarRefreshSeqRef.current += 1;
        applyAvatarAgentsSnapshot(freshSnapshot as unknown as AgentAvatarSourceRecord[]);
        return;
      }
    }
    if (typeof api.agents?.list !== 'function') return;
    const seq = ++avatarRefreshSeqRef.current;
    try {
      const response = await api.agents.list({ scope: 'all', includeArchived: true });
      if (avatarRefreshSeqRef.current !== seq || unmountedRef.current) return;
      if (!response || !response.ok) return;
      const contentType = response.headers?.get?.('content-type') ?? '';
      if (contentType && !contentType.includes('json')) return;
      const data = await readApiJson<{ agents?: AgentAvatarSourceRecord[] }>(response);
      if (avatarRefreshSeqRef.current !== seq || unmountedRef.current) return;
      if (Array.isArray(data?.agents)) {
        applyAvatarAgentsSnapshot(data.agents);
      }
    } catch {
      // Non-fatal: keep last known avatar index when /api/agents is unavailable.
    }
  }, [applyAvatarAgentsSnapshot, hasAuthenticatedUser, isAuthLoading]);

  const refreshChannels = useCallback(async (options?: { silent?: boolean }) => {
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
    if (typeof api.groupChat.listChannels !== 'function') return;
    const silent = Boolean(options?.silent);
    if (!silent) {
      setIsLoadingChannels(true);
    }
    try {
      const response = await api.groupChat.listChannels();
      const data = await readApiJson<GroupChannelsPayload>(response);
      if (Array.isArray(data.channels)) {
        const sorted = sortChannels(data.channels);
        reconcileSelectionRef.current(sorted);
        setChannels((prev) => (areShallowJsonEqual(prev, sorted) ? prev : sorted));
        setHasLoadedChannels(true);
      }
      if (typeof data.totalUnreadCount === 'number') {
        setServerTotalUnreadCount(data.totalUnreadCount);
      }
    } catch {
      // Keep existing channel list on transient errors.
    } finally {
      if (!silent) {
        setIsLoadingChannels(false);
      }
    }
  }, [hasAuthenticatedUser, isAuthLoading]);

  const refreshMembers = useCallback(async (options?: { silent?: boolean }) => {
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
    if (typeof api.groupChat.listMembers !== 'function') return;
    const seq = ++membersRefreshSeqRef.current;
    const silent = Boolean(options?.silent);
    if (!silent) {
      setIsLoadingMembers(true);
    }
    try {
      const response = await api.groupChat.listMembers({ scope: 'all', includeDone: false });
      if (membersRefreshSeqRef.current !== seq || unmountedRef.current) return;
      const data = await readApiJson<GroupMembersPayload>(response);
      if (membersRefreshSeqRef.current !== seq || unmountedRef.current) return;
      const nextMembers = Array.isArray(data.members) ? data.members : [];
      const nextUnassigned = Array.isArray(data.unassignedTasks) ? data.unassignedTasks : [];
      const nextNodes = Array.isArray(data.nodes) ? data.nodes : [];
      lastMembersRefreshAtRef.current = Date.now();
      membersRef.current = nextMembers;
      memberNodesRef.current = nextNodes;
      setMembers((prev) => (areShallowJsonEqual(prev, nextMembers) ? prev : nextMembers));
      setUnassignedTasks((prev) => (areShallowJsonEqual(prev, nextUnassigned) ? prev : nextUnassigned));
      setMemberNodes((prev) => (areShallowJsonEqual(prev, nextNodes) ? prev : nextNodes));
    } catch {
      // Non-fatal: keep last known members list.
    } finally {
      if (membersRefreshSeqRef.current === seq) {
        setHasCompletedInitialMembersLoad(true);
        setIsLoadingMembers(false);
      }
    }
  }, [hasAuthenticatedUser, isAuthLoading]);

  const scheduleSilentSyncRefresh = useCallback(
    (flags: { channels?: boolean; members?: boolean; avatars?: boolean; forceAvatars?: boolean }) => {
      const pending = pendingSyncRefreshFlagsRef.current;
      if (flags.channels) pending.channels = true;
      if (flags.members) pending.members = true;
      if (flags.avatars) pending.avatars = true;
      if (flags.forceAvatars) {
        pending.avatars = true;
        pending.forceAvatars = true;
      }
      if (scheduledSyncRefreshTimerRef.current) {
        return;
      }
      scheduledSyncRefreshTimerRef.current = setTimeout(() => {
        scheduledSyncRefreshTimerRef.current = null;
        const next = { ...pendingSyncRefreshFlagsRef.current };
        pendingSyncRefreshFlagsRef.current = {
          channels: false,
          members: false,
          avatars: false,
          forceAvatars: false,
        };
        if (unmountedRef.current) return;
        if (next.channels) {
          void refreshChannels({ silent: true });
        }
        if (next.members) {
          void refreshMembers({ silent: true });
        }
        if (next.avatars) {
          void refreshAgentAvatars(next.forceAvatars ? { force: true } : undefined);
        }
      }, SYNC_DELTA_REFRESH_DEBOUNCE_MS);
    },
    [refreshAgentAvatars, refreshChannels, refreshMembers],
  );

  // Automatically converge channels, live members, and agent avatars when remote nodes come online/offline
  // or when initial member fetch raced ahead of remote node discovery.
  useEffect(() => {
    if (isNodesLoading) return;
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;

    const hasMissingOnlineRemote = () =>
      onlineNodeIds.some(
        (nodeId) =>
          !isLocalNode(nodeId, selfPeerId)
          && !membersRef.current.some((member) => normalizePeerId(member.nodeId, selfPeerId) === nodeId)
          && !memberNodesRef.current.some(
            (node) => normalizePeerId(node.nodeId, selfPeerId) === nodeId && node.reachable !== false,
          ),
      );

    if (prevOnlineNodeKeyRef.current === null) {
      prevOnlineNodeKeyRef.current = onlineNodeKey;
      if (hasCompletedInitialMembersLoad && !didCheckInitialMissingRemoteRef.current) {
        didCheckInitialMissingRemoteRef.current = true;
        if (hasMissingOnlineRemote()) {
          void refreshChannels({ silent: true });
          void refreshMembers({ silent: true });
          void refreshAgentAvatars({ force: true });
        }
      }
      return;
    }
    if (prevOnlineNodeKeyRef.current !== onlineNodeKey) {
      prevOnlineNodeKeyRef.current = onlineNodeKey;
      didCheckInitialMissingRemoteRef.current = true;
      void refreshChannels({ silent: true });
      void refreshMembers({ silent: true });
      void refreshAgentAvatars({ force: true });
      return;
    }
    if (hasCompletedInitialMembersLoad && !didCheckInitialMissingRemoteRef.current) {
      didCheckInitialMissingRemoteRef.current = true;
      if (hasMissingOnlineRemote()) {
        void refreshChannels({ silent: true });
        void refreshMembers({ silent: true });
        void refreshAgentAvatars({ force: true });
      }
    }
  }, [
    hasAuthenticatedUser,
    hasCompletedInitialMembersLoad,
    isAuthLoading,
    isNodesLoading,
    onlineNodeIds,
    onlineNodeKey,
    refreshAgentAvatars,
    refreshChannels,
    refreshMembers,
  ]);

  const refreshMessages = useCallback(
    async (targetChannelId?: string) => {
      if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
      const channelId = targetChannelId?.trim() || activeChannelIdRef.current;
      if (!channelId) return;
      const requestSeq = (messagesRequestSeqByChannelRef.current.get(channelId) ?? 0) + 1;
      messagesRequestSeqByChannelRef.current.set(channelId, requestSeq);
      if (activeChannelIdRef.current === channelId) {
        setIsLoading(true);
        setError(null);
      }
      try {
        const response = await api.groupChat.listMessages({ channelId, limit: PAGE_SIZE });
        const data = await readApiJson<GroupMessagesPayload>(response);
        if (unmountedRef.current || messagesRequestSeqByChannelRef.current.get(channelId) !== requestSeq) {
          return;
        }
        const resolvedChannelId = data.channelId?.trim() || channelId;
        loadedChannelsRef.current.add(resolvedChannelId);

        const existingMessages = messagesByChannelRef.current[resolvedChannelId] ?? EMPTY_MESSAGES;
        const incomingMessages = Array.isArray(data.messages) ? data.messages : [];
        let combinedNewWindow = mergeMessagesOrdered(EMPTY_MESSAGES, incomingMessages);
        let windowHasMore = Boolean(data.hasMoreBefore ?? data.hasMore);
        let mergedWithExisting = false;

        if (existingMessages.length === 0) {
          mergedWithExisting = false;
        } else if (!windowHasMore) {
          // Server confirmed `incomingMessages` is the entire channel history — replace cleanly without stale gaps.
          mergedWithExisting = false;
        } else if (hasMessageOverlap(existingMessages, combinedNewWindow)) {
          mergedWithExisting = true;
        } else if (combinedNewWindow.length > 0) {
          // Non-contiguous reconnect window detected (e.g., >20 messages arrived offline):
          // backfill backward via `beforeCursor` until overlapping existing cache, bounded to MAX_RECONNECT_GAP_PAGES.
          let cursorBefore = resolveMessageSortKey(combinedNewWindow[0]);
          for (let page = 0; page < MAX_RECONNECT_GAP_PAGES && windowHasMore && cursorBefore; page += 1) {
            const bridgeResp = await api.groupChat.listMessages({
              channelId: resolvedChannelId,
              beforeCursor: cursorBefore,
              limit: PAGE_SIZE,
            });
            const bridgeData = await readApiJson<GroupMessagesPayload>(bridgeResp);
            if (unmountedRef.current || messagesRequestSeqByChannelRef.current.get(channelId) !== requestSeq) {
              return;
            }
            const bridgeMsgs = Array.isArray(bridgeData.messages) ? bridgeData.messages : [];
            windowHasMore = Boolean(bridgeData.hasMoreBefore ?? bridgeData.hasMore);
            if (bridgeMsgs.length === 0) {
              break;
            }
            combinedNewWindow = mergeMessagesOrdered(combinedNewWindow, bridgeMsgs);
            if (hasMessageOverlap(existingMessages, bridgeMsgs)) {
              mergedWithExisting = true;
              break;
            }
            const nextCursor = combinedNewWindow[0] ? resolveMessageSortKey(combinedNewWindow[0]) : '';
            if (!nextCursor || nextCursor === cursorBefore) {
              break;
            }
            cursorBefore = nextCursor;
          }
        }

        const nextHasMore = mergedWithExisting
          ? (hasMoreByChannelRef.current[resolvedChannelId] ?? windowHasMore)
          : windowHasMore;
        const nextMessages = mergedWithExisting
          ? mergeMessagesOrdered(existingMessages, combinedNewWindow)
          : combinedNewWindow;

        setMessagesByChannel((prev) => {
          const merged = mergedWithExisting
            ? mergeMessagesOrdered(prev[resolvedChannelId] ?? EMPTY_MESSAGES, combinedNewWindow)
            : nextMessages;
          messagesByChannelRef.current = {
            ...messagesByChannelRef.current,
            [resolvedChannelId]: merged,
          };
          return {
            ...prev,
            [resolvedChannelId]: merged,
          };
        });
        const pendingForChannel = pendingOutgoingByChannelRef.current[resolvedChannelId];
        if (pendingForChannel && pendingForChannel.length > 0) {
          const deliveredUids = new Set(nextMessages.map((msg) => msg.msgUid));
          for (const pending of pendingForChannel) {
            if (deliveredUids.has(pending.clientMsgId)) {
              removePendingOutgoingEntry(resolvedChannelId, pending.clientMsgId, { revokeUrls: true });
            }
          }
        }
        hasMoreByChannelRef.current = {
          ...hasMoreByChannelRef.current,
          [resolvedChannelId]: nextHasMore,
        };
        setHasMoreByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: nextHasMore,
        }));
        const nextTotal = typeof data.totalUnreadCount === 'number'
          ? data.totalUnreadCount
          : Number(data.unreadCount ?? 0);
        setServerTotalUnreadCount(nextTotal);
        if (typeof data.unreadCount === 'number') {
          setChannels((prev) =>
            prev.map((ch) => (ch.id === resolvedChannelId ? { ...ch, unreadCount: data.unreadCount } : ch)),
          );
        }
      } catch (err) {
        if (!unmountedRef.current && activeChannelIdRef.current === channelId && messagesRequestSeqByChannelRef.current.get(channelId) === requestSeq) {
          setError(err instanceof Error ? err.message : '加载聊天消息失败');
        }
      } finally {
        if (!unmountedRef.current && messagesRequestSeqByChannelRef.current.get(channelId) === requestSeq) {
          setIsLoading(false);
        }
      }
    },
    [hasAuthenticatedUser, isAuthLoading, removePendingOutgoingEntry],
  );

  const trimOversizedChannelCache = useCallback((channelId: string) => {
    const cached = messagesByChannelRef.current[channelId];
    if (!cached || cached.length <= MAX_CACHED_MESSAGES_ON_SWITCH) return;
    // Invalidate any in-flight older-page request for this channel so it cannot re-bloat the trimmed cache.
    messagesRequestSeqByChannelRef.current.set(
      channelId,
      (messagesRequestSeqByChannelRef.current.get(channelId) ?? 0) + 1,
    );
    const trimmed = cached.slice(-PAGE_SIZE);
    messagesByChannelRef.current = {
      ...messagesByChannelRef.current,
      [channelId]: trimmed,
    };
    setMessagesByChannel((prev) => {
      const current = prev[channelId];
      if (!current || current.length <= MAX_CACHED_MESSAGES_ON_SWITCH) return prev;
      return {
        ...prev,
        [channelId]: current.slice(-PAGE_SIZE),
      };
    });
    hasMoreByChannelRef.current = {
      ...hasMoreByChannelRef.current,
      [channelId]: true,
    };
    setHasMoreByChannel((prev) => ({
      ...prev,
      [channelId]: true,
    }));
  }, []);

  const pendingVisibility = useRef(new Map<string, boolean>());
  const setChannelHidden = useCallback(
    async (channelId: string, hidden: boolean) => {
      const normalized = channelId.trim();
      if (!normalized) return;
      if (pendingVisibility.current.get(normalized) === hidden) return;
      const targetChannel = channelsRef.current.find((ch) => ch.id === normalized);
      if (hidden) {
        hideChannel(normalized, targetChannel?.lastMessageSortKey ?? null);
      } else {
        unhideChannel(normalized);
      }
      setChannels((prev) =>
        prev.map((ch) => (ch.id === normalized ? { ...ch, hidden } : ch)),
      );
      if (typeof api.groupChat.setChannelHidden === 'function') {
        pendingVisibility.current.set(normalized, hidden);
        try {
          const response = await api.groupChat.setChannelHidden(normalized, hidden);
          if (response?.ok) {
            const data = await readApiJson<{ channel?: GroupChannelSummary }>(response);
            // A newer message may already have made this channel visible again.
            if (data?.channel?.id === normalized && pendingVisibility.current.get(normalized) === hidden) {
              const confirmed = data.channel;
              setChannels((prev) => prev.map((ch) =>
                ch.id === normalized && ch.lastMessageSortKey === targetChannel?.lastMessageSortKey
                  ? { ...ch, hidden: confirmed.hidden ?? hidden } : ch));
            }
          }
        } catch {
          // Local hidden state stays applied; next sync will reconcile.
        } finally {
          if (pendingVisibility.current.get(normalized) === hidden) pendingVisibility.current.delete(normalized);
        }
      }
    },
    [],
  );

  const [historyBrowse, setHistoryBrowse] = useState<ChatHistoryBrowseState | null>(null);
  const historyBrowseRef = useRef<ChatHistoryBrowseState | null>(null);
  historyBrowseRef.current = historyBrowse;
  const historyBrowseSeqRef = useRef(0);

  const selectChannel = useCallback(
    (channelId: string, fromSnapshot = false) => {
      const prevChannelId = activeChannelIdRef.current;
      const normalized = channelId.trim();
      if (normalized && !fromSnapshot) {
        const target = channelsRef.current.find((ch) => ch.id === normalized);
        if (target?.hidden) {
          void setChannelHidden(normalized, false);
        } else {
          unhideChannel(normalized);
        }
      }
      if (prevChannelId && prevChannelId !== normalized) {
        trimOversizedChannelCache(prevChannelId);
        historyBrowseSeqRef.current += 1;
        setHistoryBrowse((prev) => (prev && prev.channelId !== normalized ? null : prev));
      }
      trimOversizedChannelCache(normalized);
      pendingRestoredChannelIdRef.current = null;
      activeChannelIdRef.current = normalized;
      setActiveChannelId(normalized);
      clearChannelNotifications(normalized);
      writePersistedActiveChannelId(normalized);
      setError(null);
      setSendNotice((prev) => (prev && prev.channelId !== normalized ? null : prev));
      if (normalized && !loadedChannelsRef.current.has(normalized)) {
        void refreshMessages(normalized);
      }
      if (!fromSnapshot && normalized.startsWith('project:')) {
        void refreshChannels();
      }
    },
    [clearChannelNotifications, refreshChannels, refreshMessages, setChannelHidden, trimOversizedChannelCache],
  );

  // Reconcile only when a snapshot arrives. Automatically selecting a project
  // must not fetch the same list again or unhide a row from the previous list.
  useEffect(() => {
    reconcileSelectionRef.current = (snapshot) => {
      const activeId = activeChannelIdRef.current;
      const pending = pendingRestoredChannelIdRef.current;
      pendingRestoredChannelIdRef.current = null;
      if (!activeId) return;
      const current = snapshot.find((ch) => ch.id === activeId);
      if (current ? !isChannelHidden(current, hiddenMap) : pending !== activeId) return;
      const next = snapshot.find((ch) => !isChannelHidden(ch, hiddenMap)
        && !isArchivedProjectChannel(ch) && !isAgentToAgentDmChannel(ch));
      selectChannel(next?.id ?? '', true);
    };
  }, [hiddenMap, selectChannel]);

  const registerOpenGroupChatPanel = useCallback((handler: () => void) => {
    openPanelHandlerRef.current = handler;
    if (pendingAutoOpenRef.current) {
      pendingAutoOpenRef.current = false;
      handler();
    }
    return () => {
      if (openPanelHandlerRef.current === handler) {
        openPanelHandlerRef.current = null;
      }
    };
  }, []);

  const setPanelActive = useCallback((active: boolean) => {
    isOpenRef.current = active;
    setIsOpen(active);
    if (active) {
      clearChannelNotifications(activeChannelIdRef.current);
    }
  }, [clearChannelNotifications]);

  const openGroupChat = useCallback(
    (channelId?: string) => {
      if (channelId !== undefined) {
        selectChannel(channelId);
      } else {
        clearChannelNotifications(activeChannelIdRef.current);
      }
      isOpenRef.current = true;
      if (openPanelHandlerRef.current) {
        pendingAutoOpenRef.current = false;
        openPanelHandlerRef.current();
        setIsOpen(true);
        return;
      }
      pendingAutoOpenRef.current = true;
      setIsOpen(true);
    },
    [clearChannelNotifications, selectChannel],
  );

  useEffect(() => {
    openGroupChatRef.current = openGroupChat;
  }, [openGroupChat]);

  const startDmChannel = useCallback(
    async (target: StartDmTarget): Promise<GroupChannelSummary | null> => {
      if (typeof api.groupChat.ensureDmChannel !== 'function') return null;
      setError(null);
      try {
        const response = await api.groupChat.ensureDmChannel(target);
        const data = await readApiJson<GroupCreateDmPayload>(response);
        if (!data.channel) return null;
        unhideChannel(data.channel.id);
        setChannels((prev) => upsertChannel(prev, data.channel));
        openGroupChat(data.channel.id);
        return data.channel;
      } catch (err) {
        setError(err instanceof Error ? err.message : '创建单聊失败');
        return null;
      }
    },
    [openGroupChat],
  );

  const loadOlderMessages = useCallback(
    async (targetChannelId?: string) => {
      const channelId = targetChannelId?.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
      if (loadingOlderChannelsRef.current.has(channelId) || !(hasMoreByChannelRef.current[channelId] ?? false)) {
        return;
      }
      const list = messagesByChannelRef.current[channelId] ?? EMPTY_MESSAGES;
      const oldest = list[0];
      if (!oldest) return;
      const requestSeq = messagesRequestSeqByChannelRef.current.get(channelId) ?? 0;
      loadingOlderChannelsRef.current.add(channelId);
      setIsLoadingOlder(true);
      if (activeChannelIdRef.current === channelId) {
        setError(null);
      }
      try {
        const response = await api.groupChat.listMessages({
          channelId,
          beforeCursor: resolveMessageSortKey(oldest),
          limit: PAGE_SIZE,
        });
        const data = await readApiJson<GroupMessagesPayload>(response);
        if (unmountedRef.current || (messagesRequestSeqByChannelRef.current.get(channelId) ?? 0) !== requestSeq) {
          return;
        }
        const resolvedChannelId = data.channelId?.trim() || channelId;
        const nextHasMore = Boolean(data.hasMoreBefore ?? data.hasMore);
        setMessagesByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: mergeMessagesOrdered(prev[resolvedChannelId] ?? EMPTY_MESSAGES, data.messages),
        }));
        hasMoreByChannelRef.current = {
          ...hasMoreByChannelRef.current,
          [resolvedChannelId]: nextHasMore,
        };
        setHasMoreByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: nextHasMore,
        }));
      } catch (err) {
        if (!unmountedRef.current && activeChannelIdRef.current === channelId) {
          setError(err instanceof Error ? err.message : '加载历史消息失败');
        }
      } finally {
        loadingOlderChannelsRef.current.delete(channelId);
        if (!unmountedRef.current) {
          setIsLoadingOlder(loadingOlderChannelsRef.current.size > 0);
        }
      }
    },
    [],
  );

  const executePendingSend = useCallback(
    async (
      entry: PendingOutgoingMessage,
      offlineDraftFallback?: ChannelComposerDraft | null,
    ): Promise<GroupMessage | null> => {
      const channelId = entry.channelId;
      updatePendingOutgoingByChannel((prev) => {
        const list = prev[channelId] ?? [];
        const exists = list.some((item) => item.clientMsgId === entry.clientMsgId);
        const nextEntry: PendingOutgoingMessage = {
          ...entry,
          status: 'sending',
          errorMessage: null,
        };
        return {
          ...prev,
          [channelId]: exists
            ? list.map((item) => (item.clientMsgId === entry.clientMsgId ? nextEntry : item))
            : [...list, nextEntry],
        };
      });

      try {
        const response = await api.groupChat.sendMessage({
          channelId,
          content: entry.content,
          senderType: 'user',
          mentions: entry.mentions,
          msgUid: entry.clientMsgId,
          clientMsgId: entry.clientMsgId,
          ...(entry.artifacts.length > 0 ? { artifacts: entry.artifacts } : {}),
        } as Parameters<typeof api.groupChat.sendMessage>[0]);
        if (!response.ok) {
          let errorPayload: unknown = null;
          try {
            errorPayload = await response.json();
          } catch {
            errorPayload = null;
          }
          const rawCode =
            errorPayload && typeof errorPayload === 'object'
              ? ((errorPayload as { error?: { code?: unknown }; code?: unknown }).error?.code
                ?? (errorPayload as { code?: unknown }).code)
              : null;
          if (rawCode === OWNER_NODE_OFFLINE_CODE || response.status === 403) {
            const friendlyMsg =
              readApiErrorMessage(errorPayload) || '所属节点当前离线，仅支持查看历史记录，草稿已为你保留';
            setSendNotice({
              channelId,
              kind: 'warning',
              message: friendlyMsg,
            });
            if (rawCode === OWNER_NODE_OFFLINE_CODE) {
              setChannels((prev) =>
                prev.map((ch) => (ch.id === channelId ? { ...ch, ownerOffline: true } : ch)),
              );
            }
            const restoredToComposer = offlineDraftFallback
              ? Boolean(restoreDraftIfEmptyRef.current?.(channelId, offlineDraftFallback))
              : false;
            if (restoredToComposer) {
              removePendingOutgoingEntry(channelId, entry.clientMsgId, { revokeUrls: false });
            } else {
              // Composer already holds an independent new draft (or retry had no fallback):
              // keep the rejected message recoverable as a failed bubble without clobbering the new draft.
              updatePendingOutgoingByChannel((prev) => {
                const list = prev[channelId];
                if (!list || list.length === 0) return prev;
                return {
                  ...prev,
                  [channelId]: list.map((item) =>
                    item.clientMsgId === entry.clientMsgId
                      ? { ...item, status: 'failed', errorMessage: friendlyMsg }
                      : item,
                  ),
                };
              });
            }
            return null;
          }
          throw new Error(readApiErrorMessage(errorPayload) || `请求失败 (${response.status})`);
        }
        const data = await readApiJson<GroupPostMessagePayload>(response);
        const resolvedChannelId = data.channelId?.trim() || data.message.channelId?.trim() || channelId;
        removePendingOutgoingEntry(channelId, entry.clientMsgId, { revokeUrls: true });
        loadedChannelsRef.current.add(resolvedChannelId);
        setMessagesByChannel((prev) => {
          const merged = mergeMessagesOrdered(prev[resolvedChannelId] ?? EMPTY_MESSAGES, [data.message]);
          messagesByChannelRef.current = {
            ...messagesByChannelRef.current,
            [resolvedChannelId]: merged,
          };
          return {
            ...prev,
            [resolvedChannelId]: merged,
          };
        });
        if (data.channel) {
          setChannels((prev) => upsertChannel(prev, data.channel!));
        }
        if (Array.isArray(data.skippedOfflineMentions) && data.skippedOfflineMentions.length > 0) {
          const targetChannel = data.channel ?? channelsRef.current.find((ch) => ch.id === resolvedChannelId);
          const skippedLabels = data.skippedOfflineMentions.map((rawId) => {
            const badge = resolveStructuredMentionBadge(rawId, {
              members: membersRef.current,
              participants: targetChannel?.participants,
              nodes: memberNodesRef.current,
            });
            return badge?.displayName ? `@${badge.displayName}` : rawId;
          });
          setSendNotice({
            channelId: resolvedChannelId,
            kind: 'info',
            message: `消息已发送，以下离线成员未唤醒：${skippedLabels.join('、')}`,
          });
        } else {
          setSendNotice((prev) => (prev?.channelId === resolvedChannelId ? null : prev));
        }
        const nextTotal = typeof data.totalUnreadCount === 'number'
          ? data.totalUnreadCount
          : Number(data.unreadCount ?? 0);
        setServerTotalUnreadCount(nextTotal);
        return data.message;
      } catch (err) {
        // If WS / sync already delivered this exact idempotent msgUid before the HTTP error settled,
        // clear the pending bubble instead of resurrecting a phantom failed duplicate.
        const alreadyDelivered = (messagesByChannelRef.current[channelId] ?? []).some(
          (item) => item.msgUid === entry.clientMsgId,
        );
        if (alreadyDelivered) {
          removePendingOutgoingEntry(channelId, entry.clientMsgId, { revokeUrls: true });
          return null;
        }
        const message = err instanceof Error ? err.message : '发送消息失败';
        updatePendingOutgoingByChannel((prev) => {
          const list = prev[channelId];
          if (!list || list.length === 0) return prev;
          return {
            ...prev,
            [channelId]: list.map((item) =>
              item.clientMsgId === entry.clientMsgId
                ? { ...item, status: 'failed', errorMessage: message }
                : item,
            ),
          };
        });
        return null;
      }
    },
    [removePendingOutgoingEntry, updatePendingOutgoingByChannel],
  );

  const sendMessage = useCallback(
    async (
      content: string,
      mentions?: string[],
      targetChannelId?: string,
      artifacts?: string[],
      options?: SendMessageOptions,
    ): Promise<GroupMessage | null> => {
      const trimmed = content.trim();
      const validArtifacts = Array.isArray(artifacts)
        ? artifacts.map((item) => item.trim()).filter(Boolean)
        : [];
      const finalContent = trimmed || (validArtifacts.length > 0 ? '[图片]' : '');
      if (!finalContent) return null;
      const channelId = targetChannelId?.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
      pendingOutgoingSeqRef.current += 1;
      const generatedClientMsgId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `pending-${Date.now()}-${pendingOutgoingSeqRef.current}-${Math.random().toString(36).slice(2, 10)}`;
      const clientMsgId = options?.clientMsgId?.trim() || generatedClientMsgId;
      const entry: PendingOutgoingMessage = {
        clientMsgId,
        channelId,
        content: finalContent,
        mentions: Array.isArray(mentions) ? [...mentions] : [],
        artifacts: validArtifacts,
        status: 'sending',
        errorMessage: null,
        createdAt: new Date().toISOString(),
        revokePreviewUrls: options?.revokePreviewUrls,
      };
      return executePendingSend(entry, options?.offlineDraftFallback ?? null);
    },
    [executePendingSend],
  );

  const retryPendingMessage = useCallback(
    async (channelId: string, clientMsgId: string): Promise<GroupMessage | null> => {
      const normalizedChannel = channelId.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
      const existing = (pendingOutgoingByChannelRef.current[normalizedChannel] ?? []).find(
        (item) => item.clientMsgId === clientMsgId,
      );
      if (!existing || existing.status === 'sending') return null;
      return executePendingSend(existing);
    },
    [executePendingSend],
  );

  const dismissPendingMessage = useCallback(
    (channelId: string, clientMsgId: string) => {
      const normalizedChannel = channelId.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
      removePendingOutgoingEntry(normalizedChannel, clientMsgId, { revokeUrls: true });
    },
    [removePendingOutgoingEntry],
  );

  useEffect(
    () => () => {
      for (const list of Object.values(pendingOutgoingByChannelRef.current)) {
        for (const item of list) {
          item.revokePreviewUrls?.();
        }
      }
    },
    [],
  );

  const applyDeletedMessageLocally = useCallback(
    (payload: {
      msgUid: string;
      channelId?: string;
      deletedAt?: string;
      channel?: GroupChannelSummary;
      channelUnreadCount?: number;
      totalUnreadCount?: number;
    }) => {
      const cleanUid = payload.msgUid.trim();
      if (!cleanUid) return;
      let resolvedChannelId = payload.channelId?.trim() || '';
      if (!resolvedChannelId) {
        for (const [chId, list] of Object.entries(messagesByChannelRef.current)) {
          if (list.some((msg) => msg.msgUid === cleanUid)) {
            resolvedChannelId = chId;
            break;
          }
        }
      }
      if (!resolvedChannelId && historyBrowseRef.current?.messages.some((msg) => msg.msgUid === cleanUid)) {
        resolvedChannelId = historyBrowseRef.current.channelId;
      }

      let remainingInTargetChannel: GroupMessage[] | null = null;
      setMessagesByChannel((prev) => {
        let changed = false;
        const next: Record<string, GroupMessage[]> = {};
        for (const [chId, list] of Object.entries(prev)) {
          if (resolvedChannelId && chId !== resolvedChannelId) {
            next[chId] = list;
            continue;
          }
          const filtered = list.filter((msg) => msg.msgUid !== cleanUid);
          if (filtered.length !== list.length) {
            changed = true;
            if (!resolvedChannelId) {
              resolvedChannelId = chId;
            }
            if (chId === resolvedChannelId) {
              remainingInTargetChannel = filtered;
            }
          }
          next[chId] = filtered;
        }
        if (!changed) return prev;
        messagesByChannelRef.current = next;
        return next;
      });

      setHistoryBrowse((prev) => {
        if (!prev) return prev;
        if (resolvedChannelId && prev.channelId !== resolvedChannelId) return prev;
        const filtered = prev.messages.filter((msg) => msg.msgUid !== cleanUid);
        if (filtered.length === prev.messages.length) return prev;
        const nextState = filtered.length === 0 ? null : { ...prev, messages: filtered };
        historyBrowseRef.current = nextState;
        return nextState;
      });

      if (payload.channel) {
        const updatedChannel: GroupChannelSummary = {
          ...payload.channel,
          ...(typeof payload.channelUnreadCount === 'number'
            ? { unreadCount: payload.channelUnreadCount }
            : {}),
        };
        setChannels((prev) => upsertChannel(prev, updatedChannel));
      } else if (resolvedChannelId && remainingInTargetChannel !== null) {
        const remainingList: GroupMessage[] = remainingInTargetChannel;
        const latestRemaining = remainingList[remainingList.length - 1] ?? null;
        setChannels((prev) =>
          sortChannels(
            prev.map((ch) =>
              ch.id === resolvedChannelId
                ? {
                    ...ch,
                    lastMessageSortKey: latestRemaining ? resolveMessageSortKey(latestRemaining) : null,
                    lastMessageAt: latestRemaining ? latestRemaining.createdAt : null,
                    lastSenderName: latestRemaining ? latestRemaining.senderName : null,
                    lastMessagePreview: latestRemaining
                      ? (latestRemaining.conclusion || latestRemaining.content).slice(0, 120)
                      : null,
                    ...(typeof payload.channelUnreadCount === 'number'
                      ? { unreadCount: payload.channelUnreadCount }
                      : {}),
                  }
                : ch,
            ),
          ),
        );
      }

      if (typeof payload.totalUnreadCount === 'number') {
        setServerTotalUnreadCount(payload.totalUnreadCount);
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent<DeleteGroupMessageEventDetail>(FRIDAY_GROUP_MESSAGE_DELETED_EVENT, {
            detail: {
              msgUid: cleanUid,
              channelId: resolvedChannelId || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID,
              ...(payload.deletedAt ? { deletedAt: payload.deletedAt } : {}),
            },
          }),
        );
      }
    },
    [],
  );

  const deleteMessage = useCallback(
    async (msgUid: string, targetChannelId?: string): Promise<DeleteGroupMessageResult> => {
      const cleanUid = msgUid.trim();
      const fallbackChannelId = targetChannelId?.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
      if (!cleanUid) {
        return {
          ok: false,
          msgUid: '',
          channelId: fallbackChannelId,
          error: '消息 ID 无效',
        };
      }
      if (typeof api.groupChat.deleteMessage !== 'function') {
        return {
          ok: false,
          msgUid: cleanUid,
          channelId: fallbackChannelId,
          error: '当前版本不支持删除消息',
        };
      }
      setError(null);
      try {
        const response = await api.groupChat.deleteMessage(cleanUid);
        if (!response.ok) {
          const payload = await response.json().catch(() => null);
          const errorMessage = readApiErrorMessage(payload) || '删除消息失败';
          setError(errorMessage);
          return {
            ok: false,
            msgUid: cleanUid,
            channelId: fallbackChannelId,
            error: errorMessage,
          };
        }
        const data = await readApiJson<{
          ok?: boolean;
          msgUid?: string;
          channelId?: string;
          deletedAt?: string;
          channel?: GroupChannelSummary;
          channelUnreadCount?: number;
          totalUnreadCount?: number;
        }>(response);
        const resolvedChannelId = data?.channelId?.trim() || fallbackChannelId;
        applyDeletedMessageLocally({
          msgUid: data?.msgUid?.trim() || cleanUid,
          channelId: resolvedChannelId,
          deletedAt: data?.deletedAt,
          channel: data?.channel,
          channelUnreadCount: data?.channelUnreadCount,
          totalUnreadCount: data?.totalUnreadCount,
        });
        return {
          ok: true,
          msgUid: data?.msgUid?.trim() || cleanUid,
          channelId: resolvedChannelId,
          ...(data?.deletedAt ? { deletedAt: data.deletedAt } : {}),
        };
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : '删除消息失败';
        setError(errorMessage);
        return {
          ok: false,
          msgUid: cleanUid,
          channelId: fallbackChannelId,
          error: errorMessage,
        };
      }
    },
    [applyDeletedMessageLocally],
  );

  const markRead = useCallback(async (lastReadSortKey?: string, targetChannelId?: string) => {
    const channelId = targetChannelId?.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
    const channelSummary = channelsRef.current.find((ch) => ch.id === channelId);
    // Boss oversight of agent-to-agent DMs is strictly read-only and must never dirty agent cursors.
    if (
      (channelSummary && isAgentToAgentDmChannel(channelSummary))
      || (!channelSummary && isAgentToAgentDmChannel({ id: channelId, kind: 'dm', participants: [] }))
    ) {
      return;
    }
    const channelMessages = messagesByChannelRef.current[channelId] ?? EMPTY_MESSAGES;
    const latestMsg = channelMessages[channelMessages.length - 1];
    const resolvedSortKey =
      lastReadSortKey?.trim()
      || (latestMsg ? resolveMessageSortKey(latestMsg) : null)
      || channelSummary?.lastMessageSortKey?.trim()
      || undefined;
    try {
      const response = await api.groupChat.markRead({
        channelId,
        ...(resolvedSortKey ? { lastReadSortKey: resolvedSortKey } : {}),
      });
      const data = await readApiJson<GroupMarkReadPayload>(response);
      const resolvedChannelId = data.channelId?.trim() || channelId;
      const nextChannelUnread = Number(data.channelUnreadCount ?? data.unreadCount ?? 0);
      setChannels((prev) =>
        prev.map((ch) => (ch.id === resolvedChannelId ? { ...ch, unreadCount: nextChannelUnread } : ch)),
      );
      const nextTotal = typeof data.totalUnreadCount === 'number'
        ? data.totalUnreadCount
        : nextChannelUnread;
      setServerTotalUnreadCount(nextTotal);
    } catch {
      // Non-fatal: unread count will resync on next fetch or WS frame.
    }
  }, []);

  const resumeAutoWakeup = useCallback(
    async (targetChannelId: string): Promise<GroupChannelSummary | null> => {
      const normalized = targetChannelId.trim();
      if (!normalized || typeof api.groupChat.resumeAutoWakeup !== 'function') return null;
      setError(null);
      try {
        const response = await api.groupChat.resumeAutoWakeup(normalized);
        if (!response.ok) {
          const payload = await response.json().catch(() => null);
          const message = readApiErrorMessage(payload) || '恢复自动唤醒失败';
          setError(message);
          throw new Error(message);
        }
        const data = await readApiJson<{ channel?: GroupChannelSummary }>(response);
        if (data?.channel) {
          setChannels((prev) => upsertChannel(prev, data.channel!));
          return data.channel;
        }
        setChannels((prev) =>
          prev.map((ch) =>
            ch.id === normalized
              ? { ...ch, autoWakePausedAt: null, autoWakePauseReason: null }
              : ch,
          ),
        );
        return channelsRef.current.find((ch) => ch.id === normalized) ?? null;
      } catch (err) {
        const message = err instanceof Error ? err.message : '恢复自动唤醒失败';
        setError(message);
        throw err;
      }
    },
    [],
  );

  const reportVisibility = useCallback((socket: WebSocket | null, force = false) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const visibility = computeBrowserVisibility(windowFocusedRef.current);
    if (!force && lastReportedVisibilityRef.current === visibility) return;
    try {
      socket.send(
        JSON.stringify({
          type: 'visibility',
          state: visibility,
          visibility,
        }),
      );
      lastReportedVisibilityRef.current = visibility;
    } catch {
      // Ignore closed socket races.
    }
  }, []);

  // Initial bootstrap: load channels, active channel messages, and live members.
  useEffect(() => {
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
    let cancelled = false;

    const initialChannelId = activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
    void api.groupChat
      .listMessages({ channelId: initialChannelId, limit: PAGE_SIZE })
      .then((response) => readApiJson<GroupMessagesPayload>(response))
      .then((data) => {
        if (cancelled) return;
        const resolvedChannelId = data.channelId?.trim() || initialChannelId;
        const initialHasMore = Boolean(data.hasMoreBefore ?? data.hasMore);
        loadedChannelsRef.current.add(resolvedChannelId);
        setMessagesByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: mergeMessagesOrdered(prev[resolvedChannelId] ?? EMPTY_MESSAGES, data.messages),
        }));
        hasMoreByChannelRef.current = {
          ...hasMoreByChannelRef.current,
          [resolvedChannelId]: initialHasMore,
        };
        setHasMoreByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: initialHasMore,
        }));
        const nextTotal = typeof data.totalUnreadCount === 'number'
          ? data.totalUnreadCount
          : Number(data.unreadCount ?? 0);
        setServerTotalUnreadCount(nextTotal);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '加载聊天消息失败');
      });

    void refreshChannels();
    void refreshMembers();
    void refreshAgentAvatars();

    return () => {
      cancelled = true;
    };
  }, [hasAuthenticatedUser, isAuthLoading, refreshAgentAvatars, refreshChannels, refreshMembers]);

  // Refresh live members & channels whenever the chat tab becomes visible, plus 4s visible silent fallback poll.
  useEffect(() => {
    if (!isOpen) {
      skipInitialOpenRefreshRef.current = false;
      return undefined;
    }
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return undefined;
    if (skipInitialOpenRefreshRef.current) {
      // Initial ?openGroup=1 / ?channelId= boot already triggered the bootstrap fetches above.
      skipInitialOpenRefreshRef.current = false;
    } else {
      void refreshChannels({ silent: true });
      void refreshMembers({ silent: true });
      void refreshAgentAvatars();
    }

    const intervalId = setInterval(() => {
      if (
        document.visibilityState === 'visible'
        && Date.now() - lastMembersRefreshAtRef.current >= MIN_MEMBER_POLL_COOLDOWN_MS
      ) {
        void refreshMembers({ silent: true });
      }
    }, OPEN_CHAT_MEMBER_POLL_INTERVAL_MS);

    return () => {
      clearInterval(intervalId);
    };
  }, [hasAuthenticatedUser, isAuthLoading, isOpen, refreshAgentAvatars, refreshChannels, refreshMembers]);

  // Refresh channels, members & authoritative agent avatars when team/project membership or avatars mutate locally.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return undefined;
    const handleMembershipChanged = () => {
      scheduleSilentSyncRefresh({ channels: true, members: true, avatars: true });
    };
    const handleNodeUnpaired = (event: Event) => {
      const detail = (event as CustomEvent<{ peerId?: string; nodeId?: string }>).detail;
      const removedPeerId = detail?.peerId?.trim() || detail?.nodeId?.trim();
      if (removedPeerId) {
        const removedIds = new Set<string>();
        for (const ch of channelsRef.current) {
          if (
            ch.id !== GROUP_MAIN_CHANNEL_ID
            && normalizePeerId(resolveChannelOwnerNodeId(ch), selfPeerId) === removedPeerId
          ) {
            removedIds.add(ch.id);
          }
        }
        const currentActiveId = activeChannelIdRef.current;
        if (currentActiveId && currentActiveId !== GROUP_MAIN_CHANNEL_ID && !removedIds.has(currentActiveId)) {
          const parsedDm = parseCanonicalDmChannelId(currentActiveId);
          if (parsedDm) {
            for (const key of parsedDm) {
              const agentKey = parseCanonicalAgentKey(key);
              if (agentKey?.peerId && normalizePeerId(agentKey.peerId, selfPeerId) === removedPeerId) {
                removedIds.add(currentActiveId);
                break;
              }
            }
          }
        }

        setChannels((prev) =>
          prev.filter(
            (ch) =>
              ch.id === GROUP_MAIN_CHANNEL_ID
              || (!removedIds.has(ch.id) && normalizePeerId(resolveChannelOwnerNodeId(ch), selfPeerId) !== removedPeerId),
          ),
        );
        setMembers((prev) =>
          prev.filter((member) => normalizePeerId(member.nodeId, selfPeerId) !== removedPeerId),
        );

        if (removedIds.size > 0) {
          setMessagesByChannel((prev) => {
            let changed = false;
            const next: Record<string, GroupMessage[]> = {};
            for (const [id, list] of Object.entries(prev)) {
              if (removedIds.has(id)) {
                changed = true;
              } else {
                next[id] = list;
              }
            }
            if (changed) {
              messagesByChannelRef.current = next;
              return next;
            }
            return prev;
          });
          setHasMoreByChannel((prev) => {
            let changed = false;
            const next: Record<string, boolean> = {};
            for (const [id, flag] of Object.entries(prev)) {
              if (removedIds.has(id)) {
                changed = true;
              } else {
                next[id] = flag;
              }
            }
            if (changed) {
              hasMoreByChannelRef.current = next;
              return next;
            }
            return prev;
          });
          for (const removedId of removedIds) {
            loadedChannelsRef.current.delete(removedId);
            messagesRequestSeqByChannelRef.current.delete(removedId);
            loadingOlderChannelsRef.current.delete(removedId);
            clearDraftRef.current?.(removedId, { revokeObjectUrls: true });
          }
          if (removedIds.has(activeChannelIdRef.current)) {
            const next = channelsRef.current.find((ch) => !removedIds.has(ch.id) && !ch.hidden
              && !isArchivedProjectChannel(ch) && !isAgentToAgentDmChannel(ch));
            selectChannel(next?.id ?? '');
          }
        }
      }
      void refreshAgentAvatars({ force: true });
      void refreshChannels({ silent: true });
      void refreshMembers({ silent: true });
    };
    window.addEventListener('friday:agents-changed', handleMembershipChanged);
    window.addEventListener('friday:agents-updated', handleMembershipChanged);
    window.addEventListener('workbench:agents-changed', handleMembershipChanged);
    window.addEventListener('friday:project-members-changed', handleMembershipChanged);
    window.addEventListener(FRIDAY_NODE_UNPAIRED_EVENT, handleNodeUnpaired);
    return () => {
      window.removeEventListener('friday:agents-changed', handleMembershipChanged);
      window.removeEventListener('friday:agents-updated', handleMembershipChanged);
      window.removeEventListener('workbench:agents-changed', handleMembershipChanged);
      window.removeEventListener('friday:project-members-changed', handleMembershipChanged);
      window.removeEventListener(FRIDAY_NODE_UNPAIRED_EVENT, handleNodeUnpaired);
    };
  }, [hasAuthenticatedUser, isAuthLoading, refreshAgentAvatars, refreshChannels, refreshMembers, scheduleSilentSyncRefresh, selectChannel, selfPeerId]);

  // Debounced member refresh when busySessionIds changes (e.g. a session finishes running -> returns to idle).
  const busyMembershipKey = useMemo(
    () => [...busySessionIds].sort().join('\u0000'),
    [busySessionIds],
  );
  useEffect(() => {
    if (prevBusyMembershipKeyRef.current === null) {
      prevBusyMembershipKeyRef.current = busyMembershipKey;
      return undefined;
    }
    if (prevBusyMembershipKeyRef.current === busyMembershipKey) {
      return undefined;
    }
    prevBusyMembershipKeyRef.current = busyMembershipKey;
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return undefined;

    const timer = setTimeout(() => {
      if (!unmountedRef.current) {
        void refreshMembers({ silent: true });
      }
    }, BUSY_CHANGE_MEMBER_REFRESH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [busyMembershipKey, hasAuthenticatedUser, isAuthLoading, refreshMembers]);

  // Applies synced domains to local GroupChat state and dispatches `FRIDAY_SYNC_DELTA_EVENT` for cross-module convergence.
  const applySyncedDomains = useCallback(
    (
      localChangeSeq: number,
      domains: readonly SyncDomain[],
      changedChannels: readonly string[],
      resetRequired = false,
    ) => {
      if (typeof window !== 'undefined') {
        const detail: SyncDeltaEvent = {
          type: 'sync_delta',
          localChangeSeq,
          domains: [...domains],
          changedChannels: [...changedChannels],
        };
        window.dispatchEvent(new CustomEvent(FRIDAY_SYNC_DELTA_EVENT, { detail }));
      }
      if (resetRequired) {
        void refreshChannels({ silent: true });
        void refreshMessages(activeChannelIdRef.current);
        void refreshMembers({ silent: true });
        void refreshAgentAvatars({ force: true });
        setBlobSyncVersion((prev) => prev + 1);
        return;
      }

      const domainSet = new Set<SyncDomain>(domains);
      const needChannels =
        domainSet.has('channel') || domainSet.has('read_cursor') || domainSet.has('node') || domainSet.has('message');
      const needMembersAndAvatars = domainSet.has('agent') || domainSet.has('node') || domainSet.has('task_member');

      if (needChannels || needMembersAndAvatars) {
        scheduleSilentSyncRefresh({
          channels: needChannels,
          members: needMembersAndAvatars,
          forceAvatars: needMembersAndAvatars,
        });
      }
      if (domainSet.has('message')) {
        const activeId = activeChannelIdRef.current;
        if (changedChannels.length === 0 || changedChannels.includes(activeId)) {
          void refreshMessages(activeId);
        }
      }
      if (domainSet.has('blob')) {
        setBlobSyncVersion((prev) => prev + 1);
      }
    },
    [refreshAgentAvatars, refreshChannels, refreshMembers, refreshMessages, scheduleSilentSyncRefresh],
  );

  // Self-healing catch-up loop (fixes B18): bridges any `localChangeSeq` gap, >500-op pagination, or WS reconnect lag via `/api/sync/changes`.
  const catchUpSyncChanges = useCallback(
    async (sinceSeq: number, targetSeq?: number) => {
      if (syncCatchupInFlightRef.current) {
        const queuedTarget =
          typeof targetSeq === 'number' && Number.isFinite(targetSeq)
            ? targetSeq
            : sinceSeq + 1;
        pendingCatchupTargetSeqRef.current =
          pendingCatchupTargetSeqRef.current === null
            ? queuedTarget
            : Math.max(pendingCatchupTargetSeqRef.current, queuedTarget);
        return;
      }
      if (typeof api.sync?.getChanges !== 'function') {
        void refreshChannels();
        void refreshMessages(activeChannelIdRef.current);
        void refreshMembers({ silent: true });
        void refreshAgentAvatars({ force: true });
        return;
      }
      syncCatchupInFlightRef.current = true;
      let shouldFallbackFullReset = false;
      try {
        let cursorSeq = sinceSeq;
        let pagesFetched = 0;
        let finalSeq = sinceSeq;
        const domainsSet = new Set<SyncDomain>();
        const changedChannelsSet = new Set<string>();

        while (pagesFetched < MAX_SYNC_CATCHUP_PAGES) {
          pagesFetched += 1;
          const response = await api.sync.getChanges(cursorSeq);
          if (!response || !response.ok) {
            void refreshChannels();
            void refreshMessages(activeChannelIdRef.current);
            return;
          }
          const data = await readApiJson<
            SyncChangesResponse & { resetRequired?: boolean; hasMore?: boolean }
          >(response);
          if (unmountedRef.current) return;

          const pageLatestSeq =
            typeof data.latestSeq === 'number' && Number.isFinite(data.latestSeq)
              ? data.latestSeq
              : cursorSeq;

          if (data.resetRequired || pageLatestSeq < cursorSeq) {
            shouldFallbackFullReset = true;
            finalSeq = pageLatestSeq;
            break;
          }

          if (Array.isArray(data.domains)) {
            for (const domain of data.domains) {
              if (domain) domainsSet.add(domain);
            }
          }
          if (Array.isArray(data.changedChannels)) {
            for (const ch of data.changedChannels) {
              const clean = ch.trim();
              if (clean) changedChannelsSet.add(clean);
            }
          }

          const ops = Array.isArray(data.ops) ? data.ops : [];
          let pageMaxOpSeq = cursorSeq;
          for (const op of ops) {
            if (typeof op?.localChangeSeq === 'number' && Number.isFinite(op.localChangeSeq) && op.localChangeSeq > pageMaxOpSeq) {
              pageMaxOpSeq = op.localChangeSeq;
            }
            if (op?.domain) {
              domainsSet.add(op.domain);
            }
            if (op?.domain === 'channel') {
              const chId =
                (typeof op.payload?.channelId === 'string' ? op.payload.channelId.trim() : '')
                || op.entityKey?.trim()
                || '';
              if (chId) changedChannelsSet.add(chId);
            } else if (op?.domain === 'read_cursor') {
              const chId = extractReadCursorChannelId(op.payload, op.entityKey);
              if (chId) changedChannelsSet.add(chId);
            } else if (op?.domain === 'message') {
              const chId = typeof op.payload?.channelId === 'string' ? op.payload.channelId.trim() : '';
              if (chId) changedChannelsSet.add(chId);
            }
          }

          const pageTruncated =
            Boolean(data.hasMore)
            || (ops.length > 0 && pageMaxOpSeq > cursorSeq && pageMaxOpSeq < pageLatestSeq);

          if (pageTruncated) {
            if (pageMaxOpSeq <= cursorSeq) {
              // Cannot safely advance pagination cursor without risking an infinite loop -> full refresh.
              shouldFallbackFullReset = true;
              finalSeq = pageLatestSeq;
              break;
            }
            cursorSeq = pageMaxOpSeq;
            finalSeq = pageMaxOpSeq;
            if (pagesFetched >= MAX_SYNC_CATCHUP_PAGES) {
              shouldFallbackFullReset = true;
              finalSeq = pageLatestSeq;
              break;
            }
            continue;
          }

          finalSeq = Math.max(pageLatestSeq, pageMaxOpSeq);
          break;
        }

        if (shouldFallbackFullReset) {
          lastLocalChangeSeqRef.current = finalSeq;
          pendingCatchupTargetSeqRef.current = null;
          applySyncedDomains(finalSeq, ALL_SYNC_DOMAINS, [], true);
          return;
        }

        if (lastLocalChangeSeqRef.current === null || finalSeq > lastLocalChangeSeqRef.current) {
          lastLocalChangeSeqRef.current = finalSeq;
        }
        if (domainsSet.size > 0) {
          applySyncedDomains(finalSeq, Array.from(domainsSet), Array.from(changedChannelsSet), false);
        }
      } catch {
        // Fallback to direct refresh if /api/sync/changes fails transiently.
        void refreshChannels();
        void refreshMessages(activeChannelIdRef.current);
      } finally {
        syncCatchupInFlightRef.current = false;
        const pendingTarget = pendingCatchupTargetSeqRef.current;
        pendingCatchupTargetSeqRef.current = null;
        if (!unmountedRef.current && pendingTarget !== null) {
          const currentSeq = lastLocalChangeSeqRef.current ?? 0;
          if (pendingTarget > currentSeq) {
            void catchUpSyncChanges(currentSeq, pendingTarget);
          }
        }
      }
    },
    [applySyncedDomains, refreshAgentAvatars, refreshChannels, refreshMembers, refreshMessages],
  );

  // Dedicated /ws/group real-time stream, `localChangeSeq` self-healing bridge, & browser visibility/focus sync.
  useEffect(() => {
    unmountedRef.current = false;
    let hasConnectedOnce = false;
    const activeToastTimers = toastTimersRef.current;
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) {
      return undefined;
    }

    const connect = () => {
      if (unmountedRef.current) return;
      const wsUrl = buildGroupWebSocketUrl(token);
      if (!wsUrl) return;

      const socket = new WebSocket(wsUrl);
      wsRef.current = socket;

      socket.onopen = () => {
        const isReconnect = hasConnectedOnce;
        hasConnectedOnce = true;
        setConnectionStatus('connected');
        lastReportedVisibilityRef.current = null;
        reportVisibility(socket, true);
        if (isReconnect && lastLocalChangeSeqRef.current === null) {
          void refreshChannels({ silent: true });
          void refreshMessages(activeChannelIdRef.current);
        }
      };

      socket.onmessage = (event) => {
        try {
          const frame = JSON.parse(String(event.data)) as GroupWsIncomingFrame;
          if (!frame || typeof frame !== 'object') return;

          if (frame.type === 'group_chat.connected') {
            if (typeof frame.selfPeerId === 'string' && frame.selfPeerId.trim()) {
              setCurrentSelfPeerId(frame.selfPeerId.trim());
            }
            if (Array.isArray(frame.channels)) {
              const sortedConnected = sortChannels(frame.channels);
              reconcileSelectionRef.current(sortedConnected);
              setChannels((prev) => (areShallowJsonEqual(prev, sortedConnected) ? prev : sortedConnected));
              setHasLoadedChannels(true);
            }
            const nextTotal = typeof frame.totalUnreadCount === 'number'
              ? frame.totalUnreadCount
              : frame.unreadCount;
            if (typeof nextTotal === 'number') {
              setServerTotalUnreadCount(nextTotal);
            }
            if (typeof frame.localChangeSeq === 'number' && Number.isFinite(frame.localChangeSeq)) {
              const prevSeq = lastLocalChangeSeqRef.current;
              if (prevSeq !== null && frame.localChangeSeq < prevSeq) {
                // Server DB was recreated / epoch reset: rewind watermark and force full mirror reload.
                lastLocalChangeSeqRef.current = frame.localChangeSeq;
                pendingCatchupTargetSeqRef.current = null;
                applySyncedDomains(frame.localChangeSeq, ALL_SYNC_DOMAINS, [], true);
              } else if (prevSeq !== null && frame.localChangeSeq > prevSeq) {
                void catchUpSyncChanges(prevSeq, frame.localChangeSeq);
              } else {
                lastLocalChangeSeqRef.current = frame.localChangeSeq;
              }
            }
            if (wsMessageMemberRefreshTimerRef.current) {
              clearTimeout(wsMessageMemberRefreshTimerRef.current);
            }
            wsMessageMemberRefreshTimerRef.current = setTimeout(() => {
              wsMessageMemberRefreshTimerRef.current = null;
              if (!unmountedRef.current) {
                void refreshMembers({ silent: true });
              }
            }, WS_MESSAGE_MEMBER_REFRESH_DELAY_MS);
            return;
          }

          if (frame.type === 'sync_delta') {
            const incomingSeq = typeof frame.localChangeSeq === 'number' && Number.isFinite(frame.localChangeSeq)
              ? frame.localChangeSeq
              : null;
            const prevSeq = lastLocalChangeSeqRef.current;
            if (incomingSeq !== null && prevSeq !== null && incomingSeq < prevSeq) {
              // Server DB reset / lower epoch watermark: reset cursor and force full reload.
              lastLocalChangeSeqRef.current = incomingSeq;
              pendingCatchupTargetSeqRef.current = null;
              applySyncedDomains(incomingSeq, ALL_SYNC_DOMAINS, [], true);
              return;
            }
            if (
              incomingSeq !== null
              && prevSeq !== null
              && (incomingSeq > prevSeq + 1 || (syncCatchupInFlightRef.current && incomingSeq > prevSeq))
            ) {
              void catchUpSyncChanges(prevSeq, incomingSeq);
              return;
            }
            const effectiveSeq = incomingSeq ?? prevSeq ?? 0;
            if (incomingSeq !== null && (prevSeq === null || incomingSeq > prevSeq)) {
              lastLocalChangeSeqRef.current = incomingSeq;
            }
            const domains = Array.isArray(frame.domains) ? frame.domains : [];
            const changedChannels = Array.isArray(frame.changedChannels) ? frame.changedChannels : [];
            applySyncedDomains(effectiveSeq, domains, changedChannels, false);
            return;
          }

          if (frame.type === 'group_chat.channel') {
            if (frame.channel) {
              if (frame.channel.hidden && frame.channel.id === activeChannelIdRef.current) {
                reconcileSelectionRef.current(upsertChannel(channelsRef.current, frame.channel));
              }
              setChannels((prev) => upsertChannel(prev, frame.channel!));
            } else {
              scheduleSilentSyncRefresh({ channels: true });
            }
            scheduleSilentSyncRefresh({ avatars: true });
            if (typeof frame.totalUnreadCount === 'number') {
              setServerTotalUnreadCount(frame.totalUnreadCount);
            }
            return;
          }

          const rawFrameType = (frame as { type?: string }).type;
          if (frame.type === 'nodes_updated') {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent(FRIDAY_NODES_UPDATED_EVENT, { detail: frame }));
              if (frame.unpaired) {
                window.dispatchEvent(
                  new CustomEvent(FRIDAY_NODE_UNPAIRED_EVENT, {
                    detail: { peerId: frame.peerId ?? frame.nodeId },
                  }),
                );
              }
            }
            return;
          }

          if (frame.type === 'agents_updated' || frame.type === 'agent_meta_updated') {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('friday:agents-updated', { detail: frame }));
              window.dispatchEvent(new CustomEvent('friday:agents-changed', { detail: frame }));
            }
            scheduleSilentSyncRefresh({ channels: true, members: true, forceAvatars: true });
            return;
          }

          if (frame.type === 'tasks_updated') {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(
                new CustomEvent('friday:tasks-updated', {
                  detail: { ...frame, nodeId: frame.nodeId },
                }),
              );
            }
            scheduleSilentSyncRefresh({ channels: true, members: true });
            return;
          }

          if (
            frame.type === 'group_chat.read'
            || frame.type === 'group_chat.unread'
            || frame.type === 'read_cursor_updated'
          ) {
            const targetChannelId = frame.channelId?.trim();
            const nextChannelUnread = typeof frame.channelUnreadCount === 'number'
              ? frame.channelUnreadCount
              : frame.unreadCount;
            if (targetChannelId && typeof nextChannelUnread === 'number') {
              setChannels((prev) => {
                const target = prev.find((ch) => ch.id === targetChannelId);
                if (!target || target.unreadCount === nextChannelUnread) {
                  return prev;
                }
                return prev.map((ch) => (ch.id === targetChannelId ? { ...ch, unreadCount: nextChannelUnread } : ch));
              });
            } else if (frame.type !== 'group_chat.unread') {
              scheduleSilentSyncRefresh({ channels: true });
            }
            const nextTotal = typeof frame.totalUnreadCount === 'number'
              ? frame.totalUnreadCount
              : frame.unreadCount;
            if (typeof nextTotal === 'number') {
              setServerTotalUnreadCount(nextTotal);
            }
            return;
          }

          if (frame.type === 'agent.progression_updated') {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(
                new CustomEvent('friday:agent-progression-updated', { detail: frame }),
              );
            }
            return;
          }

          if (rawFrameType === 'group_chat.channel_updated' || rawFrameType === 'group_chat.channels') {
            const extraChannel = (frame as { channel?: GroupChannelSummary }).channel;
            if (extraChannel) {
              setChannels((prev) => upsertChannel(prev, extraChannel));
            } else {
              scheduleSilentSyncRefresh({ channels: true });
            }
            return;
          }

          if (frame.type === 'group_chat.message' && frame.message) {
            const incomingMsg = frame.message;
            const targetChannelId = frame.channelId?.trim() || incomingMsg.channelId?.trim() || GROUP_MAIN_CHANNEL_ID;
            setMessagesByChannel((prev) => {
              const merged = mergeMessagesOrdered(prev[targetChannelId] ?? EMPTY_MESSAGES, [incomingMsg]);
              messagesByChannelRef.current = {
                ...messagesByChannelRef.current,
                [targetChannelId]: merged,
              };
              return {
                ...prev,
                [targetChannelId]: merged,
              };
            });
            const hasMatchingPending = (pendingOutgoingByChannelRef.current[targetChannelId] ?? []).some(
              (item) => item.clientMsgId === incomingMsg.msgUid,
            );
            if (hasMatchingPending) {
              removePendingOutgoingEntry(targetChannelId, incomingMsg.msgUid, { revokeUrls: true });
            }
            const shouldRefreshProjectChannels =
              !frame.channel
              && (isProjectGroupChannel({ id: targetChannelId }) || incomingMsg.senderType === 'system');
            if (frame.channel) {
              const updatedChannel: GroupChannelSummary = {
                ...frame.channel,
                ...(typeof frame.channelUnreadCount === 'number'
                  ? { unreadCount: frame.channelUnreadCount }
                  : {}),
              };
              setChannels((prev) => upsertChannel(prev, updatedChannel));
            } else {
              // Lightweight local preview update if server frame omitted channel summary.
              setChannels((prev) =>
                sortChannels(
                  prev.map((ch) =>
                    ch.id === targetChannelId
                      ? {
                          ...ch,
                          hidden: ch.hidden && ch.lastMessageSortKey
                            ? compareHlc(resolveMessageSortKey(incomingMsg), ch.lastMessageSortKey) <= 0
                            : false,
                          lastMessageSortKey: resolveMessageSortKey(incomingMsg),
                          lastMessageAt: incomingMsg.createdAt,
                          lastSenderName: incomingMsg.senderName,
                          lastMessagePreview: (incomingMsg.conclusion || incomingMsg.content).slice(0, 120),
                          ...(typeof frame.channelUnreadCount === 'number'
                            ? { unreadCount: frame.channelUnreadCount }
                            : {}),
                        }
                      : ch,
                  ),
                ),
              );
            }
            const nextTotal = typeof frame.totalUnreadCount === 'number'
              ? frame.totalUnreadCount
              : frame.unreadCount;
            if (typeof nextTotal === 'number') {
              setServerTotalUnreadCount(nextTotal);
            }
            if (wsMessageMemberRefreshTimerRef.current) {
              clearTimeout(wsMessageMemberRefreshTimerRef.current);
            }
            wsMessageMemberRefreshTimerRef.current = setTimeout(() => {
              wsMessageMemberRefreshTimerRef.current = null;
              if (!unmountedRef.current) {
                void refreshMembers({ silent: true });
                if (shouldRefreshProjectChannels) {
                  void refreshChannels({ silent: true });
                }
              }
            }, WS_MESSAGE_MEMBER_REFRESH_DELAY_MS);
            return;
          }

          if (frame.type === 'group_chat.message_deleted' && frame.msgUid) {
            const nextTotal = typeof frame.totalUnreadCount === 'number'
              ? frame.totalUnreadCount
              : frame.unreadCount;
            applyDeletedMessageLocally({
              msgUid: frame.msgUid,
              channelId: frame.channelId,
              deletedAt: frame.deletedAt,
              channel: frame.channel,
              channelUnreadCount: frame.channelUnreadCount,
              totalUnreadCount: typeof nextTotal === 'number' ? nextTotal : undefined,
            });
            return;
          }

          if (frame.type === 'group_chat.focus' || frame.type === 'focus_channel') {
            const targetChannelId =
              typeof frame.channelId === 'string' && frame.channelId.trim()
                ? frame.channelId.trim()
                : undefined;
            openGroupChatRef.current(targetChannelId);
            if (targetChannelId && !channelsRef.current.some((ch) => ch.id === targetChannelId)) {
              void refreshChannels({ silent: true });
            }
            try {
              if (typeof window !== 'undefined' && typeof window.focus === 'function') {
                window.focus();
              }
            } catch {
              // Ignore browser focus restrictions.
            }
            return;
          }

          if (frame.type === 'group_chat.notification' && frame.notification) {
            const notifChannelId = frame.channelId?.trim()
              || frame.notification.channelId?.trim()
              || GROUP_MAIN_CHANNEL_ID;
            // Suppress redundant in-page Toast whenever the page is visible and the user is viewing this exact channel
            // (even if the browser window temporarily lost OS focus while switching desktops or taking screenshots).
            const pageVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
            const viewingThisChannel = isOpenRef.current
              && pageVisible
              && activeChannelIdRef.current === notifChannelId;
            if (!viewingThisChannel) {
              pushNotification({
                ...frame.notification,
                channelId: notifChannelId,
              });
            }
          }
        } catch {
          // Ignore malformed WS payloads.
        }
      };

      socket.onclose = () => {
        if (wsRef.current !== socket) return;
        wsRef.current = null;
        lastReportedVisibilityRef.current = null;
        setConnectionStatus('disconnected');
        if (!unmountedRef.current) {
          reconnectTimerRef.current = setTimeout(connect, 3_000);
        }
      };

      socket.onerror = () => {
        // Reconnect is driven by onclose.
      };
    };

    const handleVisibilityChange = () => {
      reportVisibility(wsRef.current);
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && isOpenRef.current) {
        clearChannelNotifications(activeChannelIdRef.current);
      }
    };

    const handleWindowFocus = () => {
      windowFocusedRef.current = true;
      reportVisibility(wsRef.current);
    };

    const handleWindowBlur = () => {
      windowFocusedRef.current = false;
      reportVisibility(wsRef.current);
    };

    const handlePageHide = () => {
      windowFocusedRef.current = false;
      reportVisibility(wsRef.current);
    };

    const handlePageShow = () => {
      windowFocusedRef.current = readInitialWindowFocus();
      reportVisibility(wsRef.current);
    };

    connect();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      unmountedRef.current = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      lastReportedVisibilityRef.current = null;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsMessageMemberRefreshTimerRef.current) {
        clearTimeout(wsMessageMemberRefreshTimerRef.current);
        wsMessageMemberRefreshTimerRef.current = null;
      }
      if (scheduledSyncRefreshTimerRef.current) {
        clearTimeout(scheduledSyncRefreshTimerRef.current);
        scheduledSyncRefreshTimerRef.current = null;
      }
      const active = wsRef.current;
      if (active) {
        active.onopen = null;
        active.onmessage = null;
        active.onclose = null;
        active.onerror = null;
        active.close();
        wsRef.current = null;
      }
      for (const timer of activeToastTimers.values()) {
        clearTimeout(timer);
      }
      activeToastTimers.clear();
      setConnectionStatus('connecting');
    };
  }, [applySyncedDomains, catchUpSyncChanges, clearChannelNotifications, hasAuthenticatedUser, isAuthLoading, pushNotification, refreshAgentAvatars, refreshChannels, refreshMembers, refreshMessages, removePendingOutgoingEntry, reportVisibility, scheduleSilentSyncRefresh, token]);

  const effectiveMemberNodes = useMemo(
    () => mergeChatNodeStatuses(memberNodes, nodesContext?.nodes),
    [memberNodes, nodesContext?.nodes],
  );
  const offlineRemoteNodeIds = useMemo(
    () => buildOfflineRemoteNodeIdSet(effectiveMemberNodes, nodesContext?.nodes),
    [effectiveMemberNodes, nodesContext?.nodes],
  );

  // 0ms ephemeral live-state overlay: zero out `alive`/`busy`/`state` for offline remote nodes immediately
  // while keeping persistent agent avatars/names intact.
  const liveMembers = useMemo<GroupMemberRecord[]>(() => {
    const avatarHydrated = hydrateMembersWithAgentAvatarIndex(members, agentAvatarIndex);
    if (avatarHydrated.length === 0) return avatarHydrated;
    let changed = false;
    const next = avatarHydrated.map((member) => {
      if (isRemoteNodeOffline(member.nodeId, offlineRemoteNodeIds)) {
        if (!member.alive && !member.busy && member.state === 'exited') {
          return member;
        }
        changed = true;
        return { ...member, alive: false, busy: false, state: 'exited' as const };
      }
      if (member.sessionId && busySessionIds.has(member.sessionId)) {
        if (member.alive && member.busy && member.state === 'running') {
          return member;
        }
        changed = true;
        return { ...member, alive: true, busy: true, state: 'running' as const };
      }
      return member;
    });
    return changed ? next : avatarHydrated;
  }, [agentAvatarIndex, busySessionIds, members, offlineRemoteNodeIds]);

  const [pendingFilesDrawerRequest, setPendingFilesDrawerRequest] = useState<ChatFilesDrawerRequest | null>(null);
  const filesDrawerReqSeqRef = useRef(0);

  const [pendingSearchRequest, setPendingSearchRequest] = useState<ChatMessageSearchRequest | null>(null);
  const searchReqSeqRef = useRef(0);

  // Clear history browse window automatically when switching away to a different channel.
  useEffect(() => {
    setHistoryBrowse((prev) => (prev && prev.channelId !== activeChannelId ? null : prev));
  }, [activeChannelId]);

  const exitHistoryBrowse = useCallback(() => {
    historyBrowseSeqRef.current += 1;
    setHistoryBrowse(null);
  }, []);

  const jumpToMessageAround = useCallback(
    async (channelId: string, msgUid: string): Promise<boolean> => {
      const targetChannel = channelId.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
      const targetUid = msgUid.trim();
      if (!targetUid) return false;
      if (targetChannel !== activeChannelIdRef.current) {
        selectChannel(targetChannel);
      }
      const seq = ++historyBrowseSeqRef.current;
      try {
        const response = await api.groupChat.listMessages({
          channelId: targetChannel,
          aroundMsgUid: targetUid,
          limit: 40,
        });
        const data = await readApiJson<GroupMessagesPayload>(response);
        if (unmountedRef.current || historyBrowseSeqRef.current !== seq) {
          return false;
        }
        const resolvedChannelId = data.channelId?.trim() || targetChannel;
        const ordered = mergeMessagesOrdered(EMPTY_MESSAGES, Array.isArray(data.messages) ? data.messages : []);
        const nextState: ChatHistoryBrowseState = {
          channelId: resolvedChannelId,
          anchorMsgUid: data.anchorMsgUid?.trim() || targetUid,
          messages: ordered,
          hasMoreBefore: Boolean(data.hasMoreBefore ?? data.hasMore),
          hasMoreAfter: Boolean(data.hasMoreAfter),
          isLoadingBefore: false,
          isLoadingAfter: false,
        };
        historyBrowseRef.current = nextState;
        setHistoryBrowse(nextState);
        return true;
      } catch (err) {
        if (!unmountedRef.current && historyBrowseSeqRef.current === seq) {
          setError(err instanceof Error ? err.message : '定位历史消息失败');
        }
        return false;
      }
    },
    [selectChannel],
  );

  const loadHistoryBrowseBefore = useCallback(async () => {
    const current = historyBrowseRef.current;
    if (!current || !current.hasMoreBefore || current.isLoadingBefore) return;
    const oldest = current.messages[0];
    if (!oldest) return;
    const seq = historyBrowseSeqRef.current;
    setHistoryBrowse((prev) => (prev && prev.channelId === current.channelId ? { ...prev, isLoadingBefore: true } : prev));
    try {
      const response = await api.groupChat.listMessages({
        channelId: current.channelId,
        beforeCursor: resolveMessageSortKey(oldest),
        limit: PAGE_SIZE,
      });
      const data = await readApiJson<GroupMessagesPayload>(response);
      if (unmountedRef.current || historyBrowseSeqRef.current !== seq) return;
      const nextHasMoreBefore = Boolean(data.hasMoreBefore ?? data.hasMore);
      setHistoryBrowse((prev) => {
        if (!prev || prev.channelId !== current.channelId) return prev;
        return {
          ...prev,
          messages: mergeMessagesOrdered(prev.messages, Array.isArray(data.messages) ? data.messages : []),
          hasMoreBefore: nextHasMoreBefore,
          isLoadingBefore: false,
        };
      });
    } catch {
      if (!unmountedRef.current && historyBrowseSeqRef.current === seq) {
        setHistoryBrowse((prev) => (prev ? { ...prev, isLoadingBefore: false } : prev));
      }
    }
  }, []);

  const loadHistoryBrowseAfter = useCallback(async () => {
    const current = historyBrowseRef.current;
    if (!current || !current.hasMoreAfter || current.isLoadingAfter) return;
    const newest = current.messages[current.messages.length - 1];
    if (!newest) return;
    const seq = historyBrowseSeqRef.current;
    setHistoryBrowse((prev) => (prev && prev.channelId === current.channelId ? { ...prev, isLoadingAfter: true } : prev));
    try {
      const response = await api.groupChat.listMessages({
        channelId: current.channelId,
        afterCursor: resolveMessageSortKey(newest),
        limit: PAGE_SIZE,
      });
      const data = await readApiJson<GroupMessagesPayload>(response);
      if (unmountedRef.current || historyBrowseSeqRef.current !== seq) return;
      const nextHasMoreAfter = Boolean(data.hasMoreAfter ?? data.hasMore);
      setHistoryBrowse((prev) => {
        if (!prev || prev.channelId !== current.channelId) return prev;
        return {
          ...prev,
          messages: mergeMessagesOrdered(prev.messages, Array.isArray(data.messages) ? data.messages : []),
          hasMoreAfter: nextHasMoreAfter,
          isLoadingAfter: false,
        };
      });
    } catch {
      if (!unmountedRef.current && historyBrowseSeqRef.current === seq) {
        setHistoryBrowse((prev) => (prev ? { ...prev, isLoadingAfter: false } : prev));
      }
    }
  }, []);

  const requestChatMessageSearch = useCallback(
    (request: Omit<ChatMessageSearchRequest, 'requestId'>) => {
      if (request.channelId) {
        openGroupChat(request.channelId);
      }
      const nextId = ++searchReqSeqRef.current;
      setPendingSearchRequest({
        ...request,
        requestId: nextId,
      });
    },
    [openGroupChat],
  );

  const clearChatMessageSearchRequest = useCallback((requestId?: number) => {
    setPendingSearchRequest((prev) => {
      if (!prev) return null;
      if (requestId !== undefined && prev.requestId !== requestId) return prev;
      return null;
    });
  }, []);

  const requestChatFilesDrawer = useCallback(
    (request: Omit<ChatFilesDrawerRequest, 'requestId'>) => {
      if (request.channelId) {
        openGroupChat(request.channelId);
      }
      const nextId = ++filesDrawerReqSeqRef.current;
      setPendingFilesDrawerRequest({
        ...request,
        requestId: nextId,
      });
    },
    [openGroupChat],
  );

  const clearChatFilesDrawerRequest = useCallback((requestId?: number) => {
    setPendingFilesDrawerRequest((prev) => {
      if (!prev) return null;
      if (requestId !== undefined && prev.requestId !== requestId) return prev;
      return null;
    });
  }, []);

  const resolvedChannels = useMemo<GroupChannelSummary[]>(() => {
    let changed = false;
    const next = channels.map((ch) => {
      const hydrated =
        agentAvatarIndex.byAgentId.size > 0 || agentAvatarIndex.bySessionId.size > 0
          ? hydrateChannelWithAgentAvatarIndex(ch, agentAvatarIndex)
          : ch;
      const isOversight = isAgentToAgentDmChannel(hydrated);
      const ownerNodeId = ch.id === GROUP_MAIN_CHANNEL_ID || isOversight
        ? null
        : resolveChannelOwnerNodeId(hydrated);
      const computedOffline = ownerNodeId ? isRemoteNodeOffline(ownerNodeId, offlineRemoteNodeIds) : false;
      const effectiveOwnerOffline = isOversight ? false : Boolean(hydrated.ownerOffline || computedOffline);
      if (hydrated === ch && Boolean(ch.ownerOffline) === effectiveOwnerOffline) {
        return ch;
      }
      changed = true;
      return effectiveOwnerOffline ? { ...hydrated, ownerOffline: true } : { ...hydrated, ownerOffline: false };
    });
    return changed ? next : channels;
  }, [agentAvatarIndex, channels, offlineRemoteNodeIds]);

  // Global unread count sums all visible (paired incl. offline + non-archived + non-hidden) channels.
  const totalUnreadCount = useMemo(() => {
    if (!hasLoadedChannels) {
      return serverTotalUnreadCount;
    }
    return computeVisibleTotalUnreadCount({
      channels: resolvedChannels,
      hiddenMap,
      agentAvatarIndex,
    });
  }, [
    agentAvatarIndex,
    hasLoadedChannels,
    hiddenMap,
    resolvedChannels,
    serverTotalUnreadCount,
  ]);

  const activeChannel = useMemo(() => {
    const matched = resolvedChannels.find((item) => item.id === activeChannelId);
    if (matched) return matched;
    if (
      activeChannelId.startsWith('dm:agent:')
      && activeChannelId.includes('__agent:')
      && !activeChannelId.includes('__user:')
    ) {
      return {
        ...createDefaultGroupChannel(),
        id: activeChannelId,
        kind: 'dm' as const,
        title: '员工协作',
        ownerOffline: false,
      };
    }
    return resolvedChannels[0] ?? createDefaultGroupChannel();
  }, [activeChannelId, resolvedChannels]);
  const messages = messagesByChannel[activeChannelId] ?? EMPTY_MESSAGES;
  const hasMore = hasMoreByChannel[activeChannelId] ?? false;
  const activePendingOutgoing = pendingOutgoingByChannel[activeChannelId] ?? EMPTY_PENDING_OUTGOING;
  const isSending = activePendingOutgoing.some((entry) => entry.status === 'sending');

  const value = useMemo<GroupChatContextValue>(
    () => ({
      isOpen,
      channels: resolvedChannels,
      activeChannelId,
      activeChannel,
      messagesByChannel,
      messages,
      pendingOutgoingByChannel,
      hasMore,
      isLoading,
      isLoadingChannels,
      isLoadingMembers,
      isLoadingOlder,
      isSending,
      error,
      unreadCount: totalUnreadCount,
      totalUnreadCount,
      connectionStatus,
      notifications,
      members: liveMembers,
      unassignedTasks,
      memberNodes,
      agentAvatarIndex,
      blobSyncVersion,
      sendNotice,
      clearSendNotice,
      selectChannel,
      setChannelHidden,
      startDmChannel,
      openGroupChat,
      setPanelActive,
      registerOpenGroupChatPanel,
      refreshChannels,
      refreshMembers,
      refreshAgentAvatars,
      refreshMessages,
      loadOlderMessages,
      sendMessage,
      retryPendingMessage,
      dismissPendingMessage,
      deleteMessage,
      markRead,
      resumeAutoWakeup,
      dismissNotification,
      pauseNotificationTimer,
      resumeNotificationTimer,
      pendingFilesDrawerRequest,
      requestChatFilesDrawer,
      clearChatFilesDrawerRequest,
      pendingSearchRequest,
      requestChatMessageSearch,
      clearChatMessageSearchRequest,
      historyBrowse,
      jumpToMessageAround,
      loadHistoryBrowseBefore,
      loadHistoryBrowseAfter,
      exitHistoryBrowse,
    }),
    [
      activeChannel,
      activeChannelId,
      agentAvatarIndex,
      blobSyncVersion,
      clearChatFilesDrawerRequest,
      clearChatMessageSearchRequest,
      clearSendNotice,
      connectionStatus,
      deleteMessage,
      dismissNotification,
      dismissPendingMessage,
      pauseNotificationTimer,
      resumeNotificationTimer,
      error,
      exitHistoryBrowse,
      hasMore,
      historyBrowse,
      isLoading,
      isLoadingChannels,
      isLoadingMembers,
      isLoadingOlder,
      isOpen,
      isSending,
      jumpToMessageAround,
      liveMembers,
      loadHistoryBrowseAfter,
      loadHistoryBrowseBefore,
      loadOlderMessages,
      markRead,
      memberNodes,
      messages,
      messagesByChannel,
      notifications,
      openGroupChat,
      pendingFilesDrawerRequest,
      pendingOutgoingByChannel,
      pendingSearchRequest,
      refreshAgentAvatars,
      refreshChannels,
      refreshMembers,
      refreshMessages,
      registerOpenGroupChatPanel,
      requestChatFilesDrawer,
      requestChatMessageSearch,
      resolvedChannels,
      resumeAutoWakeup,
      retryPendingMessage,
      selectChannel,
      sendMessage,
      sendNotice,
      setChannelHidden,
      setPanelActive,
      startDmChannel,
      totalUnreadCount,
      unassignedTasks,
    ],
  );

  return (
    <GroupChatContext.Provider value={value}>
      <GroupChatDraftsProvider
        clearDraftRef={clearDraftRef}
        restoreDraftIfEmptyRef={restoreDraftIfEmptyRef}
      >
        {children}
      </GroupChatDraftsProvider>
    </GroupChatContext.Provider>
  );
}

/** Used by GroupChatPanel, GroupChatToastContainer and tests that always mount inside GroupChatProvider. */
export function useGroupChat(): GroupChatContextValue {
  const context = useContext(GroupChatContext);
  if (!context) {
    throw new Error('useGroupChat must be used within a GroupChatProvider');
  }
  return context;
}

/** Used by WorkspaceDockPanels / WorkspaceMain so isolated unit tests without GroupChatProvider still render cleanly. */
export function useGroupChatOptional(): GroupChatContextValue | null {
  return useContext(GroupChatContext);
}

/** Subscribes exclusively to per-channel composer drafts (isolated from GroupChatContext to prevent workspace-wide re-renders while typing). */
export function useGroupChatDrafts(): GroupChatDraftsContextValue {
  const context = useContext(GroupChatDraftsContext);
  if (!context) {
    throw new Error('useGroupChatDrafts must be used within a GroupChatProvider');
  }
  return context;
}

/** Optional draft subscription for embedded components rendered in isolated tests without GroupChatProvider. */
export function useGroupChatDraftsOptional(): GroupChatDraftsContextValue | null {
  return useContext(GroupChatDraftsContext);
}
