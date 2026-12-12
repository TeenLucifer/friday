import assert from 'node:assert/strict';
import { createRef } from 'react';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { EMPTY_AGENT_AVATAR_INDEX } from '@/modules/group-chat/agentAvatarIndex';
import {
  CHAT_IMAGE_MAX_BYTES,
  clearAssetImageUrlCache,
  extractImageFilesFromTransfer,
} from '@/modules/group-chat/chatImageAssets';
import { EMPTY_CHANNEL_DRAFT } from '@/modules/group-chat/context/GroupChatContext';
import { GroupChatComposer } from '@/modules/group-chat/GroupChatComposer';
import { GroupChatMessageCard } from '@/modules/group-chat/GroupChatMessageCard';
import type { GroupChatComposerEditorHandle } from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, GroupMessage } from '@/shared/types';

const mockAuthenticatedFetch = vi.fn();
const mockAssetImage = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    assets: {
      image: (...args: unknown[]) => mockAssetImage(...args),
    },
    sync: {
      getBlobUrl: (sha256: string) => `/api/sync/blobs/${encodeURIComponent(sha256)}`,
    },
    groupChat: {
      artifactImage: vi.fn(),
    },
  },
  authenticatedFetch: (...args: unknown[]) => mockAuthenticatedFetch(...args),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'peer-win',
    nodes: [
      { id: 'peer-win', name: 'Win-Node', displayName: 'Win-Node', status: 'online', isLocal: true, platform: 'win32' },
      { id: 'peer-mac', name: 'Mac-Node', displayName: 'Mac-Node', status: 'online', isLocal: false, platform: 'darwin' },
    ],
    onlineNodes: [],
    activeNodeId: 'peer-win',
    isLoading: false,
    isNodeOffline: () => false,
  }),
}));

vi.mock('@/modules/group-chat/tiptap/GroupChatTiptapEditor', () => ({
  GroupChatTiptapEditor: () => <div data-testid="mock-tiptap-editor" />,
}));

function makeFakeClipboardTransfer(items: Array<{ kind: string; type: string; file: File | null }>): DataTransfer {
  return {
    files: [] as unknown as FileList,
    items: items.map((entry) => ({
      kind: entry.kind,
      type: entry.type,
      getAsFile: () => entry.file,
    })) as unknown as DataTransferItemList,
  } as DataTransfer;
}

