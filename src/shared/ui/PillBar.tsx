import type { ComponentPropsWithoutRef, ReactNode } from 'react';

import { cn } from '@/shared/utils';

/* ── Container ─────────────────────────────────────────────────── */
type PillBarProps = ComponentPropsWithoutRef<'div'> & {
  children: ReactNode;
};

/** Used by the project-workspace and settings modules as the horizontal tab strip. */
export function PillBar({ children, className, ...props }: PillBarProps) {
  return (
    <div
      className={cn('inline-flex items-center gap-0.5 bg-[var(--surface-bubble)] p-[3px]', className)}
      style={{ clipPath: 'var(--gba-cut-sm)' }}
      {...props}
    >
      {children}
    </div>
  );
}

/* ── Individual pill button ────────────────────────────────────── */
type PillProps = Omit<ComponentPropsWithoutRef<'button'>, 'onClick'> & {
  isActive: boolean;
  onClick: () => void;
  children: ReactNode;
};

/** A single tab inside PillBar, used by the project-workspace and settings modules. */
export function Pill({ isActive, onClick, children, className, ...props }: PillProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'relative flex shrink-0 touch-manipulation items-center gap-1.5 px-3 py-1.5 text-sm font-medium outline-none transition-colors active:translate-y-px focus-visible:ring-2 focus-visible:ring-primary/60',
        isActive
          ? 'bg-[var(--gba-cta)] text-foreground shadow-[inset_0_-2px_0_var(--gba-brand)]'
          : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground active:bg-[var(--surface-active)]',
        className,
      )}
      style={{ clipPath: 'var(--gba-cut-sm)' }}
      {...props}
    >
      {children}
    </button>
  );
}
