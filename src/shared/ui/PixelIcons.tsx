import type { SVGProps } from 'react';

import {
  POKEBALL_BELT_PATH,
  POKEBALL_GLINT_PATH,
  POKEBALL_HIGHLIGHT_PATH,
  POKEBALL_LOWER_PATH,
  POKEBALL_LOWER_SHADE_PATH,
  POKEBALL_OUTLINE_PATH,
  POKEBALL_UPPER_PATH,
} from '@/shared/ui/PixelDinoMark';

export type PixelIconProps = Omit<SVGProps<SVGSVGElement>, 'viewBox' | 'shapeRendering' | 'fill'>;

function createPixelIcon(name: string, path: string) {
  function PixelIcon({ className = 'h-3.5 w-3.5', ...rest }: PixelIconProps) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        shapeRendering="crispEdges"
        fill="currentColor"
        aria-hidden="true"
        data-pixel-icon={name}
        className={className}
        {...rest}
      >
        <path d={path} />
      </svg>
    );
  }
  PixelIcon.displayName = `PixelIcon(${name})`;
  return PixelIcon;
}

/** 16x16 slender 1px pixel speech bubble (Chat). */
export const PixelChatIcon = createPixelIcon(
  'chat',
  'M2 2h12v1H2zM1 3h1v8H1zM14 3h1v8h-1zM2 11h3v1H2zM8 11h6v1H8z'
  + 'M4 12h1v2H4zM5 13h1v1H5zM6 12h1v1H6zM7 11h1v1H7z'
  + 'M4 6h2v1H4zM7 6h2v1H7zM10 6h2v1h-2z',
);

/** 16x16 slender 1px pixel checklist (Tasks). */
export const PixelTaskIcon = createPixelIcon(
  'task',
  'M2 3h2v2H2zM6 3.5h8v1H6zM2 7h2v2H2zM6 7.5h8v1H6zM2 11h2v2H2zM6 11.5h6v1H6z',
);

/** 16x16 slender 1px pixel magnifying glass (Search). */
export const PixelSearchIcon = createPixelIcon(
  'search',
  'M5 2h4v1H5zM3 3h2v1H3zM9 3h2v1H9zM2 4h1v4H2zM11 4h1v4h-1z'
  + 'M3 8h2v1H3zM9 8h2v1H9zM5 9h4v1H5z'
  + 'M10 10h1v1h-1zM11 11h1v1h-1zM12 12h1v1h-1zM13 13h1v1h-1z',
);

/** 16x16 slender 1px pixel 3-column Kanban board. */
export const PixelKanbanIcon = createPixelIcon(
  'kanban',
  'M1 2h14v1H1zM1 13h14v1H1zM1 3h1v10H1zM14 3h1v10h-1z'
  + 'M3 4h2v7H3zM7 4h2v5H7zM11 4h2v8h-2z',
);

/** 16x16 slender 1px pixel plus (+). */
export const PixelPlusIcon = createPixelIcon(
  'plus',
  'M7 3h1v10H7zM3 7h10v1H3z',
);

/** 16x16 slender 1px pixel terminal prompt (>_). */
export const PixelTerminalIcon = createPixelIcon(
  'terminal',
  'M2 4h1v1H2zM3 5h1v1H3zM4 6h1v1H4zM5 7h1v2H5zM4 9h1v1H4zM3 10h1v1H3zM2 11h1v1H2z'
  + 'M8 11h6v1H8z',
);

/** 16x16 slender 1px pixel double left chevron («). */
export const PixelChevronsLeftIcon = createPixelIcon(
  'chevrons-left',
  'M7 4h1v1H7zM6 5h1v1H6zM5 6h1v1H5zM4 7h1v2H4zM5 9h1v1H5zM6 10h1v1H6zM7 11h1v1H7z'
  + 'M11 4h1v1h-1zM10 5h1v1h-1zM9 6h1v1H9zM8 7h1v2H8zM9 9h1v1H9zM10 10h1v1h-1zM11 11h1v1h-1z',
);

