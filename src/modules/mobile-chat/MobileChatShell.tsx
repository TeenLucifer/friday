import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ComponentType } from 'react';

import { useGroupChat } from '@/modules/group-chat';
import { useMobileNavStack } from '@/modules/mobile-chat/hooks/useMobileNavStack';
import { useMobileViewportLock } from '@/modules/mobile-chat/hooks/useMobileViewportLock';
import { MobileChannelListView } from '@/modules/mobile-chat/MobileChannelListView';
import { MobileNewDmDrawer } from '@/modules/mobile-chat/MobileNewDmDrawer';
import { MobileObserverListView } from '@/modules/mobile-chat/MobileObserverListView';
import type { MobileFilePreviewTarget } from '@/shared/types';

type ShellConversationViewProps = {
  channelId: string;
  highlightMsgUid?: string;
  onBack: () => void;
  onOpenInfo: (channelId: string) => void;
  onOpenFile: (target: MobileFilePreviewTarget) => void;
  onStartDmChannel?: (channelId: string) => void;
  registerOverlayDismiss?: (dismiss: (() => void) | null) => void;
};

type ShellChatInfoViewProps = {
  channelId: string;
  onBack: () => void;
  onOpenSearch: (channelId: string) => void;
  onOpenFile: (target: MobileFilePreviewTarget) => void;
  onStartDmChannel: (channelId: string) => void;
};

type ShellChatSearchViewProps = {
  channelId?: string;
  onBack: () => void;
  onSelectHit: (channelId: string, msgUid?: string) => void;
  registerOverlayDismiss?: (dismiss: (() => void) | null) => void;
};

type ShellFilePreviewViewProps = {
  filePath: string;
  nodeId: string;
  title: string;
  onBack: () => void;
};

function resolveComponentExport<P>(
  mod: Record<string, unknown>,
  namedKey: string,
): { default: ComponentType<P> } {
  const candidate = (mod[namedKey] ?? mod.default) as ComponentType<P> | undefined;
  if (!candidate) {
    throw new Error(`Missing component export "${namedKey}"`);
  }
  return { default: candidate };
}

const LazyMobileConversationView = lazy(async () => {
  const mod = (await import('@/modules/mobile-chat/MobileConversationView')) as Record<string, unknown>;
  return resolveComponentExport<ShellConversationViewProps>(mod, 'MobileConversationView');
});

const LazyMobileChatInfoView = lazy(async () => {
  const mod = (await import('@/modules/mobile-chat/MobileChatInfoView')) as Record<string, unknown>;
  return resolveComponentExport<ShellChatInfoViewProps>(mod, 'MobileChatInfoView');
});

const LazyMobileChatSearchView = lazy(async () => {
  const mod = (await import('@/modules/mobile-chat/MobileChatSearchView')) as Record<string, unknown>;
  return resolveComponentExport<ShellChatSearchViewProps>(mod, 'MobileChatSearchView');
});

const LazyMobileFilePreviewView = lazy(async () => {
  const mod = (await import('@/modules/mobile-chat/MobileFilePreviewView')) as Record<string, unknown>;
  return resolveComponentExport<ShellFilePreviewViewProps>(mod, 'MobileFilePreviewView');
});

function MobileRouteFallback() {
  return (
    <div
      data-testid="mobile-route-loading"
      className="flex h-full w-full items-center justify-center bg-[#F4F5F7] text-sm text-muted-foreground dark:bg-[#0D0F14]"
    >
      加载中…
    </div>
  );
}

/**
 * Root shell rendered exclusively for `< 768px` mobile web & iOS PWA viewports.
 * Owns `visualViewport` lock, 6-view drill-down navigation stack (`pushState`/`popstate`),
 * persistent Screen 1 scroll retention, overlay-first Back interception, and the `vaul` new-DM sheet.
 */
