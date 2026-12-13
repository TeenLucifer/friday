import { cn } from '@/shared/utils';

type SettingsToggleProps = {
  checked: boolean;
  onChange: (value: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
  testId?: string;
};

/** Used by the settings module's appearance, browser-use, tasks and voice tabs to render a boolean setting switch. */
export default function SettingsToggle({
  checked,
  onChange,
  ariaLabel,
  disabled,
  testId,
}: SettingsToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-testid={testId}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      style={{ clipPath: 'var(--gba-cut-sm)' }}
      className={cn(
        'relative inline-flex h-6 w-11 flex-shrink-0 touch-manipulation cursor-pointer items-center border transition-colors duration-150',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        checked
          ? 'border-primary bg-primary'
          : 'border-[#B7C4D6] bg-[#B7C4D6] dark:border-[var(--surface-hairline)] dark:bg-[var(--surface-active)]',
        disabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <span
        className={cn(
          'pointer-events-none inline-block h-4 w-4 transition-transform duration-150',
          checked ? 'translate-x-[22px] bg-white' : 'translate-x-[3px] bg-white dark:bg-foreground/80',
        )}
      />
    </button>
  );
}
