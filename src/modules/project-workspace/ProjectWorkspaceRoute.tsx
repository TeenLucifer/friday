import { memo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

import { AgentsProvider, GlobalAutoEvolutionWatcher } from '@/modules/agents';
import { PaletteOpsProvider } from '@/modules/command-palette';
import { GroupChatProvider } from '@/modules/group-chat';
import { ImBridgeProvider } from '@/modules/im-bridge';
import { NodesProvider } from '@/modules/nodes';
import { TasksProvider } from '@/modules/tasks';
import { ProjectsStateProvider } from '@/modules/project-workspace/context/ProjectsStateContext';
import {
  SessionProtectionProvider,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { useVisualViewportKeyboardOffset } from '@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset';
import ProjectWorkspaceShell from '@/modules/project-workspace/ProjectWorkspaceShell';

const MemoizedProjectWorkspaceRouteContent = memo(ProjectWorkspaceRouteContent);

/** This module's only public export: rendered by App for the "/" and "/session/:sessionId" routes. */
export default function ProjectWorkspaceRoute() {
  return (
    <PaletteOpsProvider>
      <NodesProvider>
        <SessionProtectionProvider>
          <AgentsProvider>
            <GlobalAutoEvolutionWatcher />
            <TasksProvider>
              <ImBridgeProvider>
                <GroupChatProvider>
                  <MemoizedProjectWorkspaceRouteContent />
                </GroupChatProvider>
              </ImBridgeProvider>
            </TasksProvider>
          </AgentsProvider>
        </SessionProtectionProvider>
      </NodesProvider>
    </PaletteOpsProvider>
  );
}

function ProjectWorkspaceRouteContent() {
  const navigate = useNavigate();
  const { sessionId } = useParams<{ sessionId?: string }>();
  const { isMobile } = useDeviceSettings({ trackPWA: false });
  const { ws, sendMessage, subscribe } = useWebSocket();
  const { isSessionProcessing } = useSessionProtectionActions();

  useVisualViewportKeyboardOffset();

  return (
    <ProjectsStateProvider
      sessionId={sessionId}
      navigate={navigate}
      subscribe={subscribe}
      isMobile={isMobile}
      isSessionProcessing={isSessionProcessing}
    >
      <ProjectWorkspaceShell
        isMobile={isMobile}
        ws={ws}
        sendMessage={sendMessage}
        navigate={navigate}
      />
    </ProjectsStateProvider>
  );
}