export function MobileChatShell() {
  const { selectChannel, setPanelActive } = useGroupChat();
  const viewport = useMobileViewportLock();
  const nav = useMobileNavStack();
  // Controls visibility of the Screen 1 `+` New-DM bottom sheet.
  const [newDmOpen, setNewDmOpen] = useState(false);

  const {
    currentView,
    goBack,
    push,
    registerOverlayDismiss,
    pushOverlaySentinel,
    consumeOverlaySentinel,
    stack,
  } = nav;

  // Track active child-view overlays (lightbox / long-press capsule / @ mention popover) so Back closes them first.
  const chatOverlayDismissRef = useRef<(() => void) | null>(null);
  const searchOverlayDismissRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return registerOverlayDismiss(() => {
      if (chatOverlayDismissRef.current) {
        const dismiss = chatOverlayDismissRef.current;
        chatOverlayDismissRef.current = null;
        dismiss();
        return true;
      }
      if (searchOverlayDismissRef.current) {
        const dismiss = searchOverlayDismissRef.current;
        searchOverlayDismissRef.current = null;
        dismiss();
        return true;
      }
      return false;
    });
  }, [registerOverlayDismiss]);

  // Clear stale child overlay dismissers whenever navigating away from their owning view.
  useEffect(() => {
    if (currentView.kind !== 'chat') {
      chatOverlayDismissRef.current = null;
    }
    if (currentView.kind !== 'search') {
      searchOverlayDismissRef.current = null;
    }
  }, [currentView.kind]);

  const handleRegisterChatOverlayDismiss = useCallback((dismiss: (() => void) | null) => {
    chatOverlayDismissRef.current = dismiss;
  }, []);

  const handleRegisterSearchOverlayDismiss = useCallback((dismiss: (() => void) | null) => {
    searchOverlayDismissRef.current = dismiss;
  }, []);

  // Register open New-DM drawer with the nav stack; push a temporary history sentinel when opened at depth 0.
  const isAtRootDepth = stack.length <= 1;
  useEffect(() => {
    if (!newDmOpen) return undefined;
    const usesSentinel = isAtRootDepth;
    if (usesSentinel) {
      pushOverlaySentinel('new-dm');
    }
    return registerOverlayDismiss(
      () => {
        setNewDmOpen(false);
        return true;
      },
      { hasHistorySentinel: usesSentinel },
    );
  }, [isAtRootDepth, newDmOpen, pushOverlaySentinel, registerOverlayDismiss]);

  const handleNewDmOpenChange = useCallback(
    (nextOpen: boolean) => {
      setNewDmOpen(nextOpen);
      if (!nextOpen) {
        // Consume depth-0 history sentinel cleanly when closed by backdrop/swipe rather than hardware Back.
        consumeOverlaySentinel('back');
      }
    },
    [consumeOverlaySentinel],
  );

  // Keep GroupChatContext active-channel & read-clearing state synced with the top mobile view.
  useEffect(() => {
    if (currentView.kind === 'chat') {
      selectChannel(currentView.channelId);
      setPanelActive(true);
      return;
    }
    setPanelActive(false);
  }, [currentView, selectChannel, setPanelActive]);

  useEffect(
    () => () => {
      setPanelActive(false);
    },
    [setPanelActive],
  );

  const handleSelectChannel = useCallback(
    (channelId: string) => {
      push({ kind: 'chat', channelId });
    },
    [push],
  );

  const handleOpenGlobalSearch = useCallback(() => {
    push({ kind: 'search' });
  }, [push]);

  const handleOpenChannelSearch = useCallback(
    (channelId: string) => {
      push({ kind: 'search', channelId });
    },
    [push],
  );

  const handleOpenObserverList = useCallback(() => {
    push({ kind: 'observer-list' });
  }, [push]);

  const handleOpenInfo = useCallback(
    (channelId: string) => {
      push({ kind: 'info', channelId });
    },
    [push],
  );

  const handleOpenFile = useCallback(
    (target: MobileFilePreviewTarget) => {
      push({
        kind: 'file-preview',
        filePath: target.filePath,
        nodeId: target.nodeId,
        title: target.title,
        channelId: target.channelId,
      });
    },
    [push],
  );

  const handleSelectSearchHit = useCallback(
    (channelId: string, msgUid?: string) => {
      push({
        kind: 'chat',
        channelId,
        ...(msgUid ? { highlightMsgUid: msgUid } : {}),
      });
    },
    [push],
  );

  const handleStartDmChannel = useCallback(
    (channelId: string) => {
      push({ kind: 'chat', channelId });
    },
    [push],
  );

  const handleStartedDmFromDrawer = useCallback(
    (channelId: string) => {
      // Reuse the depth-0 drawer history sentinel slot in-place so the new DM occupies depth 1 cleanly.
      const reusedSentinel = consumeOverlaySentinel('reuse');
      setNewDmOpen(false);
      push({ kind: 'chat', channelId }, { replaceCurrentHistory: reusedSentinel });
    },
    [consumeOverlaySentinel, push],
  );

  const isListVisible = currentView.kind === 'list';

  return (
    <main
      data-testid="mobile-chat-shell"
      data-route-kind={currentView.kind}
      data-keyboard-open={viewport.keyboardOpen ? 'true' : 'false'}
      data-standalone-pwa={viewport.isStandalonePwa ? 'true' : 'false'}
      style={viewport.containerStyle}
      className="flex flex-col overflow-hidden bg-[#F4F5F7] text-foreground dark:bg-[#0D0F14]"
    >
      {/* Keep Screen 1 mounted (hidden on drill-down) to preserve exact list scrollTop. */}
      <MobileChannelListView
        visible={isListVisible}
        listScrollTopRef={nav.listScrollTopRef}
        onSelectChannel={handleSelectChannel}
        onOpenSearch={handleOpenGlobalSearch}
        onOpenNewDm={() => setNewDmOpen(true)}
        onOpenObserverList={handleOpenObserverList}
      />

      {currentView.kind === 'observer-list' && (
        <MobileObserverListView
          onBack={goBack}
          onSelectChannel={handleSelectChannel}
        />
      )}

      {currentView.kind === 'chat' && (
        <Suspense fallback={<MobileRouteFallback />}>
          <LazyMobileConversationView
            channelId={currentView.channelId}
            highlightMsgUid={currentView.highlightMsgUid}
            onBack={goBack}
            onOpenInfo={handleOpenInfo}
            onOpenFile={handleOpenFile}
            onStartDmChannel={handleStartDmChannel}
            registerOverlayDismiss={handleRegisterChatOverlayDismiss}
          />
        </Suspense>
      )}

      {currentView.kind === 'info' && (
        <Suspense fallback={<MobileRouteFallback />}>
          <LazyMobileChatInfoView
            channelId={currentView.channelId}
            onBack={goBack}
            onOpenSearch={handleOpenChannelSearch}
            onOpenFile={handleOpenFile}
            onStartDmChannel={handleStartDmChannel}
          />
        </Suspense>
      )}

      {currentView.kind === 'search' && (
        <Suspense fallback={<MobileRouteFallback />}>
          <LazyMobileChatSearchView
            channelId={currentView.channelId}
            onBack={goBack}
            onSelectHit={handleSelectSearchHit}
            registerOverlayDismiss={handleRegisterSearchOverlayDismiss}
          />
        </Suspense>
      )}

      {currentView.kind === 'file-preview' && (
        <Suspense fallback={<MobileRouteFallback />}>
          <LazyMobileFilePreviewView
            filePath={currentView.filePath}
            nodeId={currentView.nodeId}
            title={currentView.title}
            onBack={goBack}
          />
        </Suspense>
      )}

      <MobileNewDmDrawer
        open={newDmOpen}
        onOpenChange={handleNewDmOpenChange}
        onStartedDm={handleStartedDmFromDrawer}
      />
    </main>
  );
}

export default MobileChatShell;