/** 16x16 slender 1px pixel double right chevron (»). */
export const PixelChevronsRightIcon = createPixelIcon(
  'chevrons-right',
  'M4 4h1v1H4zM5 5h1v1H5zM6 6h1v1H6zM7 7h1v2H7zM6 9h1v1H6zM5 10h1v1H5zM4 11h1v1H4z'
  + 'M8 4h1v1H8zM9 5h1v1H9zM10 6h1v1h-1zM11 7h1v2h-1zM10 9h1v1h-1zM9 10h1v1H9zM8 11h1v1H8z',
);

/** 16x16 slender 1px pixel image frame (Image upload). */
export const PixelImageIcon = createPixelIcon(
  'image',
  'M2 2h12v1H2zM2 13h12v1H2zM1 3h1v10H1zM14 3h1v10h-1z'
  + 'M4 5h2v2H4zM4 11h1v-1h1V9h1v1h1v1h1V9h1V8h1v1h1v2H4z',
);

/** 16x16 slender 1px pixel @ mention glyph. */
export const PixelAtIcon = createPixelIcon(
  'at',
  'M5 2h6v1H5zM3 3h2v1H3zM11 3h2v1h-2zM2 4h1v8H2zM13 4h1v6h-1z'
  + 'M3 12h2v1H3zM5 13h7v1H5zM10 10h3v1h-3z'
  + 'M6 5h4v1H6zM5 6h1v4H5zM10 6h1v4h-1zM6 10h3v1H6z',
);

/** 16x16 slender 1px pixel send arrow / paper plane. */
export const PixelSendIcon = createPixelIcon(
  'send',
  'M2 2h2v1H2zM4 3h3v1H4zM7 4h3v1H7zM10 5h3v1h-3zM13 6h1v1h-1zM14 7h1v2h-1z'
  + 'M13 9h1v1h-1zM10 10h3v1h-3zM7 11h3v1H7zM4 12h3v1H4zM2 13h2v1H2z'
  + 'M2 3h1v4H2zM3 7h8v1H3zM2 8h1v5H2z',
);

/** 16x16 slender 1px pixel close cross (×). */
export const PixelCloseIcon = createPixelIcon(
  'close',
  'M3 3h1v1H3zM4 4h1v1H4zM5 5h1v1H5zM6 6h1v1H6zM7 7h2v2H7z'
  + 'M9 6h1v1H9zM10 5h1v1h-1zM11 4h1v1h-1zM12 3h1v1h-1z'
  + 'M6 9h1v1H6zM5 10h1v1H5zM4 11h1v1H4zM3 12h1v1H3z'
  + 'M9 9h1v1H9zM10 10h1v1h-1zM11 11h1v1h-1zM12 12h1v1h-1z',
);

/** 16x16 slender 1px pixel pushpin (Pin). */
export const PixelPinIcon = createPixelIcon(
  'pin',
  'M5 2h6v1H5zM6 3h1v4H6zM9 3h1v4H9zM4 7h8v1H4zM4 8h8v1H4zM7 9h2v4H7zM7 13h1v2H7z',
);

/** 16x16 slender 1px pixel unpin (Pin with diagonal slash). */
export const PixelPinOffIcon = createPixelIcon(
  'pin-off',
  'M6 2h5v1H6zM9 3h1v4H9zM8 7h4v1H8zM4 8h4v1H4zM7 9h2v4H7zM7 13h1v2H7z'
  + 'M2 2h1v1H2zM3 3h1v1H3zM4 4h1v1H4zM5 5h1v1H5zM6 6h1v1H6zM7 7h1v1H7z'
  + 'M8 8h1v1H8zM9 9h1v1H9zM10 10h1v1h-1zM11 11h1v1h-1zM12 12h1v1h-1zM13 13h1v1h-1z',
);

/** 16x16 slender 1px pixel folder (Directory). */
export const PixelFolderIcon = createPixelIcon(
  'folder',
  'M2 3h4v1H2zM6 4h1v1H6zM7 5h7v1H7zM1 4h1v9H1zM14 6h1v7h-1zM2 13h12v1H2z',
);

/** 16x16 slender 1px pixel team / dual users silhouette (Agents / Team). */
export const PixelUsersIcon = createPixelIcon(
  'users',
  'M4 2h3v1H4zM3 3h1v3H3zM7 3h1v3H7zM4 6h3v1H4z'
  + 'M2 8h7v1H2zM1 9h1v4H1zM9 9h1v4H9zM2 13h7v1H2z'
  + 'M10 3h3v1h-3zM13 4h1v2h-1zM10 6h3v1h-3z'
  + 'M11 8h3v1h-3zM14 9h1v4h-1zM11 13h3v1h-3z',
);

