type ShellEmptyStateProps = {
  title: string;
  description: string;
};

/** Rendered by Shell in place of the terminal when no project is selected. */
export default function ShellEmptyState({ title, description }: ShellEmptyStateProps) {
  return (
    <div className="flex h-full items-center justify-center bg-[var(--surface-rail)] p-6">
      <div className="friday-gba-card max-w-sm px-6 py-5 text-center">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {description && <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{description}</p>}
      </div>
    </div>
  );
}
