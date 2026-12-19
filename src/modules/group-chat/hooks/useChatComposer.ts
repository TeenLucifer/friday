import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  DragEvent as ReactDragEvent,
} from 'react';
import type { JSONContent } from '@tiptap/core';

import type { AgentAvatarIndex } from '@/modules/group-chat/agentAvatarIndex';
import {
  formatQuotedReplyPrefix,
  type ComposerReplyQuote,
} from '@/modules/group-chat/chatContextMenuHelpers';
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MAX_COUNT,
  extractImageFilesFromTransfer,
} from '@/modules/group-chat/chatImageAssets';
import {
  EMPTY_CHANNEL_DRAFT,
  useGroupChatDrafts,
  type PendingChatImage,
  type SendMessageOptions,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  buildMentionCandidates,
  type MentionCandidate,
} from '@/modules/group-chat/GroupChatMentionMenu';
import {
  formatStructuredMentionToken,
  mergeChatNodeStatuses,
} from '@/modules/group-chat/structuredMentions';
import type { FridayMentionAttrs, SerializedComposerDoc } from '@/modules/group-chat/tiptap/composerDocCodec';
import type { GroupChatComposerEditorHandle } from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import {
  EMPTY_MENTION_SUGGESTION_STATE,
  type MentionSuggestionControllerState,
} from '@/modules/group-chat/tiptap/mentionSuggestion';
import { useNodes } from '@/modules/nodes';
import { api, readApiErrorMessage } from '@/shared/api';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
} from '@/shared/types';

export type PendingImagePreview = {
  channelId: string;
  src: string;
  filename: string;
};

export type UseChatComposerOptions = {
  activeChannelId: string;
  activeChannel: GroupChannelSummary;
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  nodes?: readonly GroupMemberNodeStatus[];
  agentAvatarIndex: AgentAvatarIndex;
  isSending: boolean;
  /** When true (e.g. archived project group), blocks editing, uploads, quote/mention insertion, and sending. */
  isReadOnly?: boolean;
  sendMessage: (
    content: string,
    mentions?: string[],
    channelId?: string,
    artifacts?: string[],
    options?: SendMessageOptions,
  ) => Promise<unknown>;
  onSentInActiveChannel: () => void;
};

/**
 * Encapsulates Tiptap inline-mention composer drafts, `@mention` suggestion menu state,
 * clipboard/drag-drop/file-picker image uploads, and message submission with failure rollback.
 */
function generateOutgoingClientMsgId(seq: number): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `client-${Date.now()}-${seq}-${hex}`;
    }
  }
  return `client-${Date.now()}-${seq}-${Math.random().toString(36).slice(2, 12)}`;
}