/** 16x16 slender 1px pixel handheld Pokédex silhouette (Pokédex). */
export const PixelPokedexIcon = createPixelIcon(
  'pokedex',
  'M3 1h10v1H3zM2 2h1v12H2zM13 2h1v12h-1zM3 14h10v1H3z'
  + 'M4 3h2v2H4zM8 3h1v1H8zM10 3h1v1h-1z'
  + 'M4 6h8v1H4zM4 7h1v3H4zM11 7h1v3h-1zM4 10h8v1H4z'
  + 'M4 12h2v1H4zM9 12h3v1H9z',
);

/** 16x16 slender 1px pixel energy/quota gauge (Quota). */
export const PixelQuotaIcon = createPixelIcon(
  'quota',
  'M2 4h10v1H2zM2 11h10v1H2zM1 5h1v6H1zM12 5h1v6h-1zM13 6h1v4h-1zM14 7h1v2h-1z'
  + 'M3 6h2v4H3zM6 6h2v4H6zM9 6h2v4H9z',
);

/** Crisp 16x16 pixel-art red-white Poké Ball emblem representing a workbench machine node. */
export function PixelPokeBallIcon({ className = 'h-3.5 w-3.5 shrink-0' }: PixelIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-icon="pokeball"
      className={className}
    >
      <path d={POKEBALL_UPPER_PATH} fill="#dc2626" />
      <path d={POKEBALL_HIGHLIGHT_PATH} fill="#ef4444" />
      <path d={POKEBALL_GLINT_PATH} fill="#fca5a5" />
      <path d={POKEBALL_LOWER_PATH} fill="#f8fafc" />
      <path d={POKEBALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
      <path d={POKEBALL_BELT_PATH} fill="#181826" />
      <rect x="7" y="7" width="2" height="2" fill="#ffffff" />
      <path d={POKEBALL_OUTLINE_PATH} fill="#1e1b2e" />
    </svg>
  );
}

/** Nothing OS style 2x2 clockwise-chasing pixel matrix indicator for active/loading states. */
export function PixelBusyMatrix({ className = 'h-2.5 w-2.5 shrink-0' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 6 6"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-busy-matrix="true"
      className={className}
    >
      <rect x="0" y="0" width="2" height="2" className="friday-pixel-dot-0 fill-[#16A34A] dark:fill-[#34D399]" />
      <rect x="4" y="0" width="2" height="2" className="friday-pixel-dot-1 fill-[#16A34A] dark:fill-[#34D399]" />
      <rect x="4" y="4" width="2" height="2" className="friday-pixel-dot-2 fill-[#16A34A] dark:fill-[#34D399]" />
      <rect x="0" y="4" width="2" height="2" className="friday-pixel-dot-3 fill-[#16A34A] dark:fill-[#34D399]" />
    </svg>
  );
}

/** Golden GBA stepped selection triangle cursor (`▶`). */
export function PixelCursor({ className = '' }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-pixel-cursor="true"
      className={`friday-gba-cursor ${className}`.trim()}
    />
  );
}

export type PixelExpBarProps = {
  /** Progress percentage from 0 to 100. */
  progress: number;
  /** Highlights the EXP gauge in champagne gold when at max level. */
  isMaxLevel?: boolean;
  className?: string;
};

/**
 * Standard 18px GBA segmented EXP gauge (C02):
 * - Outer pixel-cut shell: `#101217` (dark) / `#E3E8EF` (light)
 * - Left 12px Silkscreen `EXP` pixel label (cobalt blue while growing, champagne gold at MAX)
 * - Inner 8px pixel-cut track core: `#495462` (dark) / `#C4CCD7` (light) with crisp cell dividers
 * - Preserves label and double-layer contour at 0%, intermediate, near-max, and MAX.
 */
