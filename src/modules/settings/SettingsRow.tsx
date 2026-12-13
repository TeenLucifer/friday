import type { ReactNode } from 'react';

import { cn } from '@/shared/utils';

type SettingsRowProps = {
  label: string;
  description?: string;
  children: ReactNode;
  className?: string;
};

/** Flat ~49px settings row aligned with the v3.4.3 GBA settings modal layout. */
export default function SettingsRow({ label, description, children, className }: SettingsRowProps) {
  return (
    <div className={cn('flex min-h-[49px] items-center justify-between gap-4 px-1 py-[9px]', className)}>
      <div className="min-w-0 flex-1">
        <div className="text-[14.5px] font-medium leading-snug text-foreground">{label}</div>
        {description && (
          <div className="mt-0.5 text-xs text-muted-foreground">{description}</div>
        )}
      </div>
      <div className="flex-shrink-0">{children}</div>
    </div>
  );
}
