import type { Database } from 'better-sqlite3';

/** Returns true when a SQLite table with the given name exists in `sqlite_master`. */
export function tableExists(db: Database, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name?: string } | undefined;
  return Boolean(row?.name);
}

/** Escapes SQLite `LIKE` wildcard characters (`\`, `%`, `_`) using `\` as the escape character. */
export function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
