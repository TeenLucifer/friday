import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Header stamped at the top of FRIDAY-managed rules mirror files (`CLAUDE.md`, `GEMINI.md`).
 * Any pre-existing file lacking this header is treated as user-authored and backed up before writing.
 */
export const MANAGED_RULES_MIRROR_HEADER = '<!-- friday:managed-rules-mirror:AGENTS.md -->';

const PROVIDER_RULES_MIRROR_MAP: Record<string, string> = {
  claude: 'CLAUDE.md',
  gemini: 'GEMINI.md',
};

const ALL_MANAGED_MIRROR_FILENAMES = ['CLAUDE.md', 'GEMINI.md'] as const;

export type SyncWorkspaceRulesResult = {
  synced: boolean;
  mirrorFilename: string | null;
  mirrorPath: string | null;
  backupPath: string | null;
  reason?: 'no_mirror_needed' | 'missing_agents_md' | 'synced';
};

/** Returns the mirror filename required by a provider (`CLAUDE.md` / `GEMINI.md`), or `null` if none. */
export function resolveProviderRulesMirrorFilename(provider: string | null | undefined): string | null {
  const normalized = (provider ?? '').trim().toLowerCase();
  return PROVIDER_RULES_MIRROR_MAP[normalized] ?? null;
}

/** Checks whether a rules file's text starts with the FRIDAY managed mirror header. */
export function isManagedRulesMirrorContent(content: string): boolean {
  const withoutBom = content.startsWith('\uFEFF') ? content.slice(1) : content;
  return withoutBom.startsWith(MANAGED_RULES_MIRROR_HEADER);
}

/** Builds the mirrored file content from the canonical `AGENTS.md` source text. */
export function buildManagedRulesMirrorContent(agentsMdContent: string): string {
  const withoutBom = agentsMdContent.startsWith('\uFEFF') ? agentsMdContent.slice(1) : agentsMdContent;
  return `${MANAGED_RULES_MIRROR_HEADER}\n\n${withoutBom}`;
}

async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`,
  );
  try {
    await fs.writeFile(tempPath, content, 'utf8');
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function backupExistingFileNoClobber(filePath: string, nowMs: () => number): Promise<string> {
  const ts = nowMs();
  let backupPath = `${filePath}.bak.${ts}`;
  try {
    await fs.lstat(backupPath);
    backupPath = `${filePath}.bak.${ts}.${crypto.randomBytes(2).toString('hex')}`;
  } catch {
    // Expected: backup target does not exist yet.
  }
  const existingContent = await fs.readFile(filePath, 'utf8');
  await atomicWriteUtf8(backupPath, existingContent);
  return backupPath;
}

/**
 * Synchronizes an agent workspace's canonical `AGENTS.md` into the provider-specific rules mirror
 * (`CLAUDE.md` for Claude Code, `GEMINI.md` for Gemini CLI) using atomic file copy (zero symlinks
 * for Windows compatibility). Pre-existing hand-written files lacking the FRIDAY managed header are
 * backed up to `<file>.bak.<ts>` before writing.
 */
export async function syncWorkspaceRulesFile(
  workspaceDir: string,
  provider: string,
  options?: { now?: () => number },
): Promise<SyncWorkspaceRulesResult> {
  const mirrorFilename = resolveProviderRulesMirrorFilename(provider);
  if (!mirrorFilename) {
    return {
      synced: false,
      mirrorFilename: null,
      mirrorPath: null,
      backupPath: null,
      reason: 'no_mirror_needed',
    };
  }

  const resolvedWorkspace = path.resolve(workspaceDir);
  const agentsMdPath = path.join(resolvedWorkspace, 'AGENTS.md');
  let agentsMdContent: string;
  try {
    agentsMdContent = await fs.readFile(agentsMdPath, 'utf8');
  } catch {
    return {
      synced: false,
      mirrorFilename,
      mirrorPath: path.join(resolvedWorkspace, mirrorFilename),
      backupPath: null,
      reason: 'missing_agents_md',
    };
  }

  const mirrorPath = path.join(resolvedWorkspace, mirrorFilename);
  let backupPath: string | null = null;

  try {
    const stat = await fs.lstat(mirrorPath);
    if (stat.isFile() || stat.isSymbolicLink()) {
      let existingContent = '';
      try {
        existingContent = await fs.readFile(mirrorPath, 'utf8');
      } catch {
        existingContent = '';
      }
      // If it's a legacy symlink pointing directly to AGENTS.md, replace it cleanly with a managed copy.
      let pointsToAgentsMd = false;
      if (stat.isSymbolicLink()) {
        try {
          const target = await fs.realpath(mirrorPath);
          const realAgentsMd = await fs.realpath(agentsMdPath);
          pointsToAgentsMd = target === realAgentsMd;
        } catch {
          pointsToAgentsMd = false;
        }
      }
      if (!pointsToAgentsMd && existingContent.length > 0 && !isManagedRulesMirrorContent(existingContent)) {
        backupPath = await backupExistingFileNoClobber(mirrorPath, options?.now ?? (() => Date.now()));
      }
    }
  } catch {
    // Mirror file does not exist yet — no backup needed.
  }

  const nextContent = buildManagedRulesMirrorContent(agentsMdContent);
  await atomicWriteUtf8(mirrorPath, nextContent);

  return {
    synced: true,
    mirrorFilename,
    mirrorPath,
    backupPath,
    reason: 'synced',
  };
}

/**
 * Refreshes any existing FRIDAY-managed rules mirror files (`CLAUDE.md`, `GEMINI.md`) inside
 * `workspaceDir` after `AGENTS.md` has been edited. Never creates new mirrors or overwrites
 * hand-written files lacking `MANAGED_RULES_MIRROR_HEADER`.
 */
export async function refreshManagedRulesMirrors(workspaceDir: string): Promise<string[]> {
  const resolvedWorkspace = path.resolve(workspaceDir);
  const agentsMdPath = path.join(resolvedWorkspace, 'AGENTS.md');
  let agentsMdContent: string;
  try {
    agentsMdContent = await fs.readFile(agentsMdPath, 'utf8');
  } catch {
    return [];
  }

  const nextContent = buildManagedRulesMirrorContent(agentsMdContent);
  const refreshed: string[] = [];

  for (const filename of ALL_MANAGED_MIRROR_FILENAMES) {
    const mirrorPath = path.join(resolvedWorkspace, filename);
    try {
      const stat = await fs.lstat(mirrorPath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const existing = await fs.readFile(mirrorPath, 'utf8');
      if (!isManagedRulesMirrorContent(existing)) continue;
      if (existing !== nextContent) {
        await atomicWriteUtf8(mirrorPath, nextContent);
      }
      refreshed.push(filename);
    } catch {
      // Mirror does not exist or is unreadable — skip cleanly.
    }
  }

  return refreshed;
}
