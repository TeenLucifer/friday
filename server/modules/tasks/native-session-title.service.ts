import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type NativeSessionTitleSyncResult = {
  attempted: boolean;
  synced: boolean;
  provider: string;
  error?: string;
};

export type SyncNativeSessionTitleInput = {
  provider: string;
  sessionId: string;
  title: string;
};

export type SyncNativeSessionTitleOptions = {
  agyDataDir?: string;
  codexHome?: string;
  claudeProjectsDir?: string;
  now?: () => Date;
  logger?: Pick<Console, 'warn'>;
};

const SAFE_SESSION_ID_DISALLOWED = /[\\/\0]/;

function isSafeSessionId(sessionId: string): boolean {
  return Boolean(sessionId) && !SAFE_SESSION_ID_DISALLOWED.test(sessionId) && !sessionId.includes('..');
}

/** Escapes a string literal for protobuf text format (.pbtxt) double-quoted values. */
export function escapePbtxtString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

/** Counts net brace delta on a pbtxt line while ignoring braces inside quotes and `#` comments. */
function countPbtxtBraceDelta(line: string): number {
  let delta = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '#') break;
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') delta += 1;
    else if (ch === '}') delta -= 1;
  }

  return delta;
}

/**
 * Updates, inserts, or removes the top-level `title: "..."` field in a protobuf text file (.pbtxt)
 * while preserving all other fields, comments, and nested message blocks.
 */
export function updatePbtxtTitle(content: string, nextTitle: string | null): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const rawLines = normalized.length === 0 ? [] : normalized.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const formattedLine = nextTitle !== null ? `title: "${escapePbtxtString(nextTitle)}"` : null;
  const outputLines: string[] = [];
  let depth = 0;
  let replaced = false;

  for (const line of rawLines) {
    const isTopLevelTitle = depth === 0 && /^\s*title\s*:/.test(line);
    if (isTopLevelTitle) {
      if (formattedLine !== null && !replaced) {
        outputLines.push(formattedLine);
        replaced = true;
      }
      // If clearing (formattedLine === null) or duplicate top-level title, omit this line.
    } else {
      outputLines.push(line);
    }

    depth = Math.max(0, depth + countPbtxtBraceDelta(line));
  }

  if (formattedLine !== null && !replaced) {
    outputLines.unshift(formattedLine);
  }

  return outputLines.length > 0 ? `${outputLines.join('\n')}\n` : '';
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function appendJsonLine(filePath: string, jsonLine: string): Promise<void> {
  let prefix = '';
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > 0) {
      const handle = await fs.open(filePath, 'r');
      try {
        const tail = Buffer.alloc(1);
        await handle.read(tail, 0, 1, stat.size - 1);
        if (tail[0] !== 0x0a) {
          prefix = '\n';
        }
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error;
    }
  }

  await fs.appendFile(filePath, `${prefix}${jsonLine}\n`, 'utf8');
}

async function findClaudeSessionJsonl(
  dir: string,
  targetFilename: string,
  maxDepth = 3,
): Promise<string | null> {
  if (maxDepth < 0) return null;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && entry.name === targetFilename) {
      return path.join(dir, entry.name);
    }
  }
  if (maxDepth === 0) return null;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const found = await findClaudeSessionJsonl(path.join(dir, entry.name), targetFilename, maxDepth - 1);
    if (found) return found;
  }
  return null;
}

/**
 * Best-effort synchronization of a renamed session title back into the underlying
 * AGY / Codex / Claude native metadata store. Never throws.
 */
export async function syncNativeSessionTitle(
  input: SyncNativeSessionTitleInput,
  options: SyncNativeSessionTitleOptions = {},
): Promise<NativeSessionTitleSyncResult> {
  const provider = String(input.provider || '').trim().toLowerCase();
  const sessionId = String(input.sessionId || '').trim();
  const trimmedTitle = typeof input.title === 'string' ? input.title.trim() : '';
  const logger = options.logger ?? console;

  if (!isSafeSessionId(sessionId)) {
    return { attempted: false, synced: false, provider, error: 'Invalid session ID' };
  }

  if (provider !== 'agy' && provider !== 'codex' && provider !== 'claude') {
    return { attempted: false, synced: false, provider };
  }

  try {
    if (provider === 'agy') {
      const agyDataDir = options.agyDataDir
        ?? process.env.ANTIGRAVITY_CLI_DIR
        ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
      if (!(await directoryExists(agyDataDir))) {
        return { attempted: true, synced: false, provider, error: 'AGY data directory not found' };
      }

      const annotationsDir = path.join(agyDataDir, 'annotations');
      const pbtxtPath = path.join(annotationsDir, `${sessionId}.pbtxt`);

      let existingContent = '';
      let fileExists = true;
      try {
        existingContent = await fs.readFile(pbtxtPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          fileExists = false;
        } else {
          throw error;
        }
      }

      if (!trimmedTitle) {
        if (!fileExists) {
          return { attempted: true, synced: true, provider };
        }
        const updated = updatePbtxtTitle(existingContent, null);
        await fs.writeFile(pbtxtPath, updated, 'utf8');
        return { attempted: true, synced: true, provider };
      }

      await fs.mkdir(annotationsDir, { recursive: true });
      const updated = updatePbtxtTitle(existingContent, trimmedTitle);
      await fs.writeFile(pbtxtPath, updated, 'utf8');
      return { attempted: true, synced: true, provider };
    }

    if (provider === 'codex') {
      if (!trimmedTitle) {
        return { attempted: false, synced: false, provider };
      }
      const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
      if (!(await directoryExists(codexHome))) {
        return { attempted: true, synced: false, provider, error: 'Codex directory not found' };
      }

      const indexPath = path.join(codexHome, 'session_index.jsonl');
      const now = options.now ? options.now() : new Date();
      const entry = JSON.stringify({
        id: sessionId,
        thread_name: trimmedTitle,
        updated_at: now.toISOString(),
      });
      await appendJsonLine(indexPath, entry);
      return { attempted: true, synced: true, provider };
    }

    // provider === 'claude'
    if (!trimmedTitle) {
      return { attempted: false, synced: false, provider };
    }
    const claudeProjectsDir = options.claudeProjectsDir
      ?? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
    if (!(await directoryExists(claudeProjectsDir))) {
      return { attempted: true, synced: false, provider, error: 'Claude projects directory not found' };
    }

    const sessionJsonlPath = await findClaudeSessionJsonl(claudeProjectsDir, `${sessionId}.jsonl`);
    if (!sessionJsonlPath) {
      return {
        attempted: true,
        synced: false,
        provider,
        error: `Claude session file "${sessionId}.jsonl" not found`,
      };
    }

    const entry = JSON.stringify({
      type: 'custom-title',
      customTitle: trimmedTitle,
      sessionId,
    });
    await appendJsonLine(sessionJsonlPath, entry);
    return { attempted: true, synced: true, provider };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`[tasks] Failed to sync native ${provider} session title for ${sessionId}: ${message}`);
    return {
      attempted: true,
      synced: false,
      provider,
      error: message,
    };
  }
}
