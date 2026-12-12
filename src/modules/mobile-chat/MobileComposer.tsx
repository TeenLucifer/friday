import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ChangeEvent, ClipboardEvent } from 'react';
import { ArrowUp, Image as ImageIcon, Loader2, Users, X } from 'lucide-react';

import {
  buildMentionCandidates,
  filterMentionCandidates,
  findActiveMentionQuery,
  formatStructuredMentionToken,
  isStructuredMentionId,
  PokemonAvatar,
  type AgentAvatarIndex,
  type PendingChatImage,
  type SelectedComposerMention,
} from '@/modules/group-chat';
import type {
  MobileMessageMentionTarget,
  MobileMessageQuote,
} from '@/modules/mobile-chat/MobileMessageBubble';
import { api, readApiErrorMessage } from '@/shared/api';
import { COORDINATOR_TASK_ID } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
} from '@/shared/types';

const CHAT_IMAGE_MAX_COUNT = 5;
const CHAT_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
const MAX_TEXTAREA_HEIGHT_PX = 122;

export type MobileComposerReadOnlyReason = 'oversight' | 'archived' | 'owner_offline' | null;

export type MobileComposerHandle = {
  /** Synchronously inserts a `@name ` mention from a user tap (e.g. bubble `@TA`) and keeps iOS keyboard focus. */
  insertMentionTarget: (target: MobileMessageMentionTarget) => void;
  /** Dismisses the floating `@` mention picker if currently visible. */
  dismissMentionPicker: () => void;
  /** Synchronously focuses the composer textarea within a user gesture. */
  focus: () => void;
};

