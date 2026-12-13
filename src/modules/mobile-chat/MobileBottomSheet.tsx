import type { ReactNode } from 'react';
import { Drawer } from 'vaul';

export type MobileBottomSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  testId?: string;
  children: ReactNode;
};

/**
 * Shared mobile bottom sheet primitive powered by `vaul` (swipe-down to dismiss,
 * background scroll lock, soft borderless IM surface, and safe-area bottom padding).
 */
export function MobileBottomSheet({
  open,
  onOpenChange,
  title,
  description,
  testId = 'mobile-bottom-sheet',
  children,
}: MobileBottomSheetProps) {
  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange}>
      <Drawer.Portal>
        <Drawer.Overlay
          data-friday-scrim="true"
          data-testid={`${testId}-overlay`}
          className="fixed inset-0 z-[9920] bg-[var(--surface-scrim)] backdrop-blur-[1px]"
        />
        <Drawer.Content
          data-testid={testId}
          className="friday-gba-modal fixed inset-x-0 bottom-0 z-[9930] flex max-h-[82dvh] flex-col bg-[var(--surface-card)] text-foreground dark:shadow-2xl outline-none"
          style={{
            paddingBottom: 'max(12px, env(safe-area-inset-bottom))',
            // Keep the two bottom corners flush with the phone's safe area.
            clipPath: 'polygon(0 4px, 2px 4px, 2px 2px, 4px 2px, 4px 0, calc(100% - 4px) 0, calc(100% - 4px) 2px, calc(100% - 2px) 2px, calc(100% - 2px) 4px, 100% 4px, 100% 100%, 0 100%)',
          }}
        >
          {/* Swipe drag handle */}
          <div className="flex shrink-0 justify-center pb-1.5 pt-2.5">
            <div className="h-1 w-9 rounded-full bg-black/15 dark:bg-white/20" />
          </div>

          <div className="shrink-0 px-4 pb-2.5 pt-1">
            <Drawer.Title className="text-[16px] font-semibold tracking-tight text-foreground">
              {title}
            </Drawer.Title>
            {description ? (
              <Drawer.Description className="mt-0.5 text-xs text-muted-foreground">
                {description}
              </Drawer.Description>
            ) : (
              <Drawer.Description className="sr-only">{title}</Drawer.Description>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-2">{children}</div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