export function useChatComposer({
  activeChannelId,
  activeChannel,
  members,
  unassignedTasks,
  nodes,
  agentAvatarIndex,
  isSending: _isSending,
  isReadOnly = false,
  sendMessage,
  onSentInActiveChannel,
}: UseChatComposerOptions) {
  const {
    draftsByChannel,
    draftSyncVersionByChannel,
    setChannelDraftDocument,
    setChannelDraftImages,
    setChannelDraftReplyQuote,
    clearChannelDraft,
  } = useGroupChatDrafts();

  const activeDraftEntry = draftsByChannel[activeChannelId] ?? EMPTY_CHANNEL_DRAFT;
  const draft = activeDraftEntry.text;
  const pendingImages = activeDraftEntry.pendingImages;
  const selectedMentions = activeDraftEntry.mentions;
  const replyQuote = activeDraftEntry.replyQuote ?? null;

  const [previewPendingImageState, setPreviewPendingImageState] = useState<PendingImagePreview | null>(null);
  const previewPendingImage = previewPendingImageState?.channelId === activeChannelId
    ? previewPendingImageState
    : null;

  const [uploadErrorState, setUploadErrorState] = useState<{
    channelId: string;
    message: string;
  } | null>(null);
  const uploadError = uploadErrorState?.channelId === activeChannelId
    ? uploadErrorState.message
    : null;

  const [isDraggingImages, setIsDraggingImages] = useState(false);
  const editorSyncVersion = draftSyncVersionByChannel?.[activeChannelId] ?? 0;
  const [suggestionState, setSuggestionState] = useState<MentionSuggestionControllerState>(
    EMPTY_MENTION_SUGGESTION_STATE,
  );

  const editorRef = useRef<GroupChatComposerEditorHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeChannelIdRef = useRef<string>(activeChannelId);
  const draftsByChannelRef = useRef(draftsByChannel);

  useEffect(() => {
    activeChannelIdRef.current = activeChannelId;
  }, [activeChannelId]);

  useEffect(() => {
    draftsByChannelRef.current = draftsByChannel;
  }, [draftsByChannel]);

  const setUploadError = useCallback((message: string | null, channelId?: string) => {
    const targetId = channelId ?? activeChannelIdRef.current;
    setUploadErrorState(message ? { channelId: targetId, message } : null);
  }, []);

  const { nodes: workbenchNodes } = useNodes();
  const effectiveNodes = useMemo(
    () => mergeChatNodeStatuses(nodes, workbenchNodes),
    [nodes, workbenchNodes],
  );

  const allMentionCandidates = useMemo(
    () =>
      buildMentionCandidates({
        activeChannel,
        members,
        unassignedTasks,
        agentAvatarIndex,
        nodes: effectiveNodes,
      }),
    [activeChannel, agentAvatarIndex, effectiveNodes, members, unassignedTasks],
  );

  const visibleMentionCandidates = suggestionState.candidates;
  const mentionMenuOpen = Boolean(suggestionState.open && visibleMentionCandidates.length > 0);
  const safeMentionIndex = mentionMenuOpen
    ? suggestionState.highlightedIndex < 0
      ? -1
      : Math.min(suggestionState.highlightedIndex, visibleMentionCandidates.length - 1)
    : -1;

  const resetComposerTransientState = useCallback(() => {
    editorRef.current?.closeMentionMenu();
    setSuggestionState(EMPTY_MENTION_SUGGESTION_STATE);
    setUploadErrorState(null);
  }, []);

  const handleDocChange = useCallback(
    (doc: JSONContent, serialized: SerializedComposerDoc) => {
      setChannelDraftDocument(activeChannelIdRef.current, {
        doc: serialized.hasContent ? doc : null,
        text: serialized.content,
        mentions: serialized.mentions,
      });
    },
    [setChannelDraftDocument],
  );

  const handleSelectMentionCandidate = useCallback((candidate: MentionCandidate) => {
    editorRef.current?.selectMentionCandidate(candidate);
  }, []);

  const handleHighlightMention = useCallback((index: number) => {
    editorRef.current?.highlightMentionIndex(index);
  }, []);

  const triggerAtMentionPicker = useCallback(() => {
    if (isReadOnly) return;
    editorRef.current?.insertAtTrigger();
  }, [isReadOnly]);

  const insertMentionIntoComposer = useCallback(
    (attrs: FridayMentionAttrs) => {
      if (isReadOnly) return;
      editorRef.current?.insertMentionAttrs(attrs);
    },
    [isReadOnly],
  );

  const insertTextIntoComposer = useCallback(
    (text: string) => {
      if (isReadOnly) return;
      editorRef.current?.insertText(text);
    },
    [isReadOnly],
  );

  const setReplyQuote = useCallback(
    (quote: ComposerReplyQuote | null) => {
      if (isReadOnly && quote) return;
      setChannelDraftReplyQuote(activeChannelIdRef.current, quote);
      if (quote) {
        editorRef.current?.focus();
      }
    },
    [isReadOnly, setChannelDraftReplyQuote],
  );

  const clearReplyQuote = useCallback(() => {
    setChannelDraftReplyQuote(activeChannelIdRef.current, null);
  }, [setChannelDraftReplyQuote]);

  const uploadPendingImages = useCallback(
    async (files: File[]) => {
      if (isReadOnly || files.length === 0) return;
      const targetChannelId = activeChannelIdRef.current;
      setUploadError(null, targetChannelId);

      const existingCount = draftsByChannelRef.current[targetChannelId]?.pendingImages.length ?? 0;
      const remainingSlots = CHAT_IMAGE_MAX_COUNT - existingCount;
      if (remainingSlots <= 0) {
        setUploadError(`单条消息最多附带 ${CHAT_IMAGE_MAX_COUNT} 张图片`, targetChannelId);
        return;
      }

      const accepted = files.slice(0, remainingSlots);
      if (files.length > remainingSlots) {
        setUploadError(`单条消息最多附带 ${CHAT_IMAGE_MAX_COUNT} 张图片，已截取前 ${remainingSlots} 张`, targetChannelId);
      }

      const oversized = accepted.find((file) => file.size > CHAT_IMAGE_MAX_BYTES);
      if (oversized) {
        const maxSizeMb = Math.round(CHAT_IMAGE_MAX_BYTES / (1024 * 1024));
        setUploadError(`图片 ${oversized.name || '文件'} 超过 ${maxSizeMb}MB 限制`, targetChannelId);
        return;
      }

      const staged: PendingChatImage[] = accepted.map((file, idx) => ({
        id: `img-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || `screenshot-${idx + 1}.png`,
        previewUrl: typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : '',
        status: 'uploading',
      }));

      setChannelDraftImages(targetChannelId, (prev) => [...prev, ...staged]);

      try {
        const formData = new FormData();
        accepted.forEach((file) => formData.append('images', file));
        const response = await api.assets.uploadImages(formData);
        let payload: unknown = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
        if (!response.ok) {
          throw new Error(readApiErrorMessage(payload) || '图片上传失败，请重试');
        }
        const uploaded = payload && typeof payload === 'object' && 'images' in payload
          ? (payload as { images?: Array<{ path?: string }> }).images
          : null;
        if (
          !Array.isArray(uploaded)
          || uploaded.length !== accepted.length
          || uploaded.some((item) => !item || typeof item.path !== 'string' || !item.path.trim())
        ) {
          throw new Error('图片上传返回路径不完整，请重试');
        }

        const pathById = new Map<string, string>();
        staged.forEach((item, index) => {
          pathById.set(item.id, uploaded[index].path!.trim());
        });

        setChannelDraftImages(targetChannelId, (prev) =>
          prev.map((item) => {
            const resolvedPath = pathById.get(item.id);
            if (!resolvedPath) return item;
            return {
              ...item,
              status: 'ready',
              uploadedPath: resolvedPath,
            };
          }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : '图片上传失败，请重试';
        if (activeChannelIdRef.current === targetChannelId) {
          setUploadError(message, targetChannelId);
        }
        const failedIds = new Set(staged.map((item) => item.id));
        setChannelDraftImages(targetChannelId, (prev) =>
          prev.map((item) =>
            failedIds.has(item.id)
              ? { ...item, status: 'error', errorMessage: message }
              : item,
          ),
        );
      }
    },
    [isReadOnly, setChannelDraftImages, setUploadError],
  );

  const handleRemovePendingImage = useCallback(
    (id: string) => {
      const targetChannelId = activeChannelIdRef.current;
      const existingTarget = (draftsByChannelRef.current[targetChannelId]?.pendingImages ?? []).find(
        (item) => item.id === id,
      );
      if (existingTarget?.previewUrl) {
        const removedSrc = existingTarget.previewUrl;
        setPreviewPendingImageState((current) => (current?.src === removedSrc ? null : current));
        if (typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(removedSrc);
        }
      }
      setChannelDraftImages(targetChannelId, (prev) => prev.filter((item) => item.id !== id));
      setUploadError(null, targetChannelId);
    },
    [isReadOnly, setChannelDraftImages, setUploadError],
  );

  const handlePasteImages = useCallback(
    (files: File[]) => {
      void uploadPendingImages(files);
    },
    [uploadPendingImages],
  );

  const handleDropImages = useCallback(
    (files: File[]) => {
      setIsDraggingImages(false);
      void uploadPendingImages(files);
    },
    [uploadPendingImages],
  );

  const handleComposerDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (isReadOnly) return;
      const hasFiles = Array.from(event.dataTransfer?.types || []).includes('Files');
      if (!hasFiles) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      setIsDraggingImages(true);
    },
    [isReadOnly],
  );

  const handleComposerDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsDraggingImages(false);
  }, []);

  const handleComposerDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      setIsDraggingImages(false);
      if (isReadOnly || event.defaultPrevented) return;
      const files = extractImageFilesFromTransfer(event.dataTransfer);
      if (files.length === 0) return;
      event.preventDefault();
      void uploadPendingImages(files);
    },
    [isReadOnly, uploadPendingImages],
  );

  const handleFileInputChange = useCallback(
    (event: ReactChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      if (files.length === 0) return;
      void uploadPendingImages(files);
    },
    [uploadPendingImages],
  );

  const readyPendingImages = useMemo(
    () => pendingImages.filter((item) => item.status === 'ready' && Boolean(item.uploadedPath)),
    [pendingImages],
  );
  const hasUploadingImages = useMemo(
    () => pendingImages.some((item) => item.status === 'uploading'),
    [pendingImages],
  );
  const canSendMessage = !isReadOnly
    && !hasUploadingImages
    && (draft.trim().length > 0 || selectedMentions.length > 0 || readyPendingImages.length > 0);

  const clientMsgSeqRef = useRef(0);

  const handleSend = useCallback(async () => {
    if (isReadOnly) return;
    const targetChannelId = activeChannelIdRef.current;
    const storedDraft = draftsByChannelRef.current[targetChannelId] ?? EMPTY_CHANNEL_DRAFT;
    const liveSerialized = editorRef.current?.getSerialized();
    const rawDraft = liveSerialized ? liveSerialized.content : storedDraft.text;
    const trimmed = rawDraft.trim();
    const mentionsSnapshot = liveSerialized ? liveSerialized.mentions : storedDraft.mentions;
    const docSnapshot = editorRef.current ? editorRef.current.getDoc() : (storedDraft.doc ?? null);
    const stagedSnapshot = storedDraft.pendingImages;
    const quoteSnapshot = storedDraft.replyQuote ?? null;
    const currentReady = stagedSnapshot.filter(
      (item) => item.status === 'ready' && Boolean(item.uploadedPath),
    );
    const uploadingNow = stagedSnapshot.some((item) => item.status === 'uploading');

    if (uploadingNow || (!trimmed && mentionsSnapshot.length === 0 && currentReady.length === 0)) {
      return;
    }

    const artifactPaths = currentReady.map((item) => item.uploadedPath!);
    const resolvedMentions = Array.from(new Set(mentionsSnapshot.map((entry) => entry.id)));

    const baseOutgoingContent =
      trimmed
      || (mentionsSnapshot.length > 0
        ? mentionsSnapshot
            .map((entry) => formatStructuredMentionToken(entry.id, entry.displayName))
            .join(' ')
        : '[图片]');
    const outgoingContent = quoteSnapshot
      ? `${formatQuotedReplyPrefix(quoteSnapshot)}${baseOutgoingContent}`
      : baseOutgoingContent;

    clientMsgSeqRef.current += 1;
    const clientMsgId = generateOutgoingClientMsgId(clientMsgSeqRef.current);
    let previewUrlsRevoked = false;
    const revokePreviewUrls = () => {
      if (previewUrlsRevoked) return;
      previewUrlsRevoked = true;
      if (typeof URL.revokeObjectURL === 'function') {
        for (const item of stagedSnapshot) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
      }
    };

    // Freeze this submission's payload and immediately clear the composer draft so the user
    // can keep typing the next message (or switch channels) while awaiting a slow receipt.
    setUploadErrorState((prev) => (prev?.channelId === targetChannelId ? null : prev));
    setSuggestionState(EMPTY_MENTION_SUGGESTION_STATE);
    if (activeChannelIdRef.current === targetChannelId) {
      editorRef.current?.clear();
    }
    clearChannelDraft(targetChannelId, { revokeObjectUrls: false });
    if (activeChannelIdRef.current === targetChannelId) {
      onSentInActiveChannel();
    }

    const sent = await sendMessage(
      outgoingContent,
      resolvedMentions,
      targetChannelId,
      artifactPaths.length > 0 ? artifactPaths : undefined,
      {
        clientMsgId,
        offlineDraftFallback: {
          doc: docSnapshot,
          text: rawDraft,
          mentions: mentionsSnapshot,
          pendingImages: stagedSnapshot,
          replyQuote: quoteSnapshot,
        },
        revokePreviewUrls,
      },
    );
    if (sent) {
      // Idempotent cleanup for standalone mocked `sendMessage` callers that do not invoke `revokePreviewUrls`.
      revokePreviewUrls();
    }
  }, [
    clearChannelDraft,
    isReadOnly,
    onSentInActiveChannel,
    sendMessage,
  ]);

  const openPreviewPendingImage = useCallback(
    (src: string, filename: string) => {
      setPreviewPendingImageState({
        channelId: activeChannelId,
        src,
        filename,
      });
    },
    [activeChannelId],
  );

  const closePreviewPendingImage = useCallback(() => {
    setPreviewPendingImageState(null);
  }, []);

  return {
    draftsByChannel,
    activeDraftEntry,
    draft,
    pendingImages,
    selectedMentions,
    replyQuote,
    previewPendingImage,
    uploadError,
    isDraggingImages,
    allMentionCandidates,
    mentionMenuOpen,
    visibleMentionCandidates,
    safeMentionIndex,
    canSendMessage,
    editorSyncVersion,
    editorRef,
    fileInputRef,
    extractImageFiles: extractImageFilesFromTransfer,
    resetComposerTransientState,
    handleDocChange,
    handleSuggestionStateChange: setSuggestionState,
    handleHighlightMention,
    handleSelectMentionCandidate,
    triggerAtMentionPicker,
    insertMentionIntoComposer,
    insertTextIntoComposer,
    setReplyQuote,
    clearReplyQuote,
    handleRemovePendingImage,
    handlePasteImages,
    handleDropImages,
    handleComposerDragOver,
    handleComposerDragLeave,
    handleComposerDrop,
    handleFileInputChange,
    handleSend,
    openPreviewPendingImage,
    closePreviewPendingImage,
  };
}
