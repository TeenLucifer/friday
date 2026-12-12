import { lazy, memo, Suspense } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

import { AgentsProvider } from '@/modules/agents';
import { GroupChatProvider } from '@/modules/group-chat';
import { MobileChatShell } from '@/modules/mobile-chat';
import { NodesProvider } from '@/modules/nodes';
import { ProjectsStateProvider } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useVisualViewportKeyboardOffset } from '@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset';
import {
  SessionProtectionProvider,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';

/** Desktop workspace shell is lazy-loaded so `<768px` mobile web/PWA never downloads Dockview/Xterm/Monaco/CodeMirror. */
const LazyProjectWorkspaceShell = lazy(() => import('@/modules/project-workspace/ProjectWorkspaceShell'));

const MemoizedProjectWorkspaceRouteContent = memo(ProjectWorkspaceRouteContent);

/** This module's only public export: rendered by App for the "/" and "/session/:sessionId" routes. */
export default function ProjectWorkspaceRoute() {
  return (
    <NodesProvider>
      <SessionProtectionProvider>
        <AgentsProvider>
          <GroupChatProvider>
            <MemoizedProjectWorkspaceRouteContent />
          </GroupChatProvider>
        </AgentsProvider>
      </SessionProtectionProvider>
    </NodesProvider>
  );
}

function DesktopProjectWorkspaceContent() {
  const navigate = useNavigate();
  const { sessionId } = useParams<{ sessionId?: string }>();
  const { ws, sendMessage, subscribe } = useWebSocket();
  const { isSessionProcessing } = useSessionProtectionActions();

  useVisualViewportKeyboardOffset();

  return (
    <ProjectsStateProvider
      sessionId={sessionId}
      navigate={navigate}
      subscribe={subscribe}
      isMobile={false}
      isSessionProcessing={isSessionProcessing}
    >
      <Suspense fallback={null}>
        <LazyProjectWorkspaceShell
          isMobile={false}
          ws={ws}
          sendMessage={sendMessage}
          navigate={navigate}
        />
      </Suspense>
    </ProjectsStateProvider>
  );
}

function ProjectWorkspaceRouteContent() {
  const { isMobile } = useDeviceSettings({ trackPWA: false });

  if (isMobile) {
    return <MobileChatShell />;
  }

  return <DesktopProjectWorkspaceContent />;
}