export function PixelExpBar({ progress, isMaxLevel = false, className = '' }: PixelExpBarProps) {
  const clamped = Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : 0;
  const fillPct = isMaxLevel ? 100 : clamped;
  return (
    <div
      role="progressbar"
      aria-valuenow={fillPct}
      aria-valuemin={0}
      aria-valuemax={100}
      data-pixel-exp-bar="true"
      data-max-level={isMaxLevel ? 'true' : 'false'}
      className={`friday-gba-exp-shell flex h-[18px] w-full items-center gap-2 px-2 ${className}`.trim()}
    >
      <span
        data-pixel-exp-label="true"
        className={`font-pixel shrink-0 select-none text-[12px] leading-none tracking-[0.04em] ${
          isMaxLevel ? 'text-[var(--gba-gold)]' : 'text-[var(--gba-blue)]'
        }`}
      >
        EXP
      </span>
      <div
        data-pixel-exp-track="true"
        className="friday-gba-exp-track relative h-[8px] min-w-0 flex-1 overflow-hidden"
      >
        <div
          data-pixel-exp-fill="true"
          className="friday-gba-exp-fill h-full transition-[width] duration-150"
          style={{
            width: `${fillPct}%`,
            backgroundColor: isMaxLevel ? 'var(--gba-gold)' : 'var(--gba-brand)',
          }}
        />
        <div
          aria-hidden="true"
          className="friday-gba-exp-segments pointer-events-none absolute inset-0"
        />
      </div>
    </div>
  );
}

/** 24x24 full-color GBA pixel speech bubble icon for the left Activity Rail (消息). */
export function PixelRailChatIcon({ className = 'h-6 w-6 shrink-0', ...rest }: PixelIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-icon="rail-chat"
      data-rail-glyph="true"
      className={className}
      {...rest}
    >
      <path fill="#18273f" fillRule="evenodd" d="M4 3H20V4H22V6H23V16H22V18H20V19H11V20H9V21H7V22H4V19H3V18H2V16H1V6H2V4H4Z" />
      <path fill="#5090cd" fillRule="evenodd" d="M4 5H20V6H21V16H20V17H10V18H8V19H6V16H4V15H3V6H4Z" />
      <path fill="#bce4ff" fillRule="evenodd" d="M4 5H20V6H21V14H19V15H9V16H7V17H6V15H4V14H3V6H4Z" />
      <path fill="#f0fbff" fillRule="evenodd" d="M5 5H19V6H20V13H5V12H4V6H5Z" />
      <path fill="#2d537f" fillRule="evenodd" d="M6 9H8V11H6ZM11 9H13V11H11ZM16 9H18V11H16Z" />
    </svg>
  );
}

/** 24x24 full-color GBA pixel adventurer bag icon for the left Activity Rail (工作台). */
export function PixelRailBagIcon({ className = 'h-6 w-6 shrink-0', ...rest }: PixelIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-icon="rail-bag"
      data-rail-glyph="true"
      className={className}
      {...rest}
    >
      <path fill="#292337" fillRule="evenodd" d="M8 1H16V2H17V4H19V5H20V9H22V11H23V19H22V21H20V22H4V21H2V19H1V11H2V9H4V5H5V4H7V2H8ZM10 3V4H14V3Z" />
      <path fill="#af552d" fillRule="evenodd" d="M5 7H19V19H18V21H6V20H5ZM2 12H4V19H2ZM20 12H22V19H20Z" />
      <path fill="#f89c40" fillRule="evenodd" d="M6 6H18V8H19V11H17V12H7V11H5V8H6ZM6 14H18V19H6Z" />
      <path fill="#ffcd6e" fillRule="evenodd" d="M7 5H17V6H18V9H17V10H7V9H6V6H7ZM7 14H17V15H7ZM2 11H4V15H2ZM20 11H22V15H20Z" />
      <path fill="#fff0a0" fillRule="evenodd" d="M8 5H15V6H8ZM6 7H8V8H6ZM7 16H9V18H7Z" />
      <path fill="#563932" fillRule="evenodd" d="M10 10H14V14H10ZM8 16H16V17H8Z" />
      <path fill="#e7f6ff" fillRule="evenodd" d="M11 11H13V13H11ZM14 17H15V19H14Z" />
    </svg>
  );
}