describe('v3.0.2 Track 3B (B40-F1/F2/F3): image upload cap, outer paste fallback, MIME fallback, and cross-node retry UI', () => {
  const originalCreateObjectURL = URL.createObjectURL;

  beforeEach(() => {
    setCurrentSelfPeerId('peer-win');
    clearAssetImageUrlCache();
    mockAuthenticatedFetch.mockReset();
    mockAssetImage.mockReset();
    URL.createObjectURL = vi.fn(() => 'blob:mock-synced-image');
  });

  afterEach(() => {
    cleanup();
    clearAssetImageUrlCache();
    URL.createObjectURL = originalCreateObjectURL;
  });

  test('B40-F1 & B40-F3: raises CHAT_IMAGE_MAX_BYTES to 15MB and accepts empty/octet-stream clipboardData.items by image extension', () => {
    assert.equal(CHAT_IMAGE_MAX_BYTES, 15 * 1024 * 1024);

    const emptyTypePng = new File([new Uint8Array([1, 2, 3])], 'mac-screenshot.png', { type: '' });
    const octetWebp = new File([new Uint8Array([4, 5, 6])], 'clip.webp', { type: 'application/octet-stream' });
    const textFile = new File(['hello'], 'notes.txt', { type: '' });
    const pdfFile = new File(['%PDF'], 'spec.pdf', { type: 'application/pdf' });
    const normalJpg = new File([new Uint8Array([7, 8])], 'photo.jpg', { type: 'image/jpeg' });

    const transfer = makeFakeClipboardTransfer([
      { kind: 'file', type: '', file: emptyTypePng },
      { kind: 'file', type: 'application/octet-stream', file: octetWebp },
      { kind: 'file', type: '', file: textFile },
      { kind: 'file', type: 'application/pdf', file: pdfFile },
      { kind: 'file', type: 'image/jpeg', file: normalJpg },
    ]);

    const extracted = extractImageFilesFromTransfer(transfer);
    assert.deepEqual(
      extracted.map((f) => [f.name, f.type]),
      [
        ['mac-screenshot.png', 'image/png'],
        ['clip.webp', 'image/webp'],
        ['photo.jpg', 'image/jpeg'],
      ],
    );

    // `transfer.files` branch also reconstructs canonical MIME for empty/octet-stream image files.
    const filesTransfer = {
      files: [emptyTypePng, octetWebp, textFile] as unknown as FileList,
      items: [] as unknown as DataTransferItemList,
    } as DataTransfer;
    assert.deepEqual(
      extractImageFilesFromTransfer(filesTransfer).map((f) => [f.name, f.type]),
      [
        ['mac-screenshot.png', 'image/png'],
        ['clip.webp', 'image/webp'],
      ],
    );
  });

  test('B40-F2: GroupChatComposer handles outer-card and window image paste without double-triggering or bypassing read-only', () => {
    const dmChannel: GroupChannelSummary = {
      id: 'dm:agent:peer-mac:eng-mac__user:global',
      kind: 'dm',
      title: 'Mac 员工',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'peer-win', label: '老板' },
        { key: 'agent:peer-mac:eng-mac', kind: 'session', nodeId: 'peer-mac', taskId: 'eng-mac', label: 'Mac 员工' },
      ],
      createdAt: '',
      updatedAt: '',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };

    const onPasteImages = vi.fn();
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'retina.png', { type: 'image/png' });
    const transfer = makeFakeClipboardTransfer([{ kind: 'file', type: 'image/png', file: pngFile }]);

    const baseProps = {
      activeChannel: dmChannel,
      channelDisplay: {
        title: 'Mac 员工',
        badge: null,
        avatarMode: 'single' as const,
        primaryAgent: dmChannel.participants[1]!,
        secondaryAgent: null,
        focusAgent: dmChannel.participants[1]!,
      },
      members: [],
      agentAvatarIndex: EMPTY_AGENT_AVATAR_INDEX,
      busyChannelByMember: new Map<string, string>(),
      busyStatus: null,
      isProjectGroup: false,
      isMainGroup: false,
      isTransparentAgentDm: false,
      errorBannerMessage: null,
      activeDraft: EMPTY_CHANNEL_DRAFT,
      pendingImages: [],
      isDraggingImages: false,
      isSending: false,
      canSendMessage: false,
      allMentionCandidates: [],
      mentionMenuOpen: false,
      visibleMentionCandidates: [],
      safeMentionIndex: 0,
      editorSyncVersion: 0,
      editorRef: createRef<GroupChatComposerEditorHandle>(),
      fileInputRef: createRef<HTMLInputElement>(),
      extractImageFiles: extractImageFilesFromTransfer,
      onDocChange: vi.fn(),
      onSuggestionStateChange: vi.fn(),
      onHighlightMention: vi.fn(),
      onSelectMention: vi.fn(),
      onPasteImages,
      onDropImages: vi.fn(),
      onComposerDragOver: vi.fn(),
      onComposerDragLeave: vi.fn(),
      onComposerDrop: vi.fn(),
      onFileInputChange: vi.fn(),
      onPreviewPendingImage: vi.fn(),
      onRemovePendingImage: vi.fn(),
      onTriggerAtMention: vi.fn(),
      onSend: vi.fn(),
    };

    const { rerender } = render(
      <div>
        <input data-testid="unrelated-search-input" />
        <GroupChatComposer {...baseProps} />
      </div>,
    );

    const card = screen.getByTestId('group-chat-composer-card');

    // 1. Pasting directly on outer composer card triggers onPasteImages once.
    const cardEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(cardEvent, 'clipboardData', { value: transfer });
    card.dispatchEvent(cardEvent);
    assert.equal(cardEvent.defaultPrevented, true);
    assert.equal(onPasteImages.mock.calls.length, 1);

    // 2. Already-handled paste event (defaultPrevented = true, e.g. from Tiptap) is NOT double-triggered.
    const handledEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(handledEvent, 'clipboardData', { value: transfer });
    handledEvent.preventDefault();
    card.dispatchEvent(handledEvent);
    assert.equal(onPasteImages.mock.calls.length, 1);

    // 3. Window-level paste right after clicking channel sidebar (focus on document.body) triggers onPasteImages.
    const bodyEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(bodyEvent, 'clipboardData', { value: transfer });
    document.body.dispatchEvent(bodyEvent);
    assert.equal(bodyEvent.defaultPrevented, true);
    assert.equal(onPasteImages.mock.calls.length, 2);

    // 4. Pasting inside an unrelated <input> is NOT intercepted.
    const inputEl = screen.getByTestId('unrelated-search-input');
    const inputEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(inputEvent, 'clipboardData', { value: transfer });
    inputEl.dispatchEvent(inputEvent);
    assert.equal(onPasteImages.mock.calls.length, 2);

    // 5. Read-only mode ignores both composer card and window paste events.
    rerender(
      <div>
        <input data-testid="unrelated-search-input" />
        <GroupChatComposer {...baseProps} isReadOnly />
      </div>,
    );
    const roCardEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(roCardEvent, 'clipboardData', { value: transfer });
    screen.getByTestId('group-chat-composer-card').dispatchEvent(roCardEvent);
    assert.equal(onPasteImages.mock.calls.length, 2);
  });

  test('B40-F3: cross-node image shows syncing/retry button instead of broken source-path button and reloads cleanly on click', async () => {
    const onOpenArtifact = vi.fn();
    mockAuthenticatedFetch
      .mockResolvedValueOnce(new Response('not ready', { status: 404 }))
      .mockResolvedValueOnce(new Response(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), { status: 200 }));

    const remoteImgMsg: GroupMessage = {
      msgUid: 'msg-b40-remote-img',
      sortKey: '1797040000000_0000_peer-mac:abc:0001',
      channelId: 'dm:agent:peer-win:eng-win__user:global',
      senderType: 'user',
      senderName: '黄皮耗子',
      nodeId: 'peer-mac',
      nodeName: 'Mac-Node',
      taskId: null,
      taskTitle: null,
      sessionId: null,
      provider: null,
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '[图片]',
      artifacts: ['/Users/macuser/.friday/assets/179704-mac-shot.png'],
      attachments: [
        {
          kind: 'image',
          nodeId: 'peer-mac',
          filename: '179704-mac-shot.png',
          name: 'mac-shot.png',
          url: '/api/sync/blobs/deadbeef00112233',
          sha256: 'deadbeef00112233',
          blobUrl: '/api/sync/blobs/deadbeef00112233',
          originalPath: '/Users/macuser/.friday/assets/179704-mac-shot.png',
        },
      ],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-12T02:00:00.000Z',
    };

    render(
      <GroupChatMessageCard
        message={remoteImgMsg}
        onOpenArtifact={onOpenArtifact}
        onFocusTask={vi.fn()}
      />,
    );

    // Initial 404 shows retry button ("图片同步中 · 点击重试") instead of broken "在工作区打开 /Users/..."
    // and never calls local `/api/assets/images/...` for a remote-origin attachment.
    const retryBtn = await screen.findByTestId('group-chat-image-retry');
    assert.ok(retryBtn.textContent?.includes('图片同步中'));
    assert.ok(retryBtn.textContent?.includes('点击重试'));
    assert.equal(retryBtn.getAttribute('title')?.includes('/Users/macuser'), false);
    assert.equal(mockAssetImage.mock.calls.length, 0);

    // Clicking retry re-fetches /api/sync/blobs/<sha256> and renders the thumbnail cleanly on 200.
    fireEvent.click(retryBtn);
    const thumb = await screen.findByTestId('group-chat-image-thumb');
    await waitFor(() => {
      assert.equal(thumb.querySelector('img')?.getAttribute('src'), 'blob:mock-synced-image');
    });
    assert.equal(mockAuthenticatedFetch.mock.calls.length, 2);
    assert.equal(onOpenArtifact.mock.calls.length, 0);
  });
});
