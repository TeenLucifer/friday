import { isObsidianShinyForm } from '@shared/pokemonMega';
import type { AgentHeroMegaForm } from '@/modules/agents/types';

export type HeroCardMegaTheme =
  | 'normal'
  | 'mega-x'
  | 'mega-y'
  | 'primal-groudon'
  | 'primal-kyogre'
  | 'shiny-obsidian'
  | 'mega-shiny-obsidian'
  | 'shiny-starlight'
  | 'mega-shiny-starlight';

export function resolveHeroCardMegaTheme(
  megaForm: AgentHeroMegaForm | null | undefined,
  isShiny = false,
  basePokemonId?: number | null,
): HeroCardMegaTheme {
  if (isShiny) {
    const effectiveBaseId = basePokemonId ?? megaForm?.basePokemonId ?? null;
    const useObsidian =
      effectiveBaseId == null
      || isObsidianShinyForm(effectiveBaseId, megaForm?.formId ?? null);
    if (useObsidian) {
      return megaForm ? 'mega-shiny-obsidian' : 'shiny-obsidian';
    }
    return megaForm ? 'mega-shiny-starlight' : 'shiny-starlight';
  }
  if (!megaForm) return 'normal';
  if (megaForm.kind === 'primal') {
    return megaForm.formId === 10077 ? 'primal-kyogre' : 'primal-groudon';
  }
  return megaForm.variant === 'y' ? 'mega-y' : 'mega-x';
}

export const HERO_MEGA_THEME_STYLES: Record<
  HeroCardMegaTheme,
  {
    outerShell: string;
    barShell: string;
    stage: string;
    platform: string;
    stageHeader: string;
  }