export type MobileComposerProps = {
  channel: GroupChannelSummary;
  isGroupChannel: boolean;
  members: readonly GroupMemberRecord[];
  unassignedTasks: readonly GroupUnassignedTaskRecord[];
  memberNodes: readonly GroupMemberNodeStatus[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  isSending: boolean;
  readOnlyReason?: MobileComposerReadOnlyReason;
  /** Draft text synchronized per channel (e.g. from GroupChatDraftsContext). */
  draftText: string;
  draftMentions: readonly SelectedComposerMention[];
  pendingImages: readonly PendingChatImage[];
  replyQuote: MobileMessageQuote | null;
  onDraftTextChange: (nextText: string) => void;
  onDraftMentionsChange: (nextMentions: SelectedComposerMention[]) => void;
  onPendingImagesChange: (
    updater: PendingChatImage[] | ((prev: PendingChatImage[]) => PendingChatImage[]),
  ) => void;
  onClearReplyQuote: () => void;
  /** Called whenever the floating `@` mention picker opens or closes so shell back-button dismisses it first. */
  onMentionPickerOpenChange?: (open: boolean) => void;
  onSend: (payload: {
    content: string;
    mentions: string[];
    artifacts?: string[];
  }) => Promise<boolean>;
};

function formatQuotedReplyPrefix(quote: MobileMessageQuote): string {
  const safeSender = quote.senderName.replace(/\r?\n+/g, ' ').replace(/\*/g, '').trim() || '成员';
  const safeExcerpt = quote.excerpt.replace(/\r?\n+/g, ' ').trim() || '…';
  return `> **${safeSender}**: ${safeExcerpt}\n\n`;
}

/**
 * Valid trailing boundary after `@<displayName>`:
 * allows end-of-string, whitespace, ASCII/CJK punctuation (including full-width `：`),
 * and immediate CJK characters (e.g. `@阿尔宙斯帮我看下`), while preventing partial ASCII word matches (`@bot` inside `@bot123`).
 */
function isValidMentionBoundaryChar(nextChar: string | undefined): boolean {
  if (!nextChar) return true;
  return !/[A-Za-z0-9_-]/.test(nextChar);
}

/**
 * Encodes plain `@<displayName>` occurrences sequentially from left to right using ordered
 * `selectedMentions` queues (never `/g`!) so:
 * - Chinese punctuation (`@阿尔宙斯：你好`) and zero-space CJK (`@阿尔宙斯帮我看下`) always encode cleanly;
 * - Cross-node same-name agents (e.g. Mac `星期五` + Win `星期五`) map 1-to-1 in pick order without swallowing each other.
 */
export function encodeStructuredMentionsInText(
  rawText: string,
  selectedMentions: readonly SelectedComposerMention[],
): { content: string; mentionIds: string[] } {
  if (selectedMentions.length === 0 && !rawText.includes('@{')) {
    return { content: rawText, mentionIds: [] };
  }

  const queuesByLabel = new Map<string, SelectedComposerMention[]>();
  const uniqueIdsByLabel = new Map<string, Set<string>>();

  for (const entry of selectedMentions) {
    const label = entry.displayName.trim();
    if (!label) continue;
    const queue = queuesByLabel.get(label) ?? [];
    queue.push(entry);
    queuesByLabel.set(label, queue);
    const idSet = uniqueIdsByLabel.get(label) ?? new Set<string>();
    idSet.add(entry.id);
    uniqueIdsByLabel.set(label, idSet);
  }

  // Sort longest display names first so `@工程 3 号` always beats `@工程 3`.
  const sortedLabels = Array.from(queuesByLabel.keys()).sort((a, b) => b.length - a.length);
  const lastConsumedByLabel = new Map<string, SelectedComposerMention>();

  let output = '';
  const activeIds: string[] = [];
  let cursor = 0;

  while (cursor < rawText.length) {
    // Preserve already-encoded structured tokens `@{<mentionId>}`.
    if (rawText[cursor] === '@' && rawText[cursor + 1] === '{') {
      const closeIdx = rawText.indexOf('}', cursor + 2);
      if (closeIdx > cursor + 2) {
        const candidateId = rawText.slice(cursor + 2, closeIdx).trim();
        if (isStructuredMentionId(candidateId)) {
          output += rawText.slice(cursor, closeIdx + 1);
          activeIds.push(candidateId);
          cursor = closeIdx + 1;
          continue;
        }
      }
    }

    if (rawText[cursor] === '@') {
      let matchedLabel: string | null = null;
      for (const label of sortedLabels) {
        if (
          rawText.startsWith(label, cursor + 1)
          && isValidMentionBoundaryChar(rawText[cursor + 1 + label.length])
        ) {
          matchedLabel = label;
          break;
        }
      }

      if (matchedLabel !== null) {
        const queue = queuesByLabel.get(matchedLabel);
        let chosen: SelectedComposerMention | undefined;
        if (queue && queue.length > 0) {
          chosen = queue.shift();
          if (chosen) lastConsumedByLabel.set(matchedLabel, chosen);
        } else if ((uniqueIdsByLabel.get(matchedLabel)?.size ?? 0) === 1) {
          // Same single person typed twice manually: safe to reuse their unique ID.
          chosen = lastConsumedByLabel.get(matchedLabel);
        }

        if (chosen && isStructuredMentionId(chosen.id)) {
          output += formatStructuredMentionToken(chosen.id, chosen.displayName);
          activeIds.push(chosen.id);
          cursor += 1 + matchedLabel.length;
          continue;
        }
      }
    }

    output += rawText[cursor];
    cursor += 1;
  }

  return {
    content: output,
    mentionIds: Array.from(new Set(activeIds)),
  };
}

/**
 * Prunes `draftMentions` whenever the user edits or deletes text so deleted `@name` entries
 * (including same-name agents from another node) are dropped immediately and never wake stale targets.
 */
export function pruneStaleMentions(
  nextText: string,
  currentMentions: readonly SelectedComposerMention[],
): SelectedComposerMention[] {
  if (currentMentions.length === 0) return [];
  if (!nextText.includes('@')) return [];

  const sortedLabels = Array.from(
    new Set(currentMentions.map((m) => m.displayName.trim()).filter(Boolean)),
  ).sort((a, b) => b.length - a.length);

  const labelCounts = new Map<string, number>();
  const explicitTokenCounts = new Map<string, number>();
  let cursor = 0;

  while (cursor < nextText.length) {
    if (nextText[cursor] === '@' && nextText[cursor + 1] === '{') {
      const closeIdx = nextText.indexOf('}', cursor + 2);
      if (closeIdx > cursor + 2) {
        const candidateId = nextText.slice(cursor + 2, closeIdx).trim();
        if (isStructuredMentionId(candidateId)) {
          explicitTokenCounts.set(candidateId, (explicitTokenCounts.get(candidateId) ?? 0) + 1);
          cursor = closeIdx + 1;
          continue;
        }
      }
    }

    if (nextText[cursor] === '@') {
      let matchedLabel: string | null = null;
      for (const label of sortedLabels) {
        if (
          nextText.startsWith(label, cursor + 1)
          && isValidMentionBoundaryChar(nextText[cursor + 1 + label.length])
        ) {
          matchedLabel = label;
          break;
        }
      }
      if (matchedLabel !== null) {
        labelCounts.set(matchedLabel, (labelCounts.get(matchedLabel) ?? 0) + 1);
        cursor += 1 + matchedLabel.length;
        continue;
      }
    }

    cursor += 1;
  }

  const remainingByLabel = new Map(labelCounts);
  const remainingById = new Map(explicitTokenCounts);
  const kept: SelectedComposerMention[] = [];

  for (const entry of currentMentions) {
    const idCount = remainingById.get(entry.id) ?? 0;
    if (idCount > 0) {
      remainingById.set(entry.id, idCount - 1);
      kept.push(entry);
      continue;
    }
    const label = entry.displayName.trim();
    const count = remainingByLabel.get(label) ?? 0;
    if (count > 0) {
      remainingByLabel.set(label, count - 1);
      kept.push(entry);
    }
  }

  return kept;
}

function areMentionListsEqual(
  a: readonly SelectedComposerMention[],
  b: readonly SelectedComposerMention[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].displayName !== b[i].displayName) return false;
  }
  return true;
}

