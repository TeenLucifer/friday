/** Event dispatched (e.g. from ⌘K Command Palette) to close open panels and reveal the Lakeside Home stage. */
export const FRIDAY_RETURN_HOME_EVENT = 'friday:return-home';

export type LakesidePalette = {
  isDark: boolean;
  /** Top sky band fills (9 horizontal stepped bands from top to horizon). */
  sky: readonly [string, string, string, string, string, string, string, string, string];
  /** Sun / crescent moon fill. */
  celestial: string;
  /** Cloud shadow & highlight fills. */
  cloudShade: string;
  cloudTop: string;
  /** Far mountain ridge base, lit slope, and snow/ice peak highlight. */
  farPeak: string;
  farPeakLit: string;
  farPeakSnow: string;
  /** Near mountain ridge base & lit slope. */
  nearPeak: string;
  nearPeakLit: string;
  /** Lake water 5 horizontal depth bands + shimmer + moon/sun reflection. */
  water: readonly [string, string, string, string, string];
  waterShimmer: string;
  waterReflect: string;
  /** Distant pine forest left & right shores. */
  shoreFarLeft: string;
  shoreFarRight: string;
  /** Foreground dark pines + lighthouse ink, roof, and window glow/glass. */
  ink: string;
  roof: string;
  glow: string;
  /** Foreground grass bank edge, highlight grass, and far-side foreground tree ink. */
  edge: string;
  green: string;
  sideTreeInk: string;
  /** Fallback surface-chat fill if CSS variable isn't resolved yet. */
  fallbackBase: string;
  /** Softened 4-step grass-to-canvas transition bands in light mode (empty in dark mode). */
  bankTints: readonly string[];
  /** Starfield colors (dark mode only). */
  starDust: readonly [string, string, string];
  starCross: string;
  starGold: string;
  /** Ground shadow beneath each standing Pokémon sprite. */
  spriteShadow: string;
};

/** Dark starry lighthouse lakeside palette (locked v3.4.4 night baseline). */
export const LAKESIDE_DARK_PALETTE: LakesidePalette = {
  isDark: true,
  sky: [
    '#101217',
    '#11141c',
    '#141a27',
    '#172136',
    '#1b2b44',
    '#203754',
    '#294668',
    '#335878',
    '#497594',
  ],
  celestial: '#fff1bf',
  cloudShade: '#304566',
  cloudTop: '#3b5374',
  farPeak: '#2b4261',
  farPeakLit: '#466282',
  farPeakSnow: '#7597b0',
  nearPeak: '#203555',
  nearPeakLit: '#283f60',
  water: ['#476886', '#375572', '#304c69', '#29405a', '#203347'],
  waterShimmer: '#527696',
  waterReflect: '#d8ba8c',
  shoreFarLeft: '#1a2b40',
  shoreFarRight: '#1d3047',
  ink: '#111e30',
  roof: '#405d7a',
  glow: '#ffcf80',
  edge: '#294356',
  green: '#487583',
  sideTreeInk: '#132131',
  fallbackBase: '#111215',
  bankTints: [],
  starDust: ['#344867', '#55718d', '#a6c2db'],
  starCross: '#a0b9d3',
  starGold: '#ffda8c',
  spriteShadow: 'rgba(8, 20, 31, 0.72)',
};

/** Light Daylight A (`晴空暖阳`) palette seamlessly fading into `--surface-chat` (`#F3F6FA`). */
export const LAKESIDE_LIGHT_PALETTE: LakesidePalette = {
  isDark: false,
  sky: [
    '#83cafa',
    '#91d3ff',
    '#a0ddff',
    '#b2e6ff',
    '#c0edff',
    '#cef3ff',
    '#ddfaff',
    '#e4faff',
    '#fffbdc',
  ],
  celestial: '#ffe790',
  cloudShade: '#dcf4ff',
  cloudTop: '#ffffff',
  farPeak: '#84b7da',
  farPeakLit: '#b1d6ed',
  farPeakSnow: '#f3ffff',
  nearPeak: '#5daeb6',
  nearPeakLit: '#8fcfc7',
  water: ['#76ceeb', '#58bce1', '#48b5dc', '#38a7d3', '#3099c7'],
  waterShimmer: '#a4e8fa',
  waterReflect: '#fff8c8',
  shoreFarLeft: '#429779',
  shoreFarRight: '#419678',
  ink: '#246b68',
  roof: '#e47949',
  glow: '#b0f6ff',
  edge: '#75b746',
  green: '#bfe976',
  sideTreeInk: '#256f5b',
  fallbackBase: '#F3F6FA',
  bankTints: ['#cae99b', '#e1f4ca', '#eff9ec', '#f3f6fa'],
  starDust: ['#83cafa', '#83cafa', '#83cafa'],
  starCross: '#83cafa',
  starGold: '#ffe790',
  spriteShadow: 'rgba(22, 92, 69, 0.36)',
};

/**
 * Tiered integer pixel scale by main-area net width (Deoxys verified bounds so the lighthouse
 * at center-167px is never clipped on 960px split-screens while keeping crisp square pixels).
 * - `>= 1040px`: `3x`
 * - `700..1039px`: `2x`
 * - `< 700px`: `1x`
 */
export function computeLakesidePixelScale(containerWidthPx: number): 1 | 2 | 3 {
  if (!Number.isFinite(containerWidthPx) || containerWidthPx <= 0) return 3;
  if (containerWidthPx >= 1040) return 3;
  if (containerWidthPx >= 700) return 2;
  return 1;
}