> = {
  normal: {
    outerShell: 'bg-[var(--surface-hairline)] dark:bg-[#3c4553]',
    barShell: 'bg-[var(--surface-hairline)] dark:bg-[#3c4553]',
    stage:
      '[--hero-s1:var(--gba-stage-base,#EAF4FF)] [--hero-s2:#C2E1FF] [--hero-scan:rgba(111,171,228,0.15)] dark:[--hero-s1:#172641] dark:[--hero-s2:#204479] dark:[--hero-scan:rgba(124,185,255,0.06)]',
    platform:
      'border-white/60 bg-[#a9c7e7]/25 shadow-[inset_0_6px_#8ebdea,inset_0_12px_rgba(255,255,255,0.6)] dark:border-[#6faaff]/25 dark:bg-[#233955] dark:shadow-[inset_0_6px_#2b5589,inset_0_12px_rgba(111,170,255,0.23)]',
    stageHeader: 'text-[#2055AC] dark:text-[#9CCFFF]',
  },
  'mega-x': {
    outerShell: 'bg-sky-400 dark:bg-[#38BDF8]',
    barShell: 'bg-sky-400/85 dark:bg-[#38BDF8]/85',
    stage:
      '[--hero-s1:#DEF1FF] [--hero-s2:#A8D3FF] [--hero-scan:rgba(56,189,248,0.18)] dark:[--hero-s1:#122E64] dark:[--hero-s2:#0E1C3D] dark:[--hero-scan:rgba(56,189,248,0.10)]',
    platform:
      'border-sky-200/70 bg-[#96c5ef]/25 shadow-[inset_0_6px_#74b2ea,inset_0_12px_rgba(235,248,255,0.6)] dark:border-sky-400/30 dark:bg-[#1a3460] dark:shadow-[inset_0_6px_#234f8c,inset_0_12px_rgba(56,189,248,0.22)]',
    stageHeader: 'text-[#0369A1] dark:text-[#7DD3FC]',
  },
  'mega-y': {
    outerShell: 'bg-rose-500 dark:bg-[#F43F5E]',
    barShell: 'bg-rose-400/90 dark:bg-[#F43F5E]/85',
    stage:
      '[--hero-s1:#FFE6EE] [--hero-s2:#FFC4D6] [--hero-scan:rgba(244,63,94,0.16)] dark:[--hero-s1:#3D1230] dark:[--hero-s2:#180D24] dark:[--hero-scan:rgba(244,63,94,0.10)]',
    platform:
      'border-rose-200/70 bg-[#e8a8be]/25 shadow-[inset_0_6px_#e089a9,inset_0_12px_rgba(255,240,246,0.55)] dark:border-rose-400/30 dark:bg-[#36172d] dark:shadow-[inset_0_6px_#591f46,inset_0_12px_rgba(244,63,94,0.20)]',
    stageHeader: 'text-[#BE123C] dark:text-[#FDA4AF]',
  },
  'primal-groudon': {
    outerShell: 'bg-amber-400 dark:bg-[#F59E0B]',
    barShell: 'bg-amber-400/90 dark:bg-[#F59E0B]/85',
    stage:
      '[--hero-s1:#FFE9E0] [--hero-s2:#FFC9B5] [--hero-scan:rgba(245,158,11,0.16)] dark:[--hero-s1:#4A1818] dark:[--hero-s2:#1E1118] dark:[--hero-scan:rgba(245,158,11,0.10)]',
    platform:
      'border-amber-200/70 bg-[#e8a898]/25 shadow-[inset_0_6px_#e28e78,inset_0_12px_rgba(255,244,235,0.55)] dark:border-amber-400/25 dark:bg-[#3d1c20] dark:shadow-[inset_0_6px_#5e2422,inset_0_12px_rgba(245,158,11,0.18)]',
    stageHeader: 'text-[#9A3412] dark:text-[#FDBA74]',
  },
  'primal-kyogre': {
    outerShell: 'bg-gradient-to-br from-cyan-400 via-sky-400 to-amber-400',
    barShell: 'bg-gradient-to-r from-cyan-400/90 via-sky-400/90 to-amber-400/90',
    stage:
      '[--hero-s1:#DBF5FF] [--hero-s2:#9EDBF7] [--hero-scan:rgba(6,182,212,0.18)] dark:[--hero-s1:#0C2D4D] dark:[--hero-s2:#07172B] dark:[--hero-scan:rgba(34,211,238,0.10)]',
    platform:
      'border-cyan-200/70 bg-[#8ed0e8]/25 shadow-[inset_0_6px_#67b7d8,inset_0_12px_rgba(230,250,255,0.55)] dark:border-cyan-400/30 dark:bg-[#11324d] dark:shadow-[inset_0_6px_#164e63,inset_0_12px_rgba(34,211,238,0.22)]',
    stageHeader: 'text-[#0E7490] dark:text-[#67E8F9]',
  },
  'shiny-obsidian': {
    outerShell:
      'bg-gradient-to-br from-zinc-800 via-amber-500/85 to-zinc-900 dark:from-amber-400/85 dark:via-zinc-700 dark:to-rose-500/75',
    barShell:
      'bg-gradient-to-r from-zinc-700/90 via-amber-500/85 to-zinc-800/90 dark:from-amber-400/80 dark:via-zinc-600 dark:to-amber-500/80',
    stage:
      '[--hero-s1:#3D3A37] [--hero-s2:#15161D] [--hero-scan:rgba(251,191,36,0.11)] dark:[--hero-s1:#2F2C2A] dark:[--hero-s2:#0A0B10] dark:[--hero-scan:rgba(251,191,36,0.10)]',
    platform:
      'border-amber-300/45 bg-[#23201c]/70 shadow-[inset_0_6px_#4b3d22,inset_0_12px_rgba(251,191,36,0.24)] dark:border-amber-400/40 dark:bg-[#191715] dark:shadow-[inset_0_6px_#44351b,inset_0_12px_rgba(251,191,36,0.24)]',
    stageHeader: 'text-[#FCD34D] dark:text-[#FDE68A]',
  },
  'mega-shiny-obsidian': {
    outerShell:
      'bg-gradient-to-br from-amber-300 via-yellow-400 to-rose-500 dark:from-amber-300 dark:via-yellow-400 dark:to-rose-500',
    barShell: 'bg-gradient-to-r from-amber-400/95 via-yellow-300/95 to-rose-500/90',
    stage:
      '[--hero-s1:#4A3B24] [--hero-s2:#120F17] [--hero-scan:rgba(251,191,36,0.16)] dark:[--hero-s1:#3F301B] dark:[--hero-s2:#09080E] dark:[--hero-scan:rgba(251,191,36,0.14)]',
    platform:
      'border-amber-300/65 bg-[#2a2117]/75 shadow-[inset_0_6px_#78521c,inset_0_12px_rgba(253,224,71,0.34)] dark:border-amber-300/55 dark:bg-[#221912] dark:shadow-[inset_0_6px_#6b4516,inset_0_12px_rgba(253,224,71,0.32)]',
    stageHeader: 'text-[#FDE047] dark:text-[#FEF08A]',
  },
  'shiny-starlight': {
    outerShell:
      'bg-gradient-to-br from-amber-400 via-yellow-300 to-amber-500 dark:from-amber-300/90 dark:via-yellow-400/85 dark:to-amber-500/85',
    barShell:
      'bg-gradient-to-r from-amber-400/90 via-yellow-300/90 to-amber-500/90 dark:from-amber-300/85 dark:via-yellow-400/85 dark:to-amber-500/85',
    stage:
      '[--hero-s1:#FFF8E2] [--hero-s2:#F4DC9A] [--hero-scan:rgba(217,119,6,0.12)] dark:[--hero-s1:#2D273E] dark:[--hero-s2:#131325] dark:[--hero-scan:rgba(251,191,36,0.10)]',
    platform:
      'border-amber-200/80 bg-[#e8cf8e]/30 shadow-[inset_0_6px_#dfb962,inset_0_12px_rgba(255,250,235,0.65)] dark:border-amber-300/35 dark:bg-[#232035] dark:shadow-[inset_0_6px_#4a3c22,inset_0_12px_rgba(251,191,36,0.22)]',
    stageHeader: 'text-[#9A5B00] dark:text-[#FDE68A]',
  },
  'mega-shiny-starlight': {
    outerShell:
      'bg-gradient-to-br from-amber-300 via-fuchsia-400 to-cyan-400 dark:from-amber-300 dark:via-fuchsia-400 dark:to-cyan-400',
    barShell: 'bg-gradient-to-r from-amber-400/95 via-fuchsia-400/90 to-cyan-400/90',
    stage:
      '[--hero-s1:#FFF1D6] [--hero-s2:#E6CEFF] [--hero-scan:rgba(217,119,6,0.14)] dark:[--hero-s1:#332347] dark:[--hero-s2:#110D1F] dark:[--hero-scan:rgba(251,191,36,0.13)]',
    platform:
      'border-amber-200/80 bg-[#dfc6e8]/30 shadow-[inset_0_6px_#cfa5df,inset_0_12px_rgba(255,248,235,0.65)] dark:border-amber-300/45 dark:bg-[#281c3a] dark:shadow-[inset_0_6px_#5e3b6b,inset_0_12px_rgba(253,224,71,0.26)]',
    stageHeader: 'text-[#92400E] dark:text-[#FDE047]',
  },
};

export const RUNTIME_BUSY_LOCK_TITLE = '正在处理任务，完成后可切换';
