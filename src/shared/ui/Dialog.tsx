import * as React from 'react';
import { createPortal } from 'react-dom';

import { focusIfNotComposing } from '@/shared/ui/imeGuard';
import {
  isOverlayTop,
  restoreFocusSafely,
  useOverlayLayer,
} from '@/shared/ui/overlayStack';
import { cn } from '@/shared/utils';

type DialogContextValue = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: React.MutableRefObject<HTMLElement | null>;
};

const DialogContext = React.createContext<DialogContextValue | null>(null);

export function useDialog() {
  const ctx = React.useContext(DialogContext);
  if (!ctx) throw new Error('Dialog components must be used within <Dialog>');
  return ctx;
}

type DialogProps = {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  defaultOpen?: boolean;
  children: React.ReactNode;
};

/** Used by the chat, command-palette, sidebar and skills modules as the modal container. */
export const Dialog: React.FC<DialogProps> = ({ open: controlledOpen, onOpenChange: controlledOnOpenChange, defaultOpen = false, children }) => {
  const [internalOpen, setInternalOpen] = React.useState(defaultOpen);
  const triggerRef = React.useRef<HTMLElement | null>(null) as React.MutableRefObject<HTMLElement | null>;
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;
  const onOpenChange = React.useCallback(
    (next: boolean) => {
      if (!isControlled) setInternalOpen(next);
      controlledOnOpenChange?.(next);
    },
    [isControlled, controlledOnOpenChange]
  );

  const value = React.useMemo(() => ({ open, onOpenChange, triggerRef }), [open, onOpenChange]);

  return <DialogContext.Provider value={value}>{children}</DialogContext.Provider>;
};

/** Opens a Dialog from an arbitrary child element; used by the chat module. */
export const DialogTrigger = React.forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }>(
  ({ onClick, children, asChild, ...props }, ref) => {
    const { onOpenChange, triggerRef } = useDialog();

    const handleClick = React.useCallback(
      (e: React.MouseEvent<HTMLButtonElement>) => {
        onOpenChange(true);
        onClick?.(e);
      },
      [onOpenChange, onClick]
    );

    // asChild: clone child element and compose onClick + capture ref
    if (asChild && React.isValidElement(children)) {
      const child = children as React.ReactElement<any>;
      return React.cloneElement(child, {
        onClick: (e: React.MouseEvent<HTMLElement>) => {
          onOpenChange(true);
          child.props.onClick?.(e);
        },
        ref: (node: HTMLElement | null) => {
          triggerRef.current = node;
          // Forward the outer ref
          if (typeof ref === 'function') ref(node as any);
          else if (ref) (ref as React.MutableRefObject<any>).current = node;
        },
      });
    }

    return (
      <button
        ref={(node) => {
          triggerRef.current = node;
          if (typeof ref === 'function') ref(node);
          else if (ref) ref.current = node;
        }}
        type="button"
        onClick={handleClick}
        {...props}
      >
        {children}
      </button>
    );
  }
);
DialogTrigger.displayName = 'DialogTrigger';

type DialogContentProps = {
  onEscapeKeyDown?: () => void;
  onPointerDownOutside?: () => void;
  /** When false (e.g. ConfirmDialog while loading), Escape is absorbed at this top layer without closing or leaking underneath. */
  dismissible?: boolean;
  wrapperClassName?: string;
  animationClassName?: string;
} & React.HTMLAttributes<HTMLDivElement>;