/** 24x24 full-color GBA pixel energy gauge icon for the left Activity Rail (额度). */
export function PixelRailGaugeIcon({ className = 'h-6 w-6 shrink-0', ...rest }: PixelIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-icon="rail-gauge"
      data-rail-glyph="true"
      className={className}
      {...rest}
    >
      <path fill="#15263a" fillRule="evenodd" d="M3 5H20V6H21V9H23V16H21V18H20V19H3V18H2V17H1V7H2V6H3Z" />
      <path fill="#6f91a4" fillRule="evenodd" d="M3 7H19V8H20V16H19V18H3V17H2V8H3ZM21 10H22V15H21Z" />
      <path fill="#d6e8ec" fillRule="evenodd" d="M3 6H19V7H20V16H3V15H2V8H3Z" />
      <path fill="#ffffff" fillRule="evenodd" d="M4 6H17V7H4ZM2 8H3V13H2Z" />
      <path fill="#18364b" fillRule="evenodd" d="M4 8H18V9H19V15H18V16H4Z" />
      <path fill="#13ac80" fillRule="evenodd" d="M5 9H8V15H5ZM9 9H12V15H9ZM13 9H16V15H13Z" />
      <path fill="#6cf2a9" fillRule="evenodd" d="M5 9H8V12H5ZM9 9H12V12H9ZM13 9H16V12H13Z" />
      <path fill="#547487" fillRule="evenodd" d="M17 9H18V15H17Z" />
    </svg>
  );
}

/** 24x24 full-color GBA red Pokédex handheld icon for the left Activity Rail (精灵图鉴). */
export function PixelRailDexIcon({ className = 'h-6 w-6 shrink-0', ...rest }: PixelIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-icon="rail-dex"
      data-rail-glyph="true"
      className={className}
      {...rest}
    >
      <path fill="#2c2136" fillRule="evenodd" d="M5 1H18V2H20V21H19V22H18V23H5V22H3V3H4V2H5Z" />
      <path fill="#a93749" fillRule="evenodd" d="M5 2H18V3H19V21H5V20H4V3H5Z" />
      <path fill="#fa5960" fillRule="evenodd" d="M5 2H17V3H18V19H5V18H4V3H5Z" />
      <path fill="#ffa09a" fillRule="evenodd" d="M5 2H16V3H5ZM4 4H5V17H4Z" />
      <path fill="#69273b" fillRule="evenodd" d="M4 9H10V8H12V7H18V8H12V9H10V10H4ZM6 11H17V17H6ZM7 18H10V20H7ZM13 18H17V19H13Z" />
      <path fill="#ebf8f6" fillRule="evenodd" d="M6 3H9V4H10V7H9V8H6V7H5V4H6ZM7 11H16V16H7Z" />
      <path fill="#2577b7" fillRule="evenodd" d="M6 4H9V7H6ZM8 12H15V15H8Z" />
      <path fill="#85eeff" fillRule="evenodd" d="M6 4H8V6H6ZM9 12H15V14H9Z" />
      <path fill="#ffe47c" fillRule="evenodd" d="M12 4H14V6H12Z" />
      <path fill="#97f6b5" fillRule="evenodd" d="M15 4H17V6H15Z" />
    </svg>
  );
}

/** 24x24 full-color GBA pixel desktop terminal monitor icon for the left Activity Rail (终端). */
export function PixelRailTerminalIcon({ className = 'h-6 w-6 shrink-0', ...rest }: PixelIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-icon="rail-terminal"
      data-rail-glyph="true"
      className={className}
      {...rest}
    >
      <path fill="#192237" fillRule="evenodd" d="M3 3H20V4H21V17H20V18H15V19H20V20H22V22H1V20H3V19H8V18H3V17H2V4H3Z" />
      <path fill="#8393b8" fillRule="evenodd" d="M3 5H20V16H19V17H4V16H3ZM10 17H14V20H10ZM3 20H20V21H3Z" />
      <path fill="#d5e1ff" fillRule="evenodd" d="M4 4H19V5H20V15H3V5H4ZM5 19H18V20H5Z" />
      <path fill="#233450" fillRule="evenodd" d="M5 6H18V14H5Z" />
      <path fill="#65f6c0" fillRule="evenodd" d="M7 7H9V8H10V9H11V11H10V12H9V13H7V11H9V9H7ZM12 11H16V13H12Z" />
      <path fill="#5a76a2" fillRule="evenodd" d="M6 15H11V16H6Z" />
      <path fill="#baff91" fillRule="evenodd" d="M17 15H19V16H17Z" />
    </svg>
  );
}
