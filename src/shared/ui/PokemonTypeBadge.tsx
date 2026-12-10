const POKEMON_TYPE_STYLES: Readonly<Record<string, string>> = {
  一般: 'border-stone-400/45 bg-stone-500/12 text-stone-700 dark:text-stone-300',
  火: 'border-orange-500/45 bg-orange-500/12 text-orange-700 dark:text-orange-300',
  水: 'border-sky-500/45 bg-sky-500/12 text-sky-700 dark:text-sky-300',
  草: 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  电: 'border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  冰: 'border-cyan-500/45 bg-cyan-500/12 text-cyan-700 dark:text-cyan-300',
  格斗: 'border-red-500/45 bg-red-500/12 text-red-700 dark:text-red-300',
  毒: 'border-purple-500/45 bg-purple-500/12 text-purple-700 dark:text-purple-300',
  地面: 'border-yellow-600/45 bg-yellow-600/12 text-yellow-800 dark:text-yellow-300',
  飞行: 'border-indigo-400/45 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
  超能力: 'border-pink-500/45 bg-pink-500/12 text-pink-700 dark:text-pink-300',
  虫: 'border-lime-600/45 bg-lime-500/12 text-lime-800 dark:text-lime-300',
  岩石: 'border-amber-700/45 bg-amber-700/12 text-amber-900 dark:text-amber-200',
  幽灵: 'border-violet-500/45 bg-violet-500/12 text-violet-700 dark:text-violet-300',
  龙: 'border-blue-600/45 bg-blue-600/12 text-blue-700 dark:text-blue-300',
  恶: 'border-neutral-500/45 bg-neutral-600/12 text-neutral-700 dark:text-neutral-300',
  钢: 'border-slate-400/45 bg-slate-500/12 text-slate-700 dark:text-slate-300',
  妖精: 'border-rose-400/45 bg-rose-500/12 text-rose-700 dark:text-rose-300',
};

const FALLBACK_TYPE_STYLE = 'border-border/70 bg-muted/60 text-muted-foreground';

export type PokemonTypeBadgeProps = {
  type: string;
  className?: string;
};

/** Lightweight pixel-styled badge for one official zh-Hans Pokémon type. */
export function PokemonTypeBadge({ type, className = '' }: PokemonTypeBadgeProps) {
  const toneClass = POKEMON_TYPE_STYLES[type] ?? FALLBACK_TYPE_STYLE;
  return (
    <span
      data-pokemon-type={type}
      className={`inline-flex shrink-0 items-center rounded-[2px] border px-1.5 py-0.5 text-[10px] font-medium leading-none ${toneClass} ${className}`.trim()}
    >
      {type}
    </span>
  );
}