/**
 * Pure mobile IM composer matching the V3 mockup and spec red lines:
 * - Left: ONLY 1 borderless image picker button (no separate `@` button)
 * - Center: >=16px (`text-base`) auto-growing textarea (max 5 lines), Enter = newline
 * - Right: dynamic circular blue `↑` send button shown ONLY when text or image is ready
 * - Floating `@` mention picker directly above the composer with synchronous iOS focus & ordered structured mentions
 */
export const MobileComposer = memo(
  forwardRef<MobileComposerHandle, MobileComposerProps>(function MobileComposer(
    {
      channel,
      isGroupChannel,
      members,
      unassignedTasks,
      memberNodes,
      agentAvatarIndex,
      isSending,
      readOnlyReason = null,
      draftText,
      draftMentions,
      pendingImages,
      replyQuote,
      onDraftTextChange,
      onDraftMentionsChange,
      onPendingImagesChange,
      onClearReplyQuote,
      onMentionPickerOpenChange,
      onSend,
    },
    ref,
  ) {
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const draftTextRef = useRef(draftText);
    const draftMentionsRef = useRef(draftMentions);

    // Tracks latest caret offset for active `@query` detection.
    const [caretPos, setCaretPos] = useState<number>(draftText.length);
    // Stores the dismissed `@query` signature so manual close stays closed until user edits again.
    const [mentionPickerDismissedAt, setMentionPickerDismissedAt] = useState<string | null>(null);
    // Transient inline image upload validation/network error message.
    const [uploadError, setUploadError] = useState<string | null>(null);

    const isReadOnly = readOnlyReason !== null;

    useEffect(() => {
      draftTextRef.current = draftText;
      draftMentionsRef.current = draftMentions;
    }, [draftMentions, draftText]);

    // Auto-grow textarea height smoothly up to 5 lines, then scroll internally.
    const syncTextareaHeight = useCallback(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = 'auto';
      const nextHeight = Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX);
      el.style.height = `${Math.max(40, nextHeight)}px`;
    }, []);

    useEffect(() => {
      syncTextareaHeight();
    }, [draftText, syncTextareaHeight]);

    const mentionCandidates = useMemo(() => {
      if (!isGroupChannel || isReadOnly) return [];
      return buildMentionCandidates({
        activeChannel: channel,
        members: [...members],
        unassignedTasks: [...unassignedTasks],
        nodes: memberNodes,
        agentAvatarIndex: agentAvatarIndex ?? undefined,
      });
    }, [
      agentAvatarIndex,
      channel,
      isGroupChannel,
      isReadOnly,
      memberNodes,
      members,
      unassignedTasks,
    ]);

    const activeMentionQuery = useMemo(() => {
      if (!isGroupChannel || isReadOnly) return null;
      const found = findActiveMentionQuery(draftText, caretPos);
      if (!found) return null;
      const signature = `${found.start}:${found.query}`;
      if (mentionPickerDismissedAt === signature) return null;
      return found;
    }, [caretPos, draftText, isGroupChannel, isReadOnly, mentionPickerDismissedAt]);

    const filteredMentionCandidates = useMemo(() => {
      if (!activeMentionQuery) return [];
      return filterMentionCandidates(mentionCandidates, activeMentionQuery.query);
    }, [activeMentionQuery, mentionCandidates]);

    const isMentionPickerVisible = Boolean(
      activeMentionQuery && filteredMentionCandidates.length > 0,
    );

    useEffect(() => {
      onMentionPickerOpenChange?.(isMentionPickerVisible);
    }, [isMentionPickerVisible, onMentionPickerOpenChange]);

    const dismissMentionPicker = useCallback(() => {
      if (activeMentionQuery) {
        setMentionPickerDismissedAt(`${activeMentionQuery.start}:${activeMentionQuery.query}`);
      }
    }, [activeMentionQuery]);

    // Imperative handle keeps `@TA` focus strictly synchronous inside the user's tap gesture (iOS Safari).
    useImperativeHandle(
      ref,
      () => ({
        insertMentionTarget(target: MobileMessageMentionTarget) {
          if (isReadOnly || !isStructuredMentionId(target.id)) return;
          const currentText = draftTextRef.current;
          const currentMentions = draftMentionsRef.current;
          const prefix =
            currentText.length > 0 && !/\s$/.test(currentText) ? `${currentText} ` : currentText;
          const nextText = `${prefix}@${target.displayName} `;
          const nextMentions: SelectedComposerMention[] = [
            ...currentMentions,
            {
              id: target.id,
              displayName: target.displayName,
              nodeTag: null,
              avatarPokemonId: target.avatarPokemonId ?? null,
              nodeId: target.nodeId,
              taskId: target.taskId,
              sessionId: target.sessionId ?? null,
              isOwner: target.isOwner,
            },
          ];

          draftTextRef.current = nextText;
          draftMentionsRef.current = nextMentions;
          onDraftTextChange(nextText);
          onDraftMentionsChange(nextMentions);
          setCaretPos(nextText.length);
          setMentionPickerDismissedAt(null);

          // Synchronous `.focus()` in the tap handler stack keeps iOS Safari soft keyboard open.
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(nextText.length, nextText.length);
          }
        },
        dismissMentionPicker,
        focus() {
          textareaRef.current?.focus();
        },
      }),
      [dismissMentionPicker, isReadOnly, onDraftMentionsChange, onDraftTextChange],
    );

    const handleSelectMentionCandidate = useCallback(
      (candidate: (typeof filteredMentionCandidates)[number]) => {
        if (candidate.disabled || !activeMentionQuery) return;
        const before = draftText.slice(0, activeMentionQuery.start);
        const after = draftText.slice(activeMentionQuery.end);
        const inserted = `@${candidate.displayName} `;
        const nextText = `${before}${inserted}${after}`;
        const nextCaret = before.length + inserted.length;

        // Append in selection order (preserving cross-node same-name targets distinctly).
        const nextMentions: SelectedComposerMention[] = [
          ...pruneStaleMentions(`${before}${after}`, draftMentions),
          {
            id: candidate.mentionTarget,
            displayName: candidate.displayName,
            nodeTag: candidate.nodeTag,
            avatarPokemonId: candidate.avatarPokemonId ?? null,
            nodeId: candidate.nodeId,
            taskId: candidate.taskId,
            sessionId: candidate.sessionId,
            isOwner: candidate.isOwner,
            isAll: candidate.isAll,
          },
        ];

        draftTextRef.current = nextText;
        draftMentionsRef.current = nextMentions;
        onDraftTextChange(nextText);
        onDraftMentionsChange(nextMentions);
        setCaretPos(nextCaret);
        setMentionPickerDismissedAt(null);

        // Synchronous `.focus()` inside the click handler stack prevents iOS Safari from dismissing the keyboard.
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      },
      [activeMentionQuery, draftMentions, draftText, onDraftMentionsChange, onDraftTextChange],
    );

    const uploadImageFiles = useCallback(
      async (files: File[]) => {
        if (isReadOnly || files.length === 0) return;
        setUploadError(null);

        const remaining = CHAT_IMAGE_MAX_COUNT - pendingImages.length;
        if (remaining <= 0) {
          setUploadError(`单条消息最多附带 ${CHAT_IMAGE_MAX_COUNT} 张图片`);
          return;
        }

        const accepted = files.slice(0, remaining);
        const oversized = accepted.find((file) => file.size > CHAT_IMAGE_MAX_BYTES);
        if (oversized) {
          setUploadError(`图片 ${oversized.name || '文件'} 超过 15MB 限制`);
          return;
        }

        const staged: PendingChatImage[] = accepted.map((file, index) => ({
          id: `m-img-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
          name: file.name || `photo-${index + 1}.png`,
          previewUrl: typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : '',
          status: 'uploading',
        }));

        onPendingImagesChange((prev) => [...prev, ...staged]);

        try {
          const formData = new FormData();
          accepted.forEach((file) => formData.append('images', file));
          const response = await api.assets.uploadImages(formData);
          const payload = await response.json().catch(() => null);
          if (!response.ok) {
            throw new Error(readApiErrorMessage(payload) || '图片上传失败，请重试');
          }
          const uploaded =
            payload && typeof payload === 'object' && 'images' in payload
              ? (payload as { images?: Array<{ path?: string }> }).images
              : null;
          if (
            !Array.isArray(uploaded)
            || uploaded.length !== accepted.length
            || uploaded.some((item) => !item || typeof item.path !== 'string' || !item.path.trim())
          ) {
            throw new Error('图片上传返回路径不完整');
          }

          const pathById = new Map<string, string>();
          staged.forEach((entry, idx) => {
            pathById.set(entry.id, uploaded[idx].path!.trim());
          });

          onPendingImagesChange((prev) =>
            prev.map((entry) => {
              const uploadedPath = pathById.get(entry.id);
              if (!uploadedPath) return entry;
              return { ...entry, status: 'ready', uploadedPath };
            }),
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : '图片上传失败，请重试';
          setUploadError(message);
          const failedIds = new Set(staged.map((entry) => entry.id));
          onPendingImagesChange((prev) =>
            prev.map((entry) =>
              failedIds.has(entry.id)
                ? { ...entry, status: 'error', errorMessage: message }
                : entry,
            ),
          );
        }
      },
      [isReadOnly, onPendingImagesChange, pendingImages.length],
    );

    const handleFileInputChange = useCallback(
      (event: ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = '';
        if (files.length > 0) {
          void uploadImageFiles(files);
        }
      },
      [uploadImageFiles],
    );

    const handlePaste = useCallback(
      (event: ClipboardEvent<HTMLTextAreaElement>) => {
        if (isReadOnly) return;
        const imageFiles = Array.from(event.clipboardData?.files ?? []).filter((file) =>
          file.type.startsWith('image/'),
        );
        if (imageFiles.length > 0) {
          event.preventDefault();
          void uploadImageFiles(imageFiles);
        }
      },
      [isReadOnly, uploadImageFiles],
    );

    const handleRemoveImage = useCallback(
      (id: string) => {
        const target = pendingImages.find((img) => img.id === id);
        if (target?.previewUrl && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(target.previewUrl);
        }
        onPendingImagesChange((prev) => prev.filter((img) => img.id !== id));
        setUploadError(null);
      },
      [onPendingImagesChange, pendingImages],
    );

    const readyImages = useMemo(
      () => pendingImages.filter((item) => item.status === 'ready' && Boolean(item.uploadedPath)),
      [pendingImages],
    );
    const hasUploadingImages = useMemo(
      () => pendingImages.some((item) => item.status === 'uploading'),
      [pendingImages],
    );

    const hasSendableContent = draftText.trim().length > 0 || readyImages.length > 0;
    const canSubmit = !isReadOnly && !isSending && !hasUploadingImages && hasSendableContent;

    const handleSubmit = useCallback(async () => {
      if (!canSubmit) return;
      setUploadError(null);

      const trimmed = draftText.trim();
      const { content: encodedBody, mentionIds } = encodeStructuredMentionsInText(
        trimmed,
        draftMentions,
      );
      const baseContent = encodedBody || '[图片]';
      const finalContent = replyQuote
        ? `${formatQuotedReplyPrefix(replyQuote)}${baseContent}`
        : baseContent;
      const artifacts = readyImages.map((img) => img.uploadedPath!);

      const ok = await onSend({
        content: finalContent,
        mentions: mentionIds,
        ...(artifacts.length > 0 ? { artifacts } : {}),
      });

      if (ok) {
        setCaretPos(0);
        setMentionPickerDismissedAt(null);
      }
    }, [canSubmit, draftMentions, draftText, onSend, readyImages, replyQuote]);

    if (isReadOnly) {
      const readOnlyLabel =
        readOnlyReason === 'oversight'
          ? '员工协作旁观 · 仅支持查看'
          : readOnlyReason === 'archived'
            ? '已归档项目群 · 仅支持查看历史消息'
            : '所属节点当前离线 · 暂无法发送消息';
      return (
        <div
          data-testid="mobile-composer-readonly"
          className="shrink-0 bg-[#F4F5F7] px-4 pt-2 dark:bg-[#0D0F14]"
          style={{ paddingBottom: 'var(--friday-mobile-safe-bottom, max(10px, env(safe-area-inset-bottom)))' }}
        >
          <div className="flex min-h-[42px] items-center justify-center rounded-2xl bg-[#ECEFF4] px-4 text-[13px] text-[#7C8598] dark:bg-[#171B24]">
            {readOnlyLabel}
          </div>
        </div>
      );
    }

    return (
      <div
        data-testid="mobile-composer"
        className="relative shrink-0 bg-[#F4F5F7] px-3 pt-2 dark:bg-[#0D0F14]"
        style={{ paddingBottom: 'var(--friday-mobile-safe-bottom, max(10px, env(safe-area-inset-bottom)))' }}
      >
        {/* Floating structured `@` mention picker right above the composer */}
        {isMentionPickerVisible && (
          <div
            role="listbox"
            aria-label="选择要 @ 的成员"
            data-testid="mobile-mention-picker"
            className="absolute inset-x-2.5 bottom-full z-30 mb-1.5 max-h-[min(220px,38vh)] overflow-y-auto rounded-2xl bg-[#FFFFFF] p-1.5 shadow-xl dark:bg-[#171B24]"
          >
            <div className="flex items-center justify-between px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-[#7C8598]">
              <span>提及成员</span>
              <button
                type="button"
                onClick={dismissMentionPicker}
                aria-label="关闭提及列表"
                className="rounded-full p-1 text-[#7C8598] active:bg-black/5 dark:active:bg-white/10"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {filteredMentionCandidates.map((candidate) => (
              <button
                key={candidate.key}
                type="button"
                role="option"
                disabled={candidate.disabled}
                data-testid={`mobile-mention-option-${candidate.mentionTarget}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => handleSelectMentionCandidate(candidate)}
                className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition-colors active:bg-black/[0.05] disabled:opacity-45 dark:active:bg-white/[0.06]"
              >
                {candidate.isAll ? (
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#2563EB]/15 text-[#2563EB]">
                    <Users className="h-4 w-4" />
                  </span>
                ) : (
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[#ECEFF4] dark:bg-[#1D222E]">
                    <PokemonAvatar
                      taskId={candidate.isOwner ? COORDINATOR_TASK_ID : candidate.taskId}
                      nodeId={candidate.nodeId}
                      sessionId={candidate.sessionId}
                      avatarPokemonId={candidate.avatarPokemonId}
                      label={candidate.displayName}
                      size="md"
                    />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[14px] font-medium text-[#111827] dark:text-[#E5E7EB]">
                      {candidate.displayName}
                    </span>
                    {candidate.nodeTag && (
                      <span className="shrink-0 text-[11px] text-[#7C8598]">
                        {candidate.nodeTag}
                      </span>
                    )}
                  </div>
                  {candidate.isNodeOffline && (
                    <div className="truncate text-[11px] text-[#7C8598]">离线 · 暂无法唤醒</div>
                  )}
                </div>
              </button>
            ))}
          </div>
        )}

        {/* Reply quote preview strip */}
        {replyQuote && (
          <div
            data-testid="mobile-composer-quote"
            className="mb-1.5 flex items-center gap-2 rounded-xl bg-[#ECEFF4] px-3 py-1.5 text-[12px] text-[#4B5563] dark:bg-[#171B24] dark:text-[#9CA3AF]"
          >
            <span className="min-w-0 flex-1 truncate">
              回复 <span className="font-medium text-[#111827] dark:text-[#E5E7EB]">{replyQuote.senderName}</span>：{replyQuote.excerpt}
            </span>
            <button
              type="button"
              data-testid="mobile-composer-quote-clear"
              aria-label="取消引用"
              onClick={onClearReplyQuote}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[#7C8598] active:bg-black/10 dark:active:bg-white/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Staged image thumbnails strip */}
        {pendingImages.length > 0 && (
          <div
            data-testid="mobile-composer-images"
            className="mb-1.5 flex items-center gap-2 overflow-x-auto pb-0.5"
          >
            {pendingImages.map((img) => (
              <div
                key={img.id}
                className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-[#ECEFF4] dark:bg-[#171B24]"
              >
                {img.previewUrl ? (
                  <img src={img.previewUrl} alt={img.name} className="h-full w-full object-cover" />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-[#7C8598]">
                    <ImageIcon className="h-5 w-5" />
                  </div>
                )}
                {img.status === 'uploading' && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/45 text-white">
                    <Loader2 className="h-4 w-4 animate-spin" />
                  </div>
                )}
                {img.status === 'error' && (
                  <div className="absolute inset-0 flex items-center justify-center bg-red-500/70 px-1 text-center text-[10px] font-medium text-white">
                    失败
                  </div>
                )}
                <button
                  type="button"
                  aria-label={`移除图片 ${img.name}`}
                  onClick={() => handleRemoveImage(img.id)}
                  className="absolute right-0.5 top-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/65 text-white"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {uploadError && (
          <div className="mb-1.5 px-2 text-[12px] text-red-500 dark:text-red-400">
            {uploadError}
          </div>
        )}

        {/* Main input row: [Auto-grow textarea >=16px] [Image] [Dynamic ↑] */}
        <div data-testid="mobile-composer-row" className="flex items-end gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            onChange={handleFileInputChange}
            className="hidden"
            data-testid="mobile-composer-file-input"
          />

          <div className="flex min-h-[42px] min-w-0 flex-1 items-center rounded-[22px] bg-[#FFFFFF] px-3.5 py-1 dark:bg-[#1D222E]">
            <textarea
              ref={textareaRef}
              data-testid="mobile-composer-input"
              rows={1}
              value={draftText}
              placeholder="发消息"
              onChange={(event) => {
                const nextVal = event.target.value;
                onDraftTextChange(nextVal);
                if (draftMentions.length > 0) {
                  const pruned = pruneStaleMentions(nextVal, draftMentions);
                  if (!areMentionListsEqual(pruned, draftMentions)) {
                    onDraftMentionsChange(pruned);
                  }
                }
                setCaretPos(event.target.selectionStart ?? nextVal.length);
                setMentionPickerDismissedAt(null);
              }}
              onClick={(event) => {
                setCaretPos(event.currentTarget.selectionStart ?? draftText.length);
              }}
              onKeyUp={(event) => {
                setCaretPos(event.currentTarget.selectionStart ?? draftText.length);
              }}
              onPaste={handlePaste}
              className="max-h-[122px] min-h-[34px] w-full resize-none bg-transparent py-1.5 text-[16px] leading-[22px] text-[#111827] placeholder:text-[16px] placeholder:text-[#8E96A4] focus:outline-none dark:text-[#F3F4F6] dark:placeholder:text-[#6B7280]"
            />
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              data-testid="mobile-composer-image-btn"
              aria-label="选择图片"
              onClick={() => fileInputRef.current?.click()}
              className="flex h-11 w-10 shrink-0 items-center justify-center rounded-full text-[#6B7280] transition-colors active:bg-black/[0.06] dark:text-[#9CA3AF] dark:active:bg-white/[0.08]"
            >
              <ImageIcon className="h-[22px] w-[22px]" />
            </button>

            {(hasSendableContent || isSending || hasUploadingImages) && (
              <button
                type="button"
                data-testid="mobile-composer-send-btn"
                aria-label="发送消息"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                className="flex h-11 w-10 shrink-0 items-center justify-center focus:outline-none disabled:opacity-50"
              >
                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[#2563EB] text-white shadow-sm transition-transform active:scale-95">
                  {isSending || hasUploadingImages ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowUp className="h-5 w-5 stroke-[2.5]" />
                  )}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }),
);