const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Focus-trapped panel of Dialog, used by the chat, command-palette, sidebar and skills modules. */
export const DialogContent = React.forwardRef<HTMLDivElement, DialogContentProps>(
  ({ className, children, onEscapeKeyDown, onPointerDownOutside, dismissible = true, wrapperClassName, animationClassName, ...props }, ref) => {
    const { open, onOpenChange, triggerRef } = useDialog();
    const contentRef = React.useRef<HTMLDivElement | null>(null);
    const previousFocusRef = React.useRef<HTMLElement | null>(null);
    const wasOpenRef = React.useRef(false);

    const handleEscapeClose = React.useCallback(() => {
      onEscapeKeyDown?.();
      onOpenChange(false);
    }, [onEscapeKeyDown, onOpenChange]);

    const overlayId = useOverlayLayer({
      open,
      kind: 'dialog',
      closeOnEscape: true,
      lockBodyScroll: true,
      canClose: () => dismissible,
      onClose: handleEscapeClose,
    });

    // Save the element that had focus before opening, and safely restore on close
    // (checking `isConnected` + `{ preventScroll: true }` so detached triggers never throw or jump scroll).
    React.useEffect(() => {
      if (open) {
        wasOpenRef.current = true;
        previousFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      } else if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const prev = previousFocusRef.current;
        previousFocusRef.current = null;
        restoreFocusSafely(triggerRef.current, prev);
      }
    }, [open, triggerRef]);

    // Also restore focus safely if the Dialog unmounts while open.
    React.useEffect(
      () => () => {
        if (wasOpenRef.current) {
          wasOpenRef.current = false;
          const prev = previousFocusRef.current;
          previousFocusRef.current = null;
          restoreFocusSafely(triggerRef.current, prev);
        }
      },
      [triggerRef],
    );

    // Focus trap: Tab / Shift+Tab cycle within the topmost active dialog.
    React.useEffect(() => {
      if (!open) return;

      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key !== 'Tab' || !contentRef.current) return;
        if (!isOverlayTop(overlayId)) return;

        const focusable = Array.from(
          contentRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        );
        if (focusable.length === 0) return;

        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus({ preventScroll: true });
        }
      };

      document.addEventListener('keydown', handleKeyDown, true);
      return () => {
        document.removeEventListener('keydown', handleKeyDown, true);
      };
    }, [open, overlayId]);

    // Auto-focus first focusable element on open without interrupting an active IME composition.
    React.useEffect(() => {
      if (!open) return undefined;
      const rafId = requestAnimationFrame(() => {
        const container = contentRef.current;
        if (!container) return;
        if (container.contains(document.activeElement)) return;
        const first = container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
        focusIfNotComposing(first, { preventScroll: true });
      });
      return () => cancelAnimationFrame(rafId);
    }, [open]);

    if (!open) return null;

    return createPortal(
      <div
        data-overlay-managed="true"
        data-overlay-kind="dialog"
        className={cn('fixed inset-0 z-[9910] flex items-center justify-center p-4', wrapperClassName)}
      >
        {/* Overlay */}
        <div
          data-friday-scrim="true"
          className="fixed inset-0 animate-dialog-overlay-show bg-[var(--surface-scrim)] backdrop-blur-sm"
          onClick={() => {
            if (!dismissible) return;
            onPointerDownOutside?.();
            onOpenChange(false);
          }}
          aria-hidden
        />
        {/* Content */}
        <div
          ref={(node) => {
            contentRef.current = node;
            if (typeof ref === 'function') ref(node);
            else if (ref) (ref as React.MutableRefObject<HTMLDivElement | null>).current = node;
          }}
          role="dialog"
          aria-modal="true"
          className={cn(
            'relative z-10 w-full max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto',
            'friday-gba-modal text-popover-foreground dark:shadow-2xl',
            animationClassName ?? 'friday-gba-step-enter',
            className
          )}
          {...props}
        >
          {children}
        </div>
      </div>,
      document.body
    );
  }
);
DialogContent.displayName = 'DialogContent';

/** Accessible title of Dialog, used by the chat, command-palette, sidebar and skills modules. */
export const DialogTitle = React.forwardRef<HTMLHeadingElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => (
    <h2 ref={ref} className={cn('sr-only', className)} {...props} />
  )
);
DialogTitle.displayName = 'DialogTitle';

export type ConfirmDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  loading?: boolean;
  disabled?: boolean;
  onConfirm: () => void | Promise<void>;
  children?: React.ReactNode;
  testId?: string;
};

/**
 * Unified 5-in-1 GBA confirmation dialog (L3 pixel-cut container + top 3px blue bar,
 * clean title + concise description + bottom-right Cancel / Confirm or red Delete button,
 * zero 48px alert icon and zero redundant top-right close button).
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  loading = false,
  disabled = false,
  onConfirm,
  children,
  testId = 'confirm-dialog',
}: ConfirmDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!loading) onOpenChange(next); }}>
      <DialogContent
        data-testid={testId}
        dismissible={!loading}
        wrapperClassName="z-[9920]"
        className="max-w-[440px] p-0"
        onEscapeKeyDown={() => {
          if (!loading) onOpenChange(false);
        }}
        onPointerDownOutside={() => {
          if (!loading) onOpenChange(false);
        }}
      >
        <div className="px-5 pt-5 pb-4">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          {description && (
            <div className="mt-2 text-sm leading-relaxed text-muted-foreground">
              {description}
            </div>
          )}
          {children && <div className="mt-3">{children}</div>}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-[var(--surface-hairline)] px-5 py-3">
          <button
            type="button"
            disabled={loading}
            data-testid={`${testId}-cancel`}
            onClick={() => onOpenChange(false)}
            className="px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={loading || disabled}
            data-testid={`${testId}-confirm`}
            onClick={() => {
              void onConfirm();
            }}
            className={cn(
              'px-4 py-1.5 text-sm font-medium text-white transition-all active:translate-y-px disabled:opacity-50',
              danger
                ? 'bg-[#C62C3B] hover:bg-[#B22533]'
                : 'friday-gba-btn-primary',
            )}
            style={{ clipPath: 'var(--gba-cut-sm)' }}
          >
            {loading ? '处理中…' : confirmLabel}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

