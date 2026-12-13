import type { ReactNode } from 'react';

import { cn } from '@/shared/utils';

type SettingsCardProps = {
  children: ReactNode;
  className?: string;
  divided?: boolean;
};

/** Flat hairline-divided row container for Settings (no nested box-in-box card chrome). */
export default function SettingsCard({ children, className, divided }: SettingsCardProps) {
  return (
    <div
      className={cn(
        divided && 'divide-y divide-[var(--surface-hairline)]',
        className,
      )}
    >
      {children}
    </div>
  );
}
