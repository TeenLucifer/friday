import { memo, useEffect, useState } from 'react';

import { GlobalAutoEvolutionWatcher } from '@/modules/agents';
import { PaletteOpsProvider } from '@/modules/command-palette';
import { GroupChatToastContainer } from '@/modules/group-chat';
import { ImBridgeProvider } from '@/modules/im-bridge';
import DesktopStatusBar from '@/modules/project-workspace/DesktopStatusBar';
import ProjectCommandPalette from '@/modules/project-workspace/ProjectCommandPalette';
import ProjectEffects from '@/modules/project-workspace/controllers/ProjectEffects';
import ProjectMainRegion from '@/modules/project-workspace/ProjectMainRegion';
import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';
import { TasksProvider, useTasks } from '@/modules/tasks';
import type { ProjectWorkspaceShellProps } from '@/shared/types';
import { ImageLightboxModal, type LightboxImageItem } from '@/shared/ui';

export const FRIDAY_OPEN_IMAGE_LIGHTBOX_EVENT = 'friday:open-image-lightbox';
export const FRIDAY_CLOSE_IMAGE_LIGHTBOX_EVENT = 'friday:close-image-lightbox';

type OpenImageLightboxDetail = {
  items?: LightboxImageItem[];
  initialIndex?: number;
  src?: string;
  filename?: string;
  revokeUrls?: string[];
  requestId?: number;
};

/** Global single fullscreen image lightbox listener shared across chat, files, and project artifacts. */
function GlobalImageLightboxHost() {
  const [payload, setPayload] = useState<{
    items: LightboxImageItem[];
    initialIndex: number;
    revokeUrls?: string[];
  } | null>(null);

  const closeAndRevoke = () => {
    setPayload((prev) => {
      if (prev?.revokeUrls) {
        for (const url of prev.revokeUrls) {
          if (url.startsWith('blob:')) {
            try {
              URL.revokeObjectURL(url);
            } catch {
              // Ignore revoke errors
            }
          }
        }
      }
      return null;
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(FRIDAY_CLOSE_IMAGE_LIGHTBOX_EVENT));
    }
  };

  useEffect(() => {
    const handleOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenImageLightboxDetail | undefined>).detail;
      if (!detail) return;
      const nextItems =
        Array.isArray(detail.items) && detail.items.length > 0
          ? detail.items
          : detail.src
            ? [{ src: detail.src, filename: detail.filename || 'image.png' }]
            : null;
      if (!nextItems) return;
      setPayload((prev) => {
        if (prev?.revokeUrls) {
          const nextSet = new Set(detail.revokeUrls ?? []);
          for (const url of prev.revokeUrls) {
            if (!nextSet.has(url) && url.startsWith('blob:')) {
              try {
                URL.revokeObjectURL(url);
              } catch {
                // Ignore revoke errors
              }
            }
          }
        }
        return {
          items: nextItems,
          initialIndex: typeof detail.initialIndex === 'number' ? detail.initialIndex : 0,
          revokeUrls: detail.revokeUrls,
        };
      });
    };
    window.addEventListener(FRIDAY_OPEN_IMAGE_LIGHTBOX_EVENT, handleOpen);
    return () => window.removeEventListener(FRIDAY_OPEN_IMAGE_LIGHTBOX_EVENT, handleOpen);
  }, []);

  if (!payload) return null;

  return (
    <ImageLightboxModal
      items={payload.items}
      initialIndex={payload.initialIndex}
      onClose={closeAndRevoke}
    />
  );
}

/** Connects DesktopStatusBar to workspace dock navigation inside TasksProvider. */
function ConnectedDesktopStatusBar() {
  const { workspaceActions } = useTasks();
  return <DesktopStatusBar onOpenQuotaBoard={workspaceActions?.openQuotaBoard} />;
}

/** Rendered by ProjectWorkspaceRoute to lay out the workspace sidebar, main region and global overlays. */
function ProjectWorkspaceShell({
  isMobile,
  navigate,
}: ProjectWorkspaceShellProps) {
  return (
    <PaletteOpsProvider>
      <GlobalAutoEvolutionWatcher />
      <TasksProvider>
        <ImBridgeProvider>
          <div
            className="fixed inset-0 flex flex-col bg-[var(--surface-chat)]"
            style={{ bottom: 'var(--keyboard-height, 0px)' }}
          >
            <div className="flex min-h-0 min-w-0 flex-1">
              <ProjectEffects navigate={navigate} />
              <ProjectSidebarRegion isMobile={isMobile} />

              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <ProjectMainRegion
                  isMobile={isMobile}
                />
              </div>
            </div>

            {!isMobile && <ConnectedDesktopStatusBar />}

            <GroupChatToastContainer />
            <ProjectCommandPalette />
            <GlobalImageLightboxHost />
          </div>
        </ImBridgeProvider>
      </TasksProvider>
    </PaletteOpsProvider>
  );
}

export default memo(ProjectWorkspaceShell);
