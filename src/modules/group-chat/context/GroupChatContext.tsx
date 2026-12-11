import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { JSONContent } from '@tiptap/core';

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
  isChannelHidden,
  unhideChannel,
  useHiddenChannels,
} from '@/modules/group-chat/hiddenChannelsStore';
import {
  isArchivedProjectChannel,
  isProjectGroupChannel,
  resolveChannelOwnerNodeId,
} from '@/modules/group-chat/channelDisplay';
import {
  buildOfflineRemoteNodeIdSet,
  isRemoteNodeOffline,
  mergeChatNodeStatuses,
} from '@/modules/group-chat/structuredMentions';
import { useAuth } from '@/modules/auth';
import { useNodes } from '@/modules/nodes';
import {
  api,
  getFreshAgentsSnapshot,
  readApiJson,
  subscribeAgentsSnapshot,
} from '@/shared/api';
import { expireAuthSession, isAuthTokenExpired } from '@/shared/authToken';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import { LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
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
export const GROUP_CHAT_DRAFTS_STORAGE_KEY = 'friday.groupChat.drafts.v1';
export const GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY = 'friday.groupChat.activeChannelId.v1';

const MAX_ACTIVE_TOASTS = 4;
const TOAST_AUTO_DISMISS_MS = 8_000;
const PAGE_SIZE = 20;
const MAX_RECONNECT_GAP_PAGES = 5;
const MAX_CACHED_MESSAGES_ON_SWITCH = PAGE_SIZE;
const BUSY_CHANGE_MEMBER_REFRESH_DEBOUNCE_MS = 300;
const WS_MESSAGE_MEMBER_REFRESH_DELAY_MS = 400;
const OPEN_CHAT_MEMBER_POLL_INTERVAL_MS = 4_000;
const EMPTY_MESSAGES: GroupMessage[] = [];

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
  | { type: 'group_chat.connected'; latestId?: number; unreadCount?: number; totalUnreadCount?: number }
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
      type: 'group_chat.unread';
      channelId?: string;
      readerId?: string;
      lastMessageId?: number;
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
      type: 'focus_channel';
      channelId?: string | null;
      messageId?: number | null;
    }
  | {
      type: 'nodes_updated';
      nodeId?: string;
      status?: string;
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
  | {
      type: 'read_cursor_updated';
      channelId?: string;
      readerId?: string;
      lastMessageId?: number;
      unreadCount?: number;
      channelUnreadCount?: number;
      totalUnreadCount?: number;
    }
  | AgentProgressionUpdatedWsFrame;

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

export type GroupChatContextValue = {
  isOpen: boolean;
  channels: GroupChannelSummary[];
  activeChannelId: string;
  activeChannel: GroupChannelSummary;
  messagesByChannel: Record<string, GroupMessage[]>;
  messages: GroupMessage[];
  hasMore: boolean;
  isLoading: boolean;
  isLoadingChannels: boolean;
  isLoadingMembers: boolean;
  isLoadingOlder: boolean;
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
  selectChannel: (channelId: string) => void;
  startDmChannel: (target: StartDmTarget) => Promise<GroupChannelSummary | null>;
  openGroupChat: (channelId?: string) => void;
  setPanelActive: (active: boolean) => void;
  registerOpenGroupChatPanel: (handler: () => void) => () => void;
  refreshChannels: () => Promise<void>;
  refreshMembers: (options?: { silent?: boolean }) => Promise<void>;
  refreshAgentAvatars: () => Promise<void>;
  refreshMessages: (channelId?: string) => Promise<void>;
  loadOlderMessages: (channelId?: string) => Promise<void>;
  sendMessage: (
    content: string,
    mentions?: string[],
    channelId?: string,
    artifacts?: string[],
  ) => Promise<GroupMessage | null>;
  markRead: (lastMessageId?: number, channelId?: string) => Promise<void>;
  dismissNotification: (id: string) => void;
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
        && typeof entry.replyQuote.messageId === 'number'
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

/** Isolates high-frequency per-channel composer draft edits so typing never re-renders unrelated GroupChatContext consumers. */
function GroupChatDraftsProvider({ children }: { children: ReactNode }) {
  // Persists unsent per-channel drafts across page refreshes so typed text/mentions/quotes are never silently lost.
  const [draftsByChannel, setDraftsByChannel] = useState<Record<string, ChannelComposerDraft>>(
    readPersistedDraftsByChannel,
  );
  const draftsByChannelRef = useRef<Record<string, ChannelComposerDraft>>(draftsByChannel);
  useEffect(() => {
    draftsByChannelRef.current = draftsByChannel;
    writePersistedDraftsByChannel(draftsByChannel);
  }, [draftsByChannel]);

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
      setDraftsByChannel((prev) => {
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
    [],
  );

  const setChannelDraftText = useCallback(
    (channelId: string, updater: string | ((prev: string) => string)) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      setDraftsByChannel((prev) => {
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
    [],
  );

  const setChannelDraftImages = useCallback(
    (
      channelId: string,
      updater: PendingChatImage[] | ((prev: PendingChatImage[]) => PendingChatImage[]),
    ) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      setDraftsByChannel((prev) => {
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
    [],
  );

  const setChannelDraftMentions = useCallback(
    (
      channelId: string,
      updater: SelectedComposerMention[] | ((prev: SelectedComposerMention[]) => SelectedComposerMention[]),
    ) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      setDraftsByChannel((prev) => {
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
    [],
  );

  const setChannelDraftReplyQuote = useCallback(
    (channelId: string, quote: ComposerReplyQuote | null) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      setDraftsByChannel((prev) => {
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
    [],
  );

  const clearChannelDraft = useCallback(
    (channelId: string, options?: { revokeObjectUrls?: boolean }) => {
      const normalizedId = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      const shouldRevoke = options?.revokeObjectUrls ?? false;
      setDraftsByChannel((prev) => {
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
    [],
  );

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
      setChannelDraftDocument,
      setChannelDraftText,
      setChannelDraftImages,
      setChannelDraftMentions,
      setChannelDraftReplyQuote,
      clearChannelDraft,
    }),
    [
      clearChannelDraft,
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
    lastMessageId: null,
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
    byId.set(GROUP_MAIN_CHANNEL_ID, createDefaultGroupChannel());
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.id === GROUP_MAIN_CHANNEL_ID) return -1;
    if (b.id === GROUP_MAIN_CHANNEL_ID) return 1;
    if (a.kind !== b.kind) return a.kind === 'group' ? -1 : 1;
    const aTime = Date.parse(a.lastMessageAt || a.updatedAt || a.createdAt) || 0;
    const bTime = Date.parse(b.lastMessageAt || b.updatedAt || b.createdAt) || 0;
    if (aTime !== bTime) return bTime - aTime;
    return a.title.localeCompare(b.title);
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

function compareMessagesDeterministically(a: GroupMessage, b: GroupMessage): number {
  const aCreated = a.createdAt || '';
  const bCreated = b.createdAt || '';
  if (aCreated !== bCreated) {
    const aTs = Date.parse(aCreated);
    const bTs = Date.parse(bCreated);
    if (Number.isFinite(aTs) && Number.isFinite(bTs) && aTs !== bTs) {
      return aTs - bTs;
    }
    return aCreated < bCreated ? -1 : 1;
  }
  const aUid = a.msgUid?.trim() || '';
  const bUid = b.msgUid?.trim() || '';
  if (aUid && bUid && aUid !== bUid) {
    return aUid < bUid ? -1 : 1;
  }
  return a.id - b.id;
}

function mergeMessagesOrdered(existing: GroupMessage[], incoming: GroupMessage[]): GroupMessage[] {
  const byId = new Map<number, GroupMessage>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const item of incoming) {
    byId.set(item.id, item);
  }
  return Array.from(byId.values()).sort(compareMessagesDeterministically);
}

function hasMessageOverlap(existing: readonly GroupMessage[], incoming: readonly GroupMessage[]): boolean {
  if (existing.length === 0 || incoming.length === 0) return false;
  const existingIds = new Set<number>();
  const existingUids = new Set<string>();
  for (const msg of existing) {
    existingIds.add(msg.id);
    const uid = msg.msgUid?.trim();
    if (uid) existingUids.add(uid);
  }
  for (const msg of incoming) {
    if (existingIds.has(msg.id)) return true;
    const uid = msg.msgUid?.trim();
    if (uid && existingUids.has(uid)) return true;
  }
  return false;
}

function computeVisibleTotalUnreadCount(params: {
  channels: readonly GroupChannelSummary[];
  offlineRemoteNodeIds: ReadonlySet<string>;
  hiddenMap: ReturnType<typeof useHiddenChannels>['hiddenMap'];
  agentAvatarIndex: AgentAvatarIndex;
}): number {
  const { channels, offlineRemoteNodeIds, hiddenMap, agentAvatarIndex } = params;
  let sum = 0;
  for (const ch of channels) {
    const unread = Math.max(0, Number(ch.unreadCount ?? 0));
    if (unread === 0) continue;
    if (isArchivedProjectChannel(ch)) continue;
    if (ch.id !== GROUP_MAIN_CHANNEL_ID) {
      if (isChannelHidden(ch, hiddenMap)) continue;
      const ownerNodeId = resolveChannelOwnerNodeId(ch);
      if (isRemoteNodeOffline(ownerNodeId, offlineRemoteNodeIds)) continue;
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
  const isNodesLoading = Boolean(nodesContext?.isLoading);
  const onlineNodeIds = useMemo(() => {
    const source = Array.isArray(nodesContext?.onlineNodes)
      ? nodesContext.onlineNodes
      : Array.isArray(nodesContext?.nodes)
        ? nodesContext.nodes.filter((node) => Boolean(node.isLocal || normalizeNodeId(node.id) === LOCAL_NODE_ID || node.status === 'online'))
        : [];
    return Array.from(new Set(source.map((node) => normalizeNodeId(node.id)))).sort();
  }, [nodesContext?.nodes, nodesContext?.onlineNodes]);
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
  // Ordered channel list: pinned main group followed by transparent DMs sorted by recency.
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
  // Prevents duplicate sends while a user-authored message POST is in flight.
  const [isSending, setIsSending] = useState<boolean>(false);
  // Surfaces transient network or send failures inside the chat panel.
  const [error, setError] = useState<string | null>(null);
  // Server-reported fallback total unread count used only before initial channels load completes.
  const [serverTotalUnreadCount, setServerTotalUnreadCount] = useState<number>(0);
  // Live state of the dedicated /ws/group realtime WebSocket connection.
  const [connectionStatus, setConnectionStatus] = useState<GroupSocketStatus>('connecting');
  // Active foreground Toast alerts emitted when the server targets the visible browser.
  const [notifications, setNotifications] = useState<GroupNotification[]>([]);
  // Real-time local + remote online/idle session members.
  const [members, setMembers] = useState<GroupMemberRecord[]>([]);
  // Live session busy set from SessionProtectionContext for 0ms busy overlay across chat surfaces.
  const busySessionIds = useBusySessionIdSetOptional();
  // Active workbench tasks with no started session yet.
  const [unassignedTasks, setUnassignedTasks] = useState<GroupUnassignedTaskRecord[]>([]);
  // Per-node reachability status returned by GET /api/group/members.
  const [memberNodes, setMemberNodes] = useState<GroupMemberNodeStatus[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsMessageMemberRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevBusyMembershipKeyRef = useRef<string | null>(null);
  const toastTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const messagesByChannelRef = useRef<Record<string, GroupMessage[]>>(messagesByChannel);
  const channelsRef = useRef<GroupChannelSummary[]>(channels);
  const activeChannelIdRef = useRef<string>(activeChannelId);
  const pendingRestoredChannelIdRef = useRef<string | null>(initialPersistedChannelId);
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
      if (targetChannelId !== GROUP_MAIN_CHANNEL_ID) {
        unhideChannel(targetChannelId);
      }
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
    setNotifications((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushNotification = useCallback((notification: GroupNotification) => {
    setNotifications((prev) => {
      const filtered = prev.filter((item) => item.id !== notification.id && item.messageId !== notification.messageId);
      return [...filtered, notification].slice(-MAX_ACTIVE_TOASTS);
    });
    const existingTimer = toastTimersRef.current.get(notification.id);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(notification.id);
      setNotifications((prev) => prev.filter((item) => item.id !== notification.id));
    }, TOAST_AUTO_DISMISS_MS);
    toastTimersRef.current.set(notification.id, timer);
  }, []);

  useEffect(() => {
    if (typeof subscribeAgentsSnapshot !== 'function') return undefined;
    return subscribeAgentsSnapshot((agents) => {
      if (Array.isArray(agents)) {
        setAgentAvatarIndex(buildAgentAvatarIndex(agents as unknown as AgentAvatarSourceRecord[]));
      }
    });
  }, []);

  const refreshAgentAvatars = useCallback(async (options?: { force?: boolean }) => {
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
    if (!options?.force) {
      const freshSnapshot = typeof getFreshAgentsSnapshot === 'function' ? getFreshAgentsSnapshot() : null;
      if (freshSnapshot) {
        setAgentAvatarIndex(buildAgentAvatarIndex(freshSnapshot as unknown as AgentAvatarSourceRecord[]));
        return;
      }
    }
    if (typeof api.agents?.list !== 'function') return;
    try {
      const response = await api.agents.list({ scope: 'all', includeArchived: true });
      if (!response || !response.ok) return;
      const contentType = response.headers?.get?.('content-type') ?? '';
      if (contentType && !contentType.includes('json')) return;
      const data = await readApiJson<{ agents?: AgentAvatarSourceRecord[] }>(response);
      if (Array.isArray(data?.agents)) {
        setAgentAvatarIndex(buildAgentAvatarIndex(data.agents));
      }
    } catch {
      // Non-fatal: keep last known avatar index when /api/agents is unavailable.
    }
  }, [hasAuthenticatedUser, isAuthLoading]);

  const refreshChannels = useCallback(async () => {
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
    if (typeof api.groupChat.listChannels !== 'function') return;
    setIsLoadingChannels(true);
    try {
      const response = await api.groupChat.listChannels();
      const data = await readApiJson<GroupChannelsPayload>(response);
      if (Array.isArray(data.channels)) {
        const sorted = sortChannels(data.channels);
        setChannels(sorted);
        setHasLoadedChannels(true);
        const pendingRestored = pendingRestoredChannelIdRef.current;
        if (pendingRestored) {
          pendingRestoredChannelIdRef.current = null;
          if (
            pendingRestored !== GROUP_MAIN_CHANNEL_ID
            && activeChannelIdRef.current === pendingRestored
            && sorted.length > 0
            && !sorted.some((ch) => ch.id === pendingRestored)
          ) {
            activeChannelIdRef.current = GROUP_MAIN_CHANNEL_ID;
            setActiveChannelId(GROUP_MAIN_CHANNEL_ID);
            writePersistedActiveChannelId(GROUP_MAIN_CHANNEL_ID);
          }
        }
      }
      if (typeof data.totalUnreadCount === 'number') {
        setServerTotalUnreadCount(data.totalUnreadCount);
      }
    } catch {
      // Keep existing channel list on transient errors.
    } finally {
      setIsLoadingChannels(false);
    }
  }, [hasAuthenticatedUser, isAuthLoading]);

  const refreshMembers = useCallback(async (options?: { silent?: boolean }) => {
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;
    if (typeof api.groupChat.listMembers !== 'function') return;
    const silent = Boolean(options?.silent);
    if (!silent) {
      setIsLoadingMembers(true);
    }
    try {
      const response = await api.groupChat.listMembers({ scope: 'all', includeDone: false });
      const data = await readApiJson<GroupMembersPayload>(response);
      const nextMembers = Array.isArray(data.members) ? data.members : [];
      const nextUnassigned = Array.isArray(data.unassignedTasks) ? data.unassignedTasks : [];
      const nextNodes = Array.isArray(data.nodes) ? data.nodes : [];
      membersRef.current = nextMembers;
      memberNodesRef.current = nextNodes;
      setMembers((prev) => (areShallowJsonEqual(prev, nextMembers) ? prev : nextMembers));
      setUnassignedTasks((prev) => (areShallowJsonEqual(prev, nextUnassigned) ? prev : nextUnassigned));
      setMemberNodes((prev) => (areShallowJsonEqual(prev, nextNodes) ? prev : nextNodes));
    } catch {
      // Non-fatal: keep last known members list.
    } finally {
      setHasCompletedInitialMembersLoad(true);
      if (!silent) {
        setIsLoadingMembers(false);
      }
    }
  }, [hasAuthenticatedUser, isAuthLoading]);

  // Automatically converge channels, live members, and agent avatars when remote nodes come online/offline
  // or when initial member fetch raced ahead of remote node discovery.
  useEffect(() => {
    if (isNodesLoading) return;
    if (!IS_PLATFORM && (isAuthLoading || !hasAuthenticatedUser)) return;

    const hasMissingOnlineRemote = () =>
      onlineNodeIds.some(
        (nodeId) =>
          nodeId !== LOCAL_NODE_ID
          && !membersRef.current.some((member) => normalizeNodeId(member.nodeId) === nodeId)
          && !memberNodesRef.current.some(
            (node) => normalizeNodeId(node.nodeId) === nodeId && node.reachable !== false,
          ),
      );

    if (prevOnlineNodeKeyRef.current === null) {
      prevOnlineNodeKeyRef.current = onlineNodeKey;
      if (hasCompletedInitialMembersLoad && !didCheckInitialMissingRemoteRef.current) {
        didCheckInitialMissingRemoteRef.current = true;
        if (hasMissingOnlineRemote()) {
          void refreshChannels();
          void refreshMembers({ silent: true });
          void refreshAgentAvatars({ force: true });
        }
      }
      return;
    }
    if (prevOnlineNodeKeyRef.current !== onlineNodeKey) {
      prevOnlineNodeKeyRef.current = onlineNodeKey;
      didCheckInitialMissingRemoteRef.current = true;
      void refreshChannels();
      void refreshMembers({ silent: true });
      void refreshAgentAvatars({ force: true });
      return;
    }
    if (hasCompletedInitialMembersLoad && !didCheckInitialMissingRemoteRef.current) {
      didCheckInitialMissingRemoteRef.current = true;
      if (hasMissingOnlineRemote()) {
        void refreshChannels();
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
      const channelId = targetChannelId?.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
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
        let windowHasMore = Boolean(data.hasMore);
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
          // backfill backward via `beforeId` until overlapping existing cache, bounded to MAX_RECONNECT_GAP_PAGES.
          let cursorBeforeId = combinedNewWindow[0]?.id;
          for (let page = 0; page < MAX_RECONNECT_GAP_PAGES && windowHasMore && cursorBeforeId; page += 1) {
            const bridgeResp = await api.groupChat.listMessages({
              channelId: resolvedChannelId,
              beforeId: cursorBeforeId,
              limit: PAGE_SIZE,
            });
            const bridgeData = await readApiJson<GroupMessagesPayload>(bridgeResp);
            if (unmountedRef.current || messagesRequestSeqByChannelRef.current.get(channelId) !== requestSeq) {
              return;
            }
            const bridgeMsgs = Array.isArray(bridgeData.messages) ? bridgeData.messages : [];
            windowHasMore = Boolean(bridgeData.hasMore);
            if (bridgeMsgs.length === 0) {
              break;
            }
            combinedNewWindow = mergeMessagesOrdered(combinedNewWindow, bridgeMsgs);
            if (hasMessageOverlap(existingMessages, bridgeMsgs)) {
              mergedWithExisting = true;
              break;
            }
            const nextCursor = combinedNewWindow[0]?.id;
            if (!nextCursor || nextCursor === cursorBeforeId) {
              break;
            }
            cursorBeforeId = nextCursor;
          }
        }

        const nextHasMore = mergedWithExisting
          ? (hasMoreByChannelRef.current[resolvedChannelId] ?? windowHasMore)
          : windowHasMore;
        const nextMessages = mergedWithExisting
          ? mergeMessagesOrdered(existingMessages, combinedNewWindow)
          : combinedNewWindow;

        setMessagesByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: mergedWithExisting
            ? mergeMessagesOrdered(prev[resolvedChannelId] ?? EMPTY_MESSAGES, combinedNewWindow)
            : nextMessages,
        }));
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
    [hasAuthenticatedUser, isAuthLoading],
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

  const selectChannel = useCallback(
    (channelId: string) => {
      const prevChannelId = activeChannelIdRef.current;
      const normalized = channelId.trim() || GROUP_MAIN_CHANNEL_ID;
      if (normalized !== GROUP_MAIN_CHANNEL_ID) {
        unhideChannel(normalized);
      }
      if (prevChannelId && prevChannelId !== normalized) {
        trimOversizedChannelCache(prevChannelId);
      }
      trimOversizedChannelCache(normalized);
      pendingRestoredChannelIdRef.current = null;
      activeChannelIdRef.current = normalized;
      setActiveChannelId(normalized);
      writePersistedActiveChannelId(normalized);
      setError(null);
      if (!loadedChannelsRef.current.has(normalized)) {
        void refreshMessages(normalized);
      }
      if (normalized.startsWith('project:')) {
        void refreshChannels();
      }
    },
    [refreshChannels, refreshMessages, trimOversizedChannelCache],
  );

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
  }, []);

  const openGroupChat = useCallback(
    (channelId?: string) => {
      if (channelId?.trim()) {
        selectChannel(channelId);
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
    [selectChannel],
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
          beforeId: oldest.id,
          limit: PAGE_SIZE,
        });
        const data = await readApiJson<GroupMessagesPayload>(response);
        if (unmountedRef.current || (messagesRequestSeqByChannelRef.current.get(channelId) ?? 0) !== requestSeq) {
          return;
        }
        const resolvedChannelId = data.channelId?.trim() || channelId;
        setMessagesByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: mergeMessagesOrdered(prev[resolvedChannelId] ?? EMPTY_MESSAGES, data.messages),
        }));
        hasMoreByChannelRef.current = {
          ...hasMoreByChannelRef.current,
          [resolvedChannelId]: Boolean(data.hasMore),
        };
        setHasMoreByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: Boolean(data.hasMore),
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

  const sendMessage = useCallback(
    async (
      content: string,
      mentions?: string[],
      targetChannelId?: string,
      artifacts?: string[],
    ): Promise<GroupMessage | null> => {
      const trimmed = content.trim();
      const validArtifacts = Array.isArray(artifacts)
        ? artifacts.map((item) => item.trim()).filter(Boolean)
        : [];
      const finalContent = trimmed || (validArtifacts.length > 0 ? '[图片]' : '');
      if (!finalContent) return null;
      const channelId = targetChannelId?.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
      setIsSending(true);
      setError(null);
      try {
        const response = await api.groupChat.sendMessage({
          channelId,
          content: finalContent,
          senderType: 'user',
          mentions: Array.isArray(mentions) ? mentions : [],
          ...(validArtifacts.length > 0 ? { artifacts: validArtifacts } : {}),
        });
        const data = await readApiJson<GroupPostMessagePayload>(response);
        const resolvedChannelId = data.channelId?.trim() || data.message.channelId?.trim() || channelId;
        loadedChannelsRef.current.add(resolvedChannelId);
        setMessagesByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: mergeMessagesOrdered(prev[resolvedChannelId] ?? EMPTY_MESSAGES, [data.message]),
        }));
        if (data.channel) {
          setChannels((prev) => upsertChannel(prev, data.channel!));
        }
        const nextTotal = typeof data.totalUnreadCount === 'number'
          ? data.totalUnreadCount
          : Number(data.unreadCount ?? 0);
        setServerTotalUnreadCount(nextTotal);
        return data.message;
      } catch (err) {
        setError(err instanceof Error ? err.message : '发送消息失败');
        return null;
      } finally {
        setIsSending(false);
      }
    },
    [],
  );

  const markRead = useCallback(async (lastMessageId?: number, targetChannelId?: string) => {
    const channelId = targetChannelId?.trim() || activeChannelIdRef.current || GROUP_MAIN_CHANNEL_ID;
    const channelMessages = messagesByChannelRef.current[channelId] ?? EMPTY_MESSAGES;
    const resolvedId = lastMessageId ?? channelMessages[channelMessages.length - 1]?.id;
    try {
      const response = await api.groupChat.markRead({
        channelId,
        ...(resolvedId !== undefined ? { lastMessageId: resolvedId } : {}),
      });
      const data = await readApiJson<GroupMarkReadPayload>(response);
      const resolvedChannelId = data.channelId?.trim() || channelId;
      setChannels((prev) =>
        prev.map((ch) => (ch.id === resolvedChannelId ? { ...ch, unreadCount: Number(data.unreadCount ?? 0) } : ch)),
      );
      const nextTotal = typeof data.totalUnreadCount === 'number'
        ? data.totalUnreadCount
        : Number(data.unreadCount ?? 0);
      setServerTotalUnreadCount(nextTotal);
    } catch {
      // Non-fatal: unread count will resync on next fetch or WS frame.
    }
  }, []);

  const reportVisibility = useCallback((socket: WebSocket | null, force = false) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const visibility = computeBrowserVisibility(windowFocusedRef.current);
    if (!force && lastReportedVisibilityRef.current === visibility) return;
    try {
      socket.send(
        JSON.stringify({
          type: 'visibility',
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
        loadedChannelsRef.current.add(resolvedChannelId);
        setMessagesByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: mergeMessagesOrdered(prev[resolvedChannelId] ?? EMPTY_MESSAGES, data.messages),
        }));
        hasMoreByChannelRef.current = {
          ...hasMoreByChannelRef.current,
          [resolvedChannelId]: Boolean(data.hasMore),
        };
        setHasMoreByChannel((prev) => ({
          ...prev,
          [resolvedChannelId]: Boolean(data.hasMore),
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
      void refreshChannels();
      void refreshMembers({ silent: true });
      void refreshAgentAvatars();
    }

    const intervalId = setInterval(() => {
      if (document.visibilityState === 'visible') {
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
      void refreshAgentAvatars();
      void refreshChannels();
      void refreshMembers();
    };
    window.addEventListener('friday:agents-changed', handleMembershipChanged);
    window.addEventListener('friday:agents-updated', handleMembershipChanged);
    window.addEventListener('workbench:agents-changed', handleMembershipChanged);
    window.addEventListener('friday:project-members-changed', handleMembershipChanged);
    return () => {
      window.removeEventListener('friday:agents-changed', handleMembershipChanged);
      window.removeEventListener('friday:agents-updated', handleMembershipChanged);
      window.removeEventListener('workbench:agents-changed', handleMembershipChanged);
      window.removeEventListener('friday:project-members-changed', handleMembershipChanged);
    };
  }, [hasAuthenticatedUser, isAuthLoading, refreshAgentAvatars, refreshChannels, refreshMembers]);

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

  // Dedicated /ws/group real-time stream & browser visibility/focus synchronization.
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
        if (isReconnect) {
          void refreshChannels();
          void refreshMessages(activeChannelIdRef.current);
        }
      };

      socket.onmessage = (event) => {
        try {
          const frame = JSON.parse(String(event.data)) as GroupWsIncomingFrame;
          if (!frame || typeof frame !== 'object') return;

          if (frame.type === 'group_chat.connected') {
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
              }
            }, WS_MESSAGE_MEMBER_REFRESH_DELAY_MS);
            return;
          }

          if (frame.type === 'group_chat.channel') {
            if (frame.channel) {
              setChannels((prev) => upsertChannel(prev, frame.channel!));
            } else {
              void refreshChannels();
            }
            void refreshAgentAvatars();
            if (typeof frame.totalUnreadCount === 'number') {
              setServerTotalUnreadCount(frame.totalUnreadCount);
            }
            return;
          }

          const rawFrameType = (frame as { type?: string }).type;
          if (frame.type === 'nodes_updated') {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('friday:nodes-updated', { detail: frame }));
            }
            return;
          }

          if (frame.type === 'agents_updated' || frame.type === 'agent_meta_updated') {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('friday:agents-updated', { detail: frame }));
              window.dispatchEvent(new CustomEvent('friday:agents-changed', { detail: frame }));
            }
            void refreshAgentAvatars({ force: true });
            void refreshMembers({ silent: true });
            void refreshChannels();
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
            void refreshChannels();
            void refreshMembers({ silent: true });
            return;
          }

          if (frame.type === 'read_cursor_updated') {
            const targetChannelId = frame.channelId?.trim();
            const nextChannelUnread = typeof frame.channelUnreadCount === 'number'
              ? frame.channelUnreadCount
              : frame.unreadCount;
            if (targetChannelId && typeof nextChannelUnread === 'number') {
              setChannels((prev) =>
                prev.map((ch) => (ch.id === targetChannelId ? { ...ch, unreadCount: nextChannelUnread } : ch)),
              );
            } else {
              void refreshChannels();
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
              void refreshChannels();
            }
            return;
          }

          if (frame.type === 'group_chat.message' && frame.message) {
            const incomingMsg = frame.message;
            const targetChannelId = frame.channelId?.trim() || incomingMsg.channelId?.trim() || GROUP_MAIN_CHANNEL_ID;
            setMessagesByChannel((prev) => ({
              ...prev,
              [targetChannelId]: mergeMessagesOrdered(prev[targetChannelId] ?? EMPTY_MESSAGES, [incomingMsg]),
            }));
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
                          lastMessageId: incomingMsg.id,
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
                  void refreshChannels();
                }
              }
            }, WS_MESSAGE_MEMBER_REFRESH_DELAY_MS);
            return;
          }

          if (frame.type === 'group_chat.unread') {
            const targetChannelId = frame.channelId?.trim();
            const nextChannelUnread = typeof frame.channelUnreadCount === 'number'
              ? frame.channelUnreadCount
              : frame.unreadCount;
            if (targetChannelId && typeof nextChannelUnread === 'number') {
              setChannels((prev) =>
                prev.map((ch) => (ch.id === targetChannelId ? { ...ch, unreadCount: nextChannelUnread } : ch)),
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
              }
            }, WS_MESSAGE_MEMBER_REFRESH_DELAY_MS);
            return;
          }

          if (frame.type === 'focus_channel') {
            const targetChannelId =
              typeof frame.channelId === 'string' && frame.channelId.trim()
                ? frame.channelId.trim()
                : undefined;
            openGroupChatRef.current(targetChannelId);
            if (targetChannelId && !channelsRef.current.some((ch) => ch.id === targetChannelId)) {
              void refreshChannels();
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
            // Suppress redundant in-page Toast only when the user is viewing this exact channel in a focused browser.
            const viewingThisChannel = isOpenRef.current
              && computeBrowserVisibility(windowFocusedRef.current) === 'visible'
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
  }, [hasAuthenticatedUser, isAuthLoading, pushNotification, refreshChannels, refreshMembers, refreshMessages, reportVisibility, token]);

  const liveMembers = useMemo<GroupMemberRecord[]>(() => {
    const avatarHydrated = hydrateMembersWithAgentAvatarIndex(members, agentAvatarIndex);
    if (busySessionIds.size === 0 || avatarHydrated.length === 0) return avatarHydrated;
    let changed = false;
    const next = avatarHydrated.map((member) => {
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
  }, [agentAvatarIndex, busySessionIds, members]);

  const resolvedChannels = useMemo<GroupChannelSummary[]>(() => {
    if (agentAvatarIndex.byAgentId.size === 0 && agentAvatarIndex.bySessionId.size === 0) {
      return channels;
    }
    let changed = false;
    const next = channels.map((ch) => {
      const hydrated = hydrateChannelWithAgentAvatarIndex(ch, agentAvatarIndex);
      if (hydrated !== ch) changed = true;
      return hydrated;
    });
    return changed ? next : channels;
  }, [agentAvatarIndex, channels]);

  const effectiveMemberNodesForUnread = useMemo(
    () => mergeChatNodeStatuses(memberNodes, nodesContext?.nodes),
    [memberNodes, nodesContext?.nodes],
  );
  const offlineRemoteNodeIdsForUnread = useMemo(
    () => buildOfflineRemoteNodeIdSet(effectiveMemberNodesForUnread, nodesContext?.nodes),
    [effectiveMemberNodesForUnread, nodesContext?.nodes],
  );

  // B19: Global unread count strictly sums only visible (local + online node + non-hidden + non-archived) channels
  // once channel summaries are loaded, preventing ghost badges from offline remote nodes.
  const totalUnreadCount = useMemo(() => {
    if (!hasLoadedChannels) {
      return serverTotalUnreadCount;
    }
    return computeVisibleTotalUnreadCount({
      channels: resolvedChannels,
      offlineRemoteNodeIds: offlineRemoteNodeIdsForUnread,
      hiddenMap,
      agentAvatarIndex,
    });
  }, [
    agentAvatarIndex,
    hasLoadedChannels,
    hiddenMap,
    offlineRemoteNodeIdsForUnread,
    resolvedChannels,
    serverTotalUnreadCount,
  ]);

  const activeChannel = useMemo(
    () => resolvedChannels.find((item) => item.id === activeChannelId) ?? resolvedChannels[0] ?? createDefaultGroupChannel(),
    [activeChannelId, resolvedChannels],
  );
  const messages = messagesByChannel[activeChannelId] ?? EMPTY_MESSAGES;
  const hasMore = hasMoreByChannel[activeChannelId] ?? false;

  const value = useMemo<GroupChatContextValue>(
    () => ({
      isOpen,
      channels: resolvedChannels,
      activeChannelId,
      activeChannel,
      messagesByChannel,
      messages,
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
      selectChannel,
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
      markRead,
      dismissNotification,
    }),
    [
      activeChannel,
      activeChannelId,
      agentAvatarIndex,
      connectionStatus,
      dismissNotification,
      error,
      hasMore,
      isLoading,
      isLoadingChannels,
      isLoadingMembers,
      isLoadingOlder,
      isOpen,
      isSending,
      liveMembers,
      loadOlderMessages,
      markRead,
      memberNodes,
      messages,
      messagesByChannel,
      notifications,
      openGroupChat,
      refreshAgentAvatars,
      refreshChannels,
      refreshMembers,
      refreshMessages,
      registerOpenGroupChatPanel,
      resolvedChannels,
      selectChannel,
      sendMessage,
      setPanelActive,
      startDmChannel,
      totalUnreadCount,
      unassignedTasks,
    ],
  );

  return (
    <GroupChatContext.Provider value={value}>
      <GroupChatDraftsProvider>{children}</GroupChatDraftsProvider>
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
