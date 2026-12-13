import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LOCAL_SKILLS } from '@/modules/agents/services/local-skills.content.js';

function skillRoot(provider: string): string | null {
  switch (provider) {
    case 'codex':
    case 'agy':
    case 'opencode':
    case 'pi':
      return '.agents';
    case 'claude':
      return '.claude';
    case 'gemini':
      return '.gemini';
    default:
      return null;
  }
}

// Create one component at a time. Recursive mkdir would follow a link or Windows
// junction in an intermediate directory before we could check its destination.
function ensureDirectory(dir: string): void {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    fs.mkdirSync(dir, { mode: 0o700 });
  } else if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Unsafe workspace directory');
  }
}

function installSkill(dir: string, content: string): void {
  ensureDirectory(dir);
  const file = path.join(dir, 'SKILL.md');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Unsafe skill file');
    if (stat.size === Buffer.byteLength(content) && fs.readFileSync(file, 'utf8') === content) return;
  }

  // Exclusive creation and a same-directory rename keep partial files out of CLI discovery.
  const temp = path.join(dir, '.' + randomUUID() + '.tmp');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/**
 * Agents lifecycle and websocket PTY startup install only the three reserved FRIDAY
 * skills for an identified local employee. Synchronous so the CLI can discover them
 * at spawn. Read-only or unsafe entries must not block unrelated agents or skills.
 */
export function syncAgentLocalSkills(
  workbenchRoot: string,
  agent: { id: string; workspaceDir: string },
  provider: string,
): void {
  const root = skillRoot(provider);
  if (!root || !agent.workspaceDir || !path.isAbsolute(agent.workspaceDir)) return;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,79}$/.test(agent.id) || agent.id.includes('..')) return;
  const agentsDir = path.resolve(workbenchRoot, 'agents');
  const workspace = path.join(agentsDir, agent.id);
  if (path.relative(workspace, agent.workspaceDir) !== '') return;

  const engine = path.join(workspace, root);
  const skills = path.join(engine, 'skills');
  try {
    for (const dir of [path.resolve(workbenchRoot), agentsDir, workspace]) {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe workspace');
    }
    if (path.relative(fs.realpathSync(workspace), fs.realpathSync(os.homedir())) === '') return;
    ensureDirectory(engine);
    ensureDirectory(skills);
  } catch {
    console.warn('[skills] Skipping unavailable or unsafe agent workspace', agent.id);
    return;
  }
  for (const [name, content] of Object.entries(LOCAL_SKILLS)) {
    try {
      installSkill(path.join(skills, name), content);
    } catch {
      console.warn('[skills] Cannot install local skill', agent.id, name);
    }
  }
}
