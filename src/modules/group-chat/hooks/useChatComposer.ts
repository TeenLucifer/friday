import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import type { AgentAvatarIndex } from '@/modules/group-chat/agentAvatarIndex';
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MAX_COUNT,
  extractImageFilesFromTransfer,
} from '@/modules/group-chat/chatImageAssets';
import {
  EMPTY_CHANNEL_DRAFT,
  useGroupChatDrafts,
  type PendingChatImage,
  type SelectedComposerMention,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  buildMentionCandidates,
  filterMentionCandidates,
  findActiveMentionQuery,
  type ActiveMentionQuery,
  type MentionCandidate,
} from '@/modules/group-chat/GroupChatMentionMenu';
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
  sendMessage: (
    content: string,
    mentions?: string[],
    channelId?: string,
    artifacts?: string[],
  ) => Promise<unknown>;
  onSentInActiveChannel: () => void;
};

/**
 * Encapsulates composer drafts, structured `@mention` pills/navigation,
 * clipboard/drag-drop/file-picker image uploads, and message submission.
 */
export function useChatComposer({
  activeChannelId,
  activeChannel,
  members,
  unassignedTasks,
  nodes,
  agentAvatarIndex,
  isSending,
  sendMessage,
  onSentInActiveChannel,
}: UseChatComposerOptions) {
  const {
    draftsByChannel,
    setChannelDraftText,
    setChannelDraftImages,
    setChannelDraftMentions,
    clearChannelDraft,
  } = useGroupChatDrafts();

  const activeDraftEntry = draftsByChannel[activeChannelId] ?? EMPTY_CHANNEL_DRAFT;
  const draft = activeDraftEntry.text;
  const pendingImages = activeDraftEntry.pendingImages;
  const selectedMentions = activeDraftEntry.mentions;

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

  const [activeMentionState, setActiveMentionState] = useState<{
    channelId: string;
    mention: ActiveMentionQuery;
  } | null>(null);
  const activeMention = activeMentionState?.channelId === activeChannelId
    ? activeMentionState.mention
    : null;
  const [mentionIndex, setMentionIndex] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeChannelIdRef = useRef<string>(activeChannelId);
  const draftsByChannelRef = useRef(draftsByChannel);
  const isComposingRef = useRef(false);

  useEffect(() => {
    activeChannelIdRef.current = activeChannelId;
  }, [activeChannelId]);

  useEffect(() => {
    draftsByChannelRef.current = draftsByChannel;
  }, [draftsByChannel]);

  const setActiveMention = useCallback(
    (mention: ActiveMentionQuery | null) => {
      setActiveMentionState(mention ? { channelId: activeChannelIdRef.current, mention } : null);
    },
    [],
  );

  const setUploadError = useCallback((message: string | null, channelId?: string) => {
    const targetId = channelId ?? activeChannelIdRef.current;
    setUploadErrorState(message ? { channelId: targetId, message } : null);
  }, []);

  const allMentionCandidates = useMemo(
    () =>
      buildMentionCandidates({
        activeChannel,
        members,
        unassignedTasks,
        agentAvatarIndex,
        nodes,
      }),
    [activeChannel, agentAvatarIndex, members, nodes, unassignedTasks],
  );

  const visibleMentionCandidates = useMemo(
    () => (activeMention ? filterMentionCandidates(allMentionCandidates, activeMention.query) : []),
    [activeMention, allMentionCandidates],
  );

  const mentionMenuOpen = Boolean(activeMention && visibleMentionCandidates.length > 0);
  const safeMentionIndex = mentionMenuOpen
    ? Math.min(mentionIndex, visibleMentionCandidates.length - 1)
    : 0;

  // Auto-grow composer textarea height comfortably from 88px up to 220px.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(220, Math.max(88, el.scrollHeight))}px`;
  }, [draft]);

  const resetComposerTransientState = useCallback(() => {
    setActiveMentionState(null);
    setUploadErrorState(null);
  }, []);

  const syncMentionAtCaret = useCallback(
    (value: string, caret: number | null | undefined) => {
      if (isComposingRef.current) return;
      const pos = typeof caret === 'number' ? caret : value.length;
      const found = findActiveMentionQuery(value, pos);
      setActiveMention(found);
      setMentionIndex(0);
    },
    [setActiveMention],
  );

  const handleDraftChange = useCallback(
    (nextValue: string, selectionStart: number | null) => {
      setChannelDraftText(activeChannelId, nextValue);
      syncMentionAtCaret(nextValue, selectionStart);
    },
    [activeChannelId, setChannelDraftText, syncMentionAtCaret],
  );

  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(
    (value: string, selectionStart: number | null) => {
      isComposingRef.current = false;
      syncMentionAtCaret(value, selectionStart);
    },
    [syncMentionAtCaret],
  );

  const handleSelectMentionCandidate = useCallback(
    (candidate: MentionCandidate) => {
      const targetChannelId = activeChannelId;
      const pill: SelectedComposerMention = {
        id: candidate.mentionTarget,
        displayName: candidate.displayName,
        nodeTag: candidate.nodeTag,
        avatarPokemonId: candidate.avatarPokemonId ?? null,
        nodeId: candidate.nodeId,
        taskId: candidate.taskId,
        sessionId: candidate.sessionId,
        isOwner: candidate.isOwner,
        isAll: candidate.isAll,
      };
      setChannelDraftMentions(targetChannelId, (prev) => {
        if (prev.some((item) => item.id === pill.id)) {
          return prev;
        }
        return [...prev, pill];
      });
      if (activeMention) {
        setChannelDraftText(targetChannelId, (prev) => {
          const before = prev.slice(0, activeMention.start);
          const after = prev.slice(activeMention.end);
          if (before.endsWith(' ') && after.startsWith(' ')) {
            return `${before}${after.slice(1)}`;
          }
          return `${before}${after}`;
        });
      }
      const nextCaret = activeMention ? activeMention.start : undefined;
      setActiveMention(null);
      setMentionIndex(0);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        if (typeof nextCaret === 'number') {
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [activeChannelId, activeMention, setActiveMention, setChannelDraftMentions, setChannelDraftText],
  );

  const handleRemoveMention = useCallback(
    (mentionId: string) => {
      const targetChannelId = activeChannelIdRef.current;
      setChannelDraftMentions(targetChannelId, (prev) =>
        prev.filter((item) => item.id !== mentionId),
      );
    },
    [setChannelDraftMentions],
  );

  const triggerAtMentionPicker = useCallback(() => {
    const targetChannelId = activeChannelId;
    const el = textareaRef.current;
    const start = el?.selectionStart ?? draft.length;
    const end = el?.selectionEnd ?? draft.length;
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const prefixSpace = before.length > 0 && !/[\s(（[【,，。:：;；]$/.test(before) ? ' ' : '';
    const nextValue = `${before}${prefixSpace}@${after}`;
    const nextCaret = before.length + prefixSpace.length + 1;
    setChannelDraftText(targetChannelId, nextValue);
    setActiveMention({ start: nextCaret - 1, end: nextCaret, query: '' });
    setMentionIndex(0);
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [activeChannelId, draft, setActiveMention, setChannelDraftText]);

  const uploadPendingImages = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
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
        setUploadError(`图片 ${oversized.name || '文件'} 超过 5MB 限制`, targetChannelId);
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
    [setChannelDraftImages, setUploadError],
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
    [setChannelDraftImages, setUploadError],
  );

  const handleComposerPaste = useCallback(
    (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
      const files = extractImageFilesFromTransfer(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      void uploadPendingImages(files);
    },
    [uploadPendingImages],
  );

  const handleComposerDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    const hasFiles = Array.from(event.dataTransfer?.types || []).includes('Files');
    if (!hasFiles) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setIsDraggingImages(true);
  }, []);

  const handleComposerDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsDraggingImages(false);
  }, []);

  const handleComposerDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      setIsDraggingImages(false);
      const files = extractImageFilesFromTransfer(event.dataTransfer);
      if (files.length === 0) return;
      event.preventDefault();
      void uploadPendingImages(files);
    },
    [uploadPendingImages],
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
  const canSendMessage = !isSending
    && !hasUploadingImages
    && (draft.trim().length > 0 || readyPendingImages.length > 0);

  const handleSend = useCallback(async () => {
    const targetChannelId = activeChannelId;
    const rawDraft = draft;
    const trimmed = rawDraft.trim();
    const stagedSnapshot = draftsByChannelRef.current[targetChannelId]?.pendingImages ?? pendingImages;
    const currentReady = stagedSnapshot.filter(
      (item) => item.status === 'ready' && Boolean(item.uploadedPath),
    );
    const uploadingNow = stagedSnapshot.some((item) => item.status === 'uploading');
    if (isSending || uploadingNow || (!trimmed && currentReady.length === 0)) return;

    const mentionsSnapshot = draftsByChannelRef.current[targetChannelId]?.mentions ?? selectedMentions;
    const artifactPaths = currentReady.map((item) => item.uploadedPath!);
    const resolvedMentions = Array.from(new Set(mentionsSnapshot.map((entry) => entry.id)));
    clearChannelDraft(targetChannelId, { revokeObjectUrls: false });
    setUploadErrorState((prev) => (prev?.channelId === targetChannelId ? null : prev));
    setActiveMentionState((prev) => (prev?.channelId === targetChannelId ? null : prev));

    const sent = await sendMessage(
      trimmed || '[图片]',
      resolvedMentions,
      targetChannelId,
      artifactPaths.length > 0 ? artifactPaths : undefined,
    );
    if (!sent) {
      setChannelDraftText(targetChannelId, (prev) => (prev ? prev : rawDraft));
      setChannelDraftImages(targetChannelId, (prev) => (prev.length > 0 ? prev : stagedSnapshot));
      setChannelDraftMentions(targetChannelId, (prev) => (prev.length > 0 ? prev : mentionsSnapshot));
      return;
    }
    if (typeof URL.revokeObjectURL === 'function') {
      for (const item of stagedSnapshot) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    }
    if (activeChannelIdRef.current === targetChannelId) {
      onSentInActiveChannel();
    }
  }, [
    activeChannelId,
    clearChannelDraft,
    draft,
    isSending,
    onSentInActiveChannel,
    pendingImages,
    selectedMentions,
    sendMessage,
    setChannelDraftImages,
    setChannelDraftMentions,
    setChannelDraftText,
  ]);

  const handleComposerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      // Protect Chinese / Japanese / Korean IME composition from premature selection or submission.
      if (
        isComposingRef.current
        || event.nativeEvent.isComposing
        || event.keyCode === 229
      ) {
        return;
      }

      if (mentionMenuOpen) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setMentionIndex((prev) => (prev + 1) % visibleMentionCandidates.length);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          setMentionIndex(
            (prev) => (prev - 1 + visibleMentionCandidates.length) % visibleMentionCandidates.length,
          );
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          const chosen = visibleMentionCandidates[safeMentionIndex];
          if (chosen) {
            handleSelectMentionCandidate(chosen);
          }
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          setActiveMention(null);
          return;
        }
      }

      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void handleSend();
      }
    },
    [
      handleSelectMentionCandidate,
      handleSend,
      mentionMenuOpen,
      safeMentionIndex,
      setActiveMention,
      visibleMentionCandidates,
    ],
  );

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
    draft,
    pendingImages,
    selectedMentions,
    previewPendingImage,
    uploadError,
    isDraggingImages,
    mentionMenuOpen,
    visibleMentionCandidates,
    safeMentionIndex,
    canSendMessage,
    textareaRef,
    fileInputRef,
    setMentionIndex,
    resetComposerTransientState,
    syncMentionAtCaret,
    handleDraftChange,
    handleCompositionStart,
    handleCompositionEnd,
    handleSelectMentionCandidate,
    handleRemoveMention,
    triggerAtMentionPicker,
    handleRemovePendingImage,
    handleComposerPaste,
    handleComposerDragOver,
    handleComposerDragLeave,
    handleComposerDrop,
    handleFileInputChange,
    handleSend,
    handleComposerKeyDown,
    openPreviewPendingImage,
    closePreviewPendingImage,
  };
}
