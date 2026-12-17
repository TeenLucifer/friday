import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { readHandoffSource } from '@/modules/agents/services/handoff-extractor.service.js';
import type { WorkbenchAgentsRepository } from '@/modules/database/index.js';
import { getProviderAdapter, resolvePiSessionFilePath, validateSafeSessionId } from '@/modules/providers/index.js';
import { resolveClaudeProjectDirs } from '@/modules/websocket/index.js';
import { normalizeProjectPath } from '@/shared/index.js';

async function inspect(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function scopedFiles(provider: string, id: string, cwd: string, claudeConfigDir?: string): string[] {
  if (provider === 'pi') return [resolvePiSessionFilePath(id, cwd)];
  if (provider === 'claude') {
    return resolveClaudeProjectDirs(cwd, { claudeConfigDir }).map(dir => path.join(dir, id + '.jsonl'));
  }
  return [];
}

/** Resolve the same native file for reset, switch and history. Never search sibling Claude/Pi buckets. */
export async function resolveAgentTranscript(provider: string, id: string, cwd: string, claudeConfigDir?: string) {
  if (!cwd || !path.isAbsolute(cwd) || !id || validateSafeSessionId(id) !== id) return null;
  const files = scopedFiles(provider, id, cwd, claudeConfigDir);
  for (const file of files) {
    if ((await inspect(file))?.isFile()) return file;
  }
  if (files.length) return null;
  return (await getProviderAdapter(provider)?.resolveTranscriptPath(id, cwd)) ?? null;
}

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function ensureDirectory(dir: string) {
  const current = await inspect(dir);
  if (current && !current.isDirectory()) throw new Error('目录冲突或软链：' + dir);
  if (!current) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

// Preserve older coordinator config without importing another person's session or linking outside the workspace.
async function copyMissing(source: string, target: string) {
  const info = await inspect(source);
  if (!info || info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await ensureDirectory(target);
    for (const name of await fs.readdir(source)) {
      await copyMissing(path.join(source, name), path.join(target, name));
    }
  } else if (info.isFile() && !await inspect(target)) {
    await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  }
}

async function copyTranscript(provider: string, id: string, source: string, target: string) {
  for (const file of [source, target]) {
    const dir = path.dirname(file);
    for (const parent of [path.dirname(dir), dir]) {
      if ((await inspect(parent))?.isSymbolicLink()) throw new Error('会话目录为软链：' + parent);
    }
  }
  await readHandoffSource(provider, id, source);
  if (!path.relative(source, target)) return;
  await ensureDirectory(path.dirname(target));
  const current = await inspect(target);
  if (current) {
    if (!current.isFile() || await digest(source) !== await digest(target)) {
      throw new Error('目标已有不同的会话原文，未覆盖');
    }
  } else {
    await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  }
  if (provider === 'claude') {
    await copyMissing(path.join(path.dirname(source), id), path.join(path.dirname(target), id));
  }
}

type MigrationOptions = {
  workbenchRoot: string;
  nodeId: string;
  agentsRepository: WorkbenchAgentsRepository;
  claudeConfigDir?: string;
  preTrustClaudeDir: (cwd: string) => unknown;
  preTrustCodexDir?: (cwd: string) => unknown;
  assertValidAgentId: (id: string) => string;
};

/** Startup-only migration. Validate ownership before copying, then commit all metadata in one transaction. */
export async function migrateAgentWorkspaces(options: MigrationOptions) {
  const { workbenchRoot, nodeId, agentsRepository: repo, claudeConfigDir } = options;
  const root = path.join(workbenchRoot, 'agents');
  const legacy = path.join(workbenchRoot, 'tasks', '_friday');
  const owners = new Map<string, string>();
  const plans = repo.listAgents({ nodeId, includeArchived: true }).map(agent => {
    const workspace = normalizeProjectPath(path.join(root, options.assertValidAgentId(agent.id)));
    const sessions = repo.workspaceSessions(agent);
    for (const { provider, sessionId, index } of sessions) {
      const nativeId = index?.nativeId || sessionId;
      const key = JSON.stringify([provider, provider === 'codex' ? nativeId.toLowerCase() : nativeId]);
      const existing = owners.get(key);
      if (existing && existing !== agent.id) {
        throw new Error(`会话归属冲突：${existing} / ${agent.id} (${provider} ${nativeId})`);
      }
      owners.set(key, agent.id);
    }
    return { agent, workspace, sessions };
  });
  const commits: Array<() => void> = [];
  const migratedAgentIds: string[] = [];
  const migratedCoordinatorAgentIds: string[] = [];
  for (const { agent, workspace, sessions } of plans) {
    const moved = agent.launchCwd !== workspace || agent.workspaceDir !== workspace;
    const changes: Parameters<typeof repo.applyWorkspaceMigration>[2] = [];
    try {
      if ((await inspect(root))?.isSymbolicLink() || (await inspect(workspace))?.isSymbolicLink()) {
        throw new Error('个人目录不可为软链');
      }
      if (agent.workspaceDir && (!path.isAbsolute(agent.workspaceDir) || path.relative(agent.workspaceDir, workspace))) {
        throw new Error('个人档案目录与人员 ID 不符，需要先核对个人文件');
      }
      for (const { provider, sessionId, index, transcripts } of sessions) {
        const nativeId = index?.nativeId || sessionId;
        if (validateSafeSessionId(nativeId) !== nativeId) throw new Error('原生会话号无效');
        const targets = scopedFiles(provider, nativeId, workspace, claudeConfigDir);
        const known = [...new Set([...transcripts, ...(index?.jsonlPath ? [index.jsonlPath] : [])])];
        const oldFiles = known.filter(file => !targets.some(target => !path.relative(target, file)));
        const staleIndex = index && index.projectPath !== workspace;
        if (!moved && !staleIndex && nativeId === sessionId && !(targets.length && oldFiles.length)) continue;
        let transcript: string | null = null;
        if (targets.length) {
          const buckets = [agent.launchCwd, index?.projectPath].filter((cwd): cwd is string => !!cwd && path.isAbsolute(cwd));
          const candidates = new Set(buckets.flatMap(cwd => scopedFiles(provider, nativeId, cwd, claudeConfigDir)));
          for (const file of oldFiles) {
            if (!path.isAbsolute(file) || path.relative(path.dirname(path.dirname(targets[0])), path.dirname(path.dirname(file)))
              || path.basename(file) !== nativeId + '.jsonl') throw new Error('会话文件不属于该引擎或原号');
            candidates.add(file);
          }
          let source: string | undefined;
          for (const file of candidates) {
            const stat = await inspect(file);
            if (!stat) continue;
            if (!stat.isFile() || (await inspect(path.dirname(file)))?.isSymbolicLink()) {
              throw new Error('无法验证原文文件');
            }
            if (source && path.relative(source, file) && await digest(source) !== await digest(file)) {
              throw new Error('多个来源的同号会话内容不一致');
            }
            source = file;
          }
          transcript = targets[0];
          await copyTranscript(provider, nativeId, source ?? transcript, transcript);
        } else {
          // Global stores retain their native path. Only the workbench navigation index changes.
          transcript = await resolveAgentTranscript(provider, nativeId, workspace);
          if (transcript) await readHandoffSource(provider, nativeId, transcript);
          else if ((agent.sessionId === sessionId && agent.provider === provider) || known.length) {
            throw new Error(`找不到 ${provider} 原会话 ${nativeId}`);
          }
        }
        changes.push({ provider, sessionId, nativeId, appId: index?.appId, transcript });
      }
      if (!moved && !changes.length) continue;
      await ensureDirectory(root);
      await ensureDirectory(workspace);
      if (agent.isCoordinator && agent.launchCwd && !path.relative(legacy, agent.launchCwd)
        && (await inspect(legacy))?.isDirectory()) {
        for (const name of ['.claude', 'CLAUDE.md', '.mcp.json']) {
          await copyMissing(path.join(legacy, name), path.join(workspace, name));
        }
      }
      if (agent.provider === 'claude' || changes.some(item => item.provider === 'claude')) {
        options.preTrustClaudeDir(workspace);
      }
      if (agent.provider === 'codex' || changes.some(item => item.provider === 'codex')) {
        try {
          options.preTrustCodexDir?.(workspace);
        } catch {
          // Best-effort Codex pre-trust must never block workspace migration.
        }
      }
      commits.push(() => repo.applyWorkspaceMigration(agent, workspace, changes));
      migratedAgentIds.push(agent.id);
      if (agent.isCoordinator) migratedCoordinatorAgentIds.push(agent.id);
    } catch (error) {
      throw new Error(`人员目录迁移失败（${nodeId}/${agent.id}），请修复后重试：${(error as Error).message}`, { cause: error });
    }
  }
  if (commits.length) repo.commitAgentSwitch(() => { for (const commit of commits) commit(); });
  return { migratedAgentIds, migratedCoordinatorAgentIds };
}
