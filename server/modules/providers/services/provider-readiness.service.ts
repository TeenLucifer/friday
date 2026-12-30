import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import TOML from '@iarna/toml';

import {
  isProviderReadinessId,
  PROVIDER_READINESS_ORDER,
  type ProviderIntegrationMode,
  type ProviderReadinessId,
  type ProviderReadinessItem,
  type ProviderReadinessRepairError,
  type ProviderReadinessRepairRequest,
  type ProviderReadinessRepairResponse,
  type ProvidersReadinessResponse,
  type ProviderReadinessStatus,
} from '@shared/runtime-ops-contract.js';
import { getOrCreateLocalDispatchToken } from '@/modules/auth/index.js';
import { getDefaultLocalPeerId, workbenchAgentsDb } from '@/modules/database/index.js';
import { findExecutableInPath } from '@/modules/providers/adapters/adapter.shared.js';
import { resolveCodexCommandLine } from '@/modules/providers/list/codex/codex-cli.js';
import {
  listManagedAccountDirs,
  resolveCodexHomeDir,
  resolveWorkbenchRoot,
} from '@/shared/cli-paths.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { writeFileAtomicallySync } from '@/shared/fs-utils.js';

/** Environment opt-in that re-enables legacy host MCP registration and readiness checks. */
export const LEGACY_MCP_REGISTRATION_ENV = 'FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION';

/** Used by provider readiness checks in opt-in `'legacy_mcp'` mode. */
export const REQUIRED_WORKBENCH_MCPS: ReadonlyArray<{
  serverName: string;
  endpointPath: string;
}> = [
  { serverName: 'friday-group', endpointPath: '/mcp/group' },
  { serverName: 'friday-tasks', endpointPath: '/mcp/tasks' },
  { serverName: 'friday-agents', endpointPath: '/mcp/agents' },
];

/** Built-in workflow skills required when opt-in `'legacy_mcp'` mode is active. */
export const LEGACY_WORKBENCH_SKILLS: readonly string[] = [
  'friday-pm',
  'friday-dev',
  'friday-qa',
];

/** Built-in skills required in default v3.7.0 `'cli_skill'` mode (includes `friday-cli`). */
export const REQUIRED_WORKBENCH_SKILLS: readonly string[] = [
  'friday-pm',
  'friday-dev',
  'friday-qa',
  'friday-cli',
];

const PRIVATE_MCP_WRITE_OPTIONS = { mode: 0o600, dirMode: 0o700 } as const;

type ProviderSpec = {
  provider: ProviderReadinessId;
  displayName: string;
  commands: readonly string[];
  skillRootDir: '.claude' | '.agents';
};

const PROVIDER_SPECS: Record<ProviderReadinessId, ProviderSpec> = {
  claude: {
    provider: 'claude',
    displayName: 'Claude Code',
    commands: ['claude'],
    skillRootDir: '.claude',
  },
  codex: {
    provider: 'codex',
    displayName: 'Codex',
    commands: ['codex'],
    skillRootDir: '.agents',
  },
  agy: {
    provider: 'agy',
    displayName: 'AGY',
    commands: ['agy', 'antigravity-cli', 'antigravity'],
    skillRootDir: '.agents',
  },
};

export type LocalAgentSkillTarget = {
  id: string;
  provider: string;
  workspaceDir: string;
  nodeId?: string | null;
  status?: string | null;
};

export type ProviderReadinessServiceOptions = {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dataDir?: string;
  workbenchRoot?: string;
  serverPort?: number;
  dispatchToken?: string;
  nodeId?: string;
  nodeName?: string;
  now?: () => Date;
  claudeConfigPath?: string;
  codexConfigPath?: string;
  agyConfigPath?: string;
  /** Explicit override for integration mode (defaults to `resolveProviderIntegrationMode(env)`). */
  integrationMode?: ProviderIntegrationMode;
  /** Optional custom CLI installation detector (defaults to PATH + bundled Codex lookup). */
  isProviderInstalled?: (provider: ProviderReadinessId) => boolean | Promise<boolean>;
  /** Optional custom local agent list provider (defaults to active local agents in SQLite). */
  listLocalAgents?: () => LocalAgentSkillTarget[];
  /** Optional custom skill sync implementation (defaults to lazy-loaded `syncAgentLocalSkills`). */
  syncSkills?: (workbenchRoot: string, agent: { id: string; workspaceDir: string }, provider: string) => void;
  /** Optional custom managed `friday` CLI wrapper installer (defaults to writing `<dataDir>/bin/friday(.cmd)`). */
  ensureCliBin?: (dataDir: string, platform: NodeJS.Platform) => void | Promise<void>;
};

/** Used by provider readiness checks and tests to resolve default `'cli_skill'` vs opt-in `'legacy_mcp'` mode. */
export function resolveProviderIntegrationMode(
  env: NodeJS.ProcessEnv = process.env,
): ProviderIntegrationMode {
  return env[LEGACY_MCP_REGISTRATION_ENV]?.trim() === '1' ? 'legacy_mcp' : 'cli_skill';
}

/** Used by provider readiness checks and tests to locate the managed `friday` CLI wrapper path. */
export function resolveManagedFridayCliBinPath(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const filename = platform === 'win32' ? 'friday.cmd' : 'friday';
  return path.join(path.resolve(dataDir), 'bin', filename);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function readLocalNodeMetaFromStore(dataDir: string): { selfId: string | null; localName: string | null } {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'nodes.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return { selfId: null, localName: null };
    const selfId = typeof parsed.selfId === 'string' && parsed.selfId.trim() ? parsed.selfId.trim() : null;
    const localName = typeof parsed.localName === 'string' && parsed.localName.trim() ? parsed.localName.trim() : null;
    return { selfId, localName };
  } catch {
    return { selfId: null, localName: null };
  }
}

function safeReadUtf8(filePath: string, maxBytes = 4 * 1024 * 1024): { ok: true; content: string | null } | { ok: false; error: string } {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat) return { ok: true, content: null };
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ok: false, error: `配置文件路径异常: ${path.basename(filePath)}` };
    }
    if (stat.size > maxBytes) {
      return { ok: false, error: `配置文件体积超出读取上限: ${path.basename(filePath)}` };
    }
    return { ok: true, content: fs.readFileSync(filePath, 'utf8') };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function isValidJsonMcpEntry(entry: unknown): boolean {
  if (!isPlainRecord(entry)) return false;
  return hasNonEmptyString(entry.url) || hasNonEmptyString(entry.command);
}

function inspectJsonMcpConfigFile(
  configPath: string,
): { missing: string[]; presentCount: number; detail: string | null } {
  const requiredNames = REQUIRED_WORKBENCH_MCPS.map((item) => item.serverName);
  const readRes = safeReadUtf8(configPath);
  if (!readRes.ok) {
    return { missing: requiredNames, presentCount: 0, detail: readRes.error };
  }
  if (readRes.content === null || readRes.content.trim().length === 0) {
    return { missing: requiredNames, presentCount: 0, detail: null };
  }
  try {
    const parsed: unknown = JSON.parse(readRes.content.replace(/^\uFEFF/, ''));
    if (!isPlainRecord(parsed)) {
      return { missing: requiredNames, presentCount: 0, detail: `${path.basename(configPath)} 格式无效` };
    }
    const mcpServers = isPlainRecord(parsed.mcpServers) ? parsed.mcpServers : {};
    const missing = requiredNames.filter((name) => !isValidJsonMcpEntry(mcpServers[name]));
    return { missing, presentCount: requiredNames.length - missing.length, detail: null };
  } catch {
    return { missing: requiredNames, presentCount: 0, detail: `${path.basename(configPath)} JSON 解析失败` };
  }
}

function inspectCodexTomlMcpConfig(
  configPath: string,
): { missing: string[]; presentCount: number; detail: string | null } {
  const requiredNames = REQUIRED_WORKBENCH_MCPS.map((item) => item.serverName);
  const readRes = safeReadUtf8(configPath);
  if (!readRes.ok) {
    return { missing: requiredNames, presentCount: 0, detail: readRes.error };
  }
  if (readRes.content === null || readRes.content.trim().length === 0) {
    return { missing: requiredNames, presentCount: 0, detail: null };
  }
  try {
    const parsed = TOML.parse(readRes.content);
    const mcpServers = isPlainRecord(parsed.mcp_servers) ? parsed.mcp_servers : {};
    const missing = requiredNames.filter((name) => {
      const entry = mcpServers[name];
      return !isPlainRecord(entry) || (!hasNonEmptyString(entry.url) && !hasNonEmptyString(entry.command));
    });
    return { missing, presentCount: requiredNames.length - missing.length, detail: null };
  } catch {
    // Fallback to safe table-header scan if user TOML has non-strict extensions.
    const missing = requiredNames.filter((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const headerRegex = new RegExp(`^\\s*\\[\\s*mcp_servers\\.(?:${escaped}|"${escaped}")\\s*\\]`, 'm');
      return !headerRegex.test(readRes.content!);
    });
    return {
      missing,
      presentCount: requiredNames.length - missing.length,
      detail: missing.length > 0 ? `${path.basename(configPath)} TOML 解析异常` : null,
    };
  }
}

function inspectManagedFridayCliBin(
  dataDir: string,
  platform: NodeJS.Platform,
): { status: ProviderReadinessStatus; detail: string | null } {
  const resolvedDataDir = path.resolve(dataDir);
  const binDir = path.join(resolvedDataDir, 'bin');
  const binPath = resolveManagedFridayCliBinPath(resolvedDataDir, platform);

  try {
    const dataStat = fs.lstatSync(resolvedDataDir, { throwIfNoEntry: false });
    if (dataStat && (!dataStat.isDirectory() || dataStat.isSymbolicLink())) {
      return { status: 'missing', detail: '协作命令目录路径异常' };
    }
    const dirStat = fs.lstatSync(binDir, { throwIfNoEntry: false });
    if (dirStat && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) {
      return { status: 'missing', detail: '协作命令目录路径异常' };
    }
    const stat = fs.lstatSync(binPath, { throwIfNoEntry: false });
    if (!stat) {
      return { status: 'missing', detail: null };
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
      return { status: 'missing', detail: '协作命令入口异常' };
    }
    if (platform !== 'win32' && (stat.mode & 0o100) === 0) {
      return { status: 'missing', detail: '协作命令缺少可执行权限' };
    }
    const content = fs.readFileSync(binPath, 'utf8');
    if (content.trim().length === 0) {
      return { status: 'missing', detail: '协作命令入口为空' };
    }
    return { status: 'ready', detail: null };
  } catch (error) {
    return {
      status: 'missing',
      detail: error instanceof Error ? error.message : '协作命令检查失败',
    };
  }
}

function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function quoteWinCmdArg(value: string): string {
  return `"${value.replace(/%/g, '%%').replace(/"/g, '""')}"`;
}

function assertSafeWrapperPath(label: string, value: string): void {
  if (!value || /[\r\n\0]/.test(value)) {
    throw new Error(`无法生成协作命令：${label} 包含非法字符`);
  }
}

function resolveFridayCliEntrypoint():
  | { kind: 'compiled'; cliJsPath: string }
  | { kind: 'dev_tsx'; tsxCliPath: string; tsconfigPath: string; cliTsPath: string } {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const compiledSibling = path.resolve(moduleDir, '../../cli/cli.js');
  if (fs.existsSync(compiledSibling)) {
    return { kind: 'compiled', cliJsPath: compiledSibling };
  }
  const repoRoot = path.resolve(moduleDir, '../../../..');
  const distCliJs = path.join(repoRoot, 'dist-server', 'server', 'modules', 'cli', 'cli.js');
  if (fs.existsSync(distCliJs)) {
    return { kind: 'compiled', cliJsPath: distCliJs };
  }
  return {
    kind: 'dev_tsx',
    tsxCliPath: path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    tsconfigPath: path.join(repoRoot, 'server', 'tsconfig.json'),
    cliTsPath: path.join(repoRoot, 'server', 'modules', 'cli', 'cli.ts'),
  };
}

function ensureManagedFridayCliBinDefault(dataDir: string, platform: NodeJS.Platform): void {
  const resolvedDataDir = path.resolve(dataDir);
  const binDir = path.join(resolvedDataDir, 'bin');
  const binPath = resolveManagedFridayCliBinPath(resolvedDataDir, platform);

  const dataStat = fs.lstatSync(resolvedDataDir, { throwIfNoEntry: false });
  if (!dataStat) {
    fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  } else if (!dataStat.isDirectory() || dataStat.isSymbolicLink()) {
    throw new Error('拒绝写入异常的数据目录');
  }

  const dirStat = fs.lstatSync(binDir, { throwIfNoEntry: false });
  if (!dirStat) {
    fs.mkdirSync(binDir, { mode: 0o700 });
  } else if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('拒绝写入异常的协作命令目录');
  }

  const fileStat = fs.lstatSync(binPath, { throwIfNoEntry: false });
  if (fileStat && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new Error('拒绝覆盖符号链接或非常规协作命令文件');
  }

  const nodePath = process.execPath;
  assertSafeWrapperPath('Node 路径', nodePath);
  const entry = resolveFridayCliEntrypoint();

  let script: string;
  if (platform === 'win32') {
    if (entry.kind === 'compiled') {
      assertSafeWrapperPath('CLI 入口', entry.cliJsPath);
      script = [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        `${quoteWinCmdArg(nodePath)} ${quoteWinCmdArg(entry.cliJsPath)} %*`,
        'exit /b %ERRORLEVEL%',
        '',
      ].join('\r\n');
    } else {
      assertSafeWrapperPath('tsx 入口', entry.tsxCliPath);
      assertSafeWrapperPath('tsconfig', entry.tsconfigPath);
      assertSafeWrapperPath('CLI 源码入口', entry.cliTsPath);
      script = [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        `${quoteWinCmdArg(nodePath)} ${quoteWinCmdArg(entry.tsxCliPath)} --tsconfig ${quoteWinCmdArg(entry.tsconfigPath)} ${quoteWinCmdArg(entry.cliTsPath)} %*`,
        'exit /b %ERRORLEVEL%',
        '',
      ].join('\r\n');
    }
    writeFileAtomicallySync(binPath, script, { mode: 0o600, dirMode: 0o700 });
    return;
  }

  if (entry.kind === 'compiled') {
    assertSafeWrapperPath('CLI 入口', entry.cliJsPath);
    script = [
      '#!/bin/sh',
      `exec ${quotePosixShellArg(nodePath)} ${quotePosixShellArg(entry.cliJsPath)} "$@"`,
      '',
    ].join('\n');
  } else {
    assertSafeWrapperPath('tsx 入口', entry.tsxCliPath);
    assertSafeWrapperPath('tsconfig', entry.tsconfigPath);
    assertSafeWrapperPath('CLI 源码入口', entry.cliTsPath);
    script = [
      '#!/bin/sh',
      `exec ${quotePosixShellArg(nodePath)} ${quotePosixShellArg(entry.tsxCliPath)} --tsconfig ${quotePosixShellArg(entry.tsconfigPath)} ${quotePosixShellArg(entry.cliTsPath)} "$@"`,
      '',
    ].join('\n');
  }

  writeFileAtomicallySync(binPath, script, { mode: 0o700, dirMode: 0o700 });
}

function computeStatusFromCounts(
  installed: boolean,
  missingCount: number,
  totalRequired: number,
  hasAnyPresent: boolean,
): ProviderReadinessStatus {
  if (!installed) return 'not_installed';
  if (missingCount === 0) return 'ready';
  if (missingCount >= totalRequired && !hasAnyPresent) return 'missing';
  return 'partial';
}

function isSafeAgentWorkspace(workbenchRoot: string, agent: { id: string; workspaceDir: string }): boolean {
  if (!agent.id || !agent.workspaceDir || !path.isAbsolute(agent.workspaceDir)) return false;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,79}$/.test(agent.id) || agent.id.includes('..')) return false;
  const agentsDir = path.resolve(workbenchRoot, 'agents');
  const expectedWorkspace = path.join(agentsDir, agent.id);
  if (path.relative(expectedWorkspace, path.resolve(agent.workspaceDir)) !== '') return false;
  try {
    for (const dir of [path.resolve(workbenchRoot), agentsDir, expectedWorkspace]) {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function inspectSkillsForProvider(
  provider: ProviderReadinessId,
  workbenchRoot: string,
  agents: readonly LocalAgentSkillTarget[],
  requiredSkills: readonly string[],
): { skillStatus: ProviderReadinessStatus; missingSkills: string[]; checkedAgents: number } {
  const spec = PROVIDER_SPECS[provider];
  const validAgents = agents.filter(
    (agent) =>
      agent.provider.trim().toLowerCase() === provider
      && (agent.status === undefined || agent.status === null || agent.status === 'active')
      && isSafeAgentWorkspace(workbenchRoot, agent),
  );
  if (validAgents.length === 0) {
    return { skillStatus: 'ready', missingSkills: [], checkedAgents: 0 };
  }

  const missingSet = new Set<string>();
  let anyPresent = false;

  for (const agent of validAgents) {
    const skillsDir = path.join(agent.workspaceDir, spec.skillRootDir, 'skills');
    for (const skillName of requiredSkills) {
      const skillFile = path.join(skillsDir, skillName, 'SKILL.md');
      const stat = fs.lstatSync(skillFile, { throwIfNoEntry: false });
      if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) {
        anyPresent = true;
      } else {
        missingSet.add(skillName);
      }
    }
  }

  const missingSkills = requiredSkills.filter((name) => missingSet.has(name));
  const skillStatus = computeStatusFromCounts(true, missingSkills.length, requiredSkills.length, anyPresent);
  return { skillStatus, missingSkills, checkedAgents: validAgents.length };
}

function resolveDefaultServerPort(env: NodeJS.ProcessEnv, explicitPort?: number): number {
  if (typeof explicitPort === 'number' && Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535) {
    return explicitPort;
  }
  const raw = env.SERVER_PORT ?? env.PORT ?? process.env.SERVER_PORT ?? process.env.PORT ?? '3001';
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 3001;
}

/** Used by provider routes to inspect and idempotently repair local provider collaboration readiness. */
export function createProviderReadinessService(options: ProviderReadinessServiceOptions = {}) {
  const resolveContext = () => {
    const env = options.env ?? process.env;
    const homeDir = path.resolve(options.homeDir ?? os.homedir());
    const platform = options.platform ?? process.platform;
    const dataDir = options.dataDir?.trim()
      ? path.resolve(options.dataDir.trim())
      : resolveFridayDataDir({ homeDir, env });
    const workbenchRoot = options.workbenchRoot?.trim()
      ? path.resolve(options.workbenchRoot.trim())
      : resolveWorkbenchRoot({ homeDir, env, platform });
    const nodeMeta = readLocalNodeMetaFromStore(dataDir);
    const nodeId = options.nodeId?.trim() || nodeMeta.selfId || getDefaultLocalPeerId();
    const fallbackHost = os.hostname().replace(/\.local$/i, '').trim() || '本机';
    const nodeName = options.nodeName?.trim() || nodeMeta.localName || fallbackHost;
    const integrationMode = options.integrationMode ?? resolveProviderIntegrationMode(env);
    return { env, homeDir, platform, dataDir, workbenchRoot, nodeId, nodeName, integrationMode };
  };

  const defaultDetectInstalled = (
    provider: ProviderReadinessId,
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
  ): boolean => {
    const spec = PROVIDER_SPECS[provider];
    if (findExecutableInPath(spec.commands, env, platform) !== null) {
      return true;
    }
    if (provider === 'codex') {
      const pathValue = platform === 'win32' ? (env.Path ?? env.PATH) : env.PATH;
      // Respect explicit empty PATH in isolated tests while still honoring bundled Codex on real machines.
      if (options.env !== undefined && pathValue !== undefined && pathValue.trim() === '') {
        return false;
      }
      return resolveCodexCommandLine() !== null;
    }
    return false;
  };

  const resolveLocalAgents = (nodeId: string): LocalAgentSkillTarget[] => {
    if (options.listLocalAgents) {
      return options.listLocalAgents();
    }
    try {
      const allActive = workbenchAgentsDb.listAgents({ includeArchived: false });
      return allActive
        .filter((agent) => agent.status === 'active' && (agent.nodeId === nodeId || agent.nodeId === 'local'))
        .map((agent) => ({
          id: agent.id,
          provider: agent.provider,
          workspaceDir: agent.workspaceDir,
          nodeId: agent.nodeId,
          status: agent.status,
        }));
    } catch {
      return [];
    }
  };

  const resolveMcpConfigPath = (
    provider: ProviderReadinessId,
    homeDir: string,
    env: NodeJS.ProcessEnv,
  ): string => {
    if (provider === 'claude') {
      if (options.claudeConfigPath?.trim()) {
        return path.resolve(options.claudeConfigPath.trim());
      }
      const customClaudeConfigDir = env.CLAUDE_CONFIG_DIR?.trim();
      if (customClaudeConfigDir) {
        return path.join(path.resolve(customClaudeConfigDir), '.claude.json');
      }
      return path.join(homeDir, '.claude.json');
    }
    if (provider === 'codex') {
      return options.codexConfigPath?.trim()
        ? path.resolve(options.codexConfigPath.trim())
        : path.join(resolveCodexHomeDir({ homeDir, env }), 'config.toml');
    }
    return options.agyConfigPath?.trim()
      ? path.resolve(options.agyConfigPath.trim())
      : path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
  };

  const resolveAllMcpConfigPaths = (
    provider: ProviderReadinessId,
    ctx: ReturnType<typeof resolveContext>,
  ): string[] => {
    const primary = resolveMcpConfigPath(provider, ctx.homeDir, ctx.env);
    if (provider !== 'claude' && provider !== 'codex') {
      return [primary];
    }
    const filename = provider === 'claude' ? '.claude.json' : 'config.toml';
    const seen = new Set<string>([path.resolve(primary)]);
    const paths = [path.resolve(primary)];
    const managedDirs = listManagedAccountDirs(provider, {
      homeDir: ctx.homeDir,
      env: ctx.env,
      dataDir: ctx.dataDir,
    });
    for (const managedDir of managedDirs) {
      const candidate = path.resolve(path.join(managedDir, filename));
      if (!seen.has(candidate)) {
        seen.add(candidate);
        paths.push(candidate);
      }
    }
    return paths;
  };

  async function inspectSingleProvider(
    provider: ProviderReadinessId,
    ctx: ReturnType<typeof resolveContext>,
    localAgents: readonly LocalAgentSkillTarget[],
  ): Promise<ProviderReadinessItem> {
    const spec = PROVIDER_SPECS[provider];
    const mode = ctx.integrationMode;
    const installed = options.isProviderInstalled
      ? Boolean(await options.isProviderInstalled(provider))
      : defaultDetectInstalled(provider, ctx.env, ctx.platform);

    if (!installed) {
      return {
        provider,
        displayName: spec.displayName,
        installed: false,
        mode,
        ...(mode === 'cli_skill' ? { cliStatus: 'not_installed' as const } : {}),
        mcpStatus: 'not_installed',
        missingMcps: [],
        skillStatus: 'not_installed',
        missingSkills: [],
        repairable: false,
        detail: `未检测到 ${spec.displayName}`,
      };
    }

    // Default v3.7.0 mode: check FRIDAY's built-in CLI command + 4 workspace skills (including `friday-cli`).
    // Legacy host MCP registrations are intentionally ignored so closing them never produces false warnings.
    if (mode === 'cli_skill') {
      const cliCheck = inspectManagedFridayCliBin(ctx.dataDir, ctx.platform);
      const skillCheck = inspectSkillsForProvider(
        provider,
        ctx.workbenchRoot,
        localAgents,
        REQUIRED_WORKBENCH_SKILLS,
      );
      const repairable = cliCheck.status !== 'ready' || skillCheck.missingSkills.length > 0;
      const detailParts: string[] = [];
      if (cliCheck.status !== 'ready') {
        detailParts.push(cliCheck.detail || '协作命令行尚未就绪');
      }
      if (skillCheck.missingSkills.length > 0) {
        detailParts.push(`缺失技能：${skillCheck.missingSkills.join('、')}`);
      }
      return {
        provider,
        displayName: spec.displayName,
        installed: true,
        mode: 'cli_skill',
        cliStatus: cliCheck.status,
        mcpStatus: 'ready',
        missingMcps: [],
        skillStatus: skillCheck.skillStatus,
        missingSkills: skillCheck.missingSkills,
        repairable,
        detail: detailParts.length > 0 ? detailParts.join('；') : null,
      };
    }

    // Opt-in legacy mode (`FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION=1`): keep host MCP + workflow skills check intact.
    const configPaths = resolveAllMcpConfigPaths(provider, ctx);
    const missingSet = new Set<string>();
    let totalPresentCount = 0;
    let firstDetail: string | null = null;
    for (const filePath of configPaths) {
      const check = provider === 'codex'
        ? inspectCodexTomlMcpConfig(filePath)
        : inspectJsonMcpConfigFile(filePath);
      totalPresentCount += check.presentCount;
      for (const m of check.missing) missingSet.add(m);
      if (!firstDetail && check.detail) {
        firstDetail = check.detail;
      }
    }

    const missingMcps = REQUIRED_WORKBENCH_MCPS
      .map((item) => item.serverName)
      .filter((name) => missingSet.has(name));
    const mcpStatus = computeStatusFromCounts(
      true,
      missingMcps.length,
      REQUIRED_WORKBENCH_MCPS.length,
      totalPresentCount > 0,
    );

    const skillCheck = inspectSkillsForProvider(
      provider,
      ctx.workbenchRoot,
      localAgents,
      LEGACY_WORKBENCH_SKILLS,
    );
    const repairable = missingMcps.length > 0 || skillCheck.missingSkills.length > 0;

    const detailParts: string[] = [];
    if (firstDetail) detailParts.push(firstDetail);
    if (missingMcps.length > 0) {
      detailParts.push(`缺失 MCP: ${missingMcps.join(', ')}`);
    }
    if (skillCheck.missingSkills.length > 0) {
      detailParts.push(`缺失 Skills: ${skillCheck.missingSkills.join(', ')}`);
    }

    return {
      provider,
      displayName: spec.displayName,
      installed: true,
      mode: 'legacy_mcp',
      mcpStatus,
      missingMcps,
      skillStatus: skillCheck.skillStatus,
      missingSkills: skillCheck.missingSkills,
      repairable,
      detail: detailParts.length > 0 ? detailParts.join('；') : null,
    };
  }

  async function getReadiness(): Promise<ProvidersReadinessResponse> {
    const ctx = resolveContext();
    const localAgents = resolveLocalAgents(ctx.nodeId);
    const providers = await Promise.all(
      PROVIDER_READINESS_ORDER.map((provider) => inspectSingleProvider(provider, ctx, localAgents)),
    );
    return {
      ok: true,
      nodeId: ctx.nodeId,
      nodeName: ctx.nodeName,
      platform: ctx.platform,
      checkedAt: (options.now ? options.now() : new Date()).toISOString(),
      integrationMode: ctx.integrationMode,
      providers,
    };
  }

  async function repair(
    input: ProviderReadinessRepairRequest = {},
  ): Promise<ProviderReadinessRepairResponse> {
    const ctx = resolveContext();
    const targets: ProviderReadinessId[] = input.provider
      ? [input.provider]
      : [...PROVIDER_READINESS_ORDER];
    const explicitSingleTarget = Boolean(input.provider);

    const localAgents = resolveLocalAgents(ctx.nodeId);
    const syncSkillsFn = options.syncSkills
      ?? (await import('@/modules/agents/index.js')).syncAgentLocalSkills;

    const repairedProviders: string[] = [];
    const errors: ProviderReadinessRepairError[] = [];

    if (ctx.integrationMode === 'cli_skill') {
      const ensureCliBinFn = options.ensureCliBin ?? ensureManagedFridayCliBinDefault;
      // Dynamic barrel import avoids static cross-module cycles (`providers` <-> `group-chat`).
      const groupChatBarrel = await import('@/modules/group-chat/index.js');
      // Snapshot pre-repair state for all requested targets before writing shared `<dataDir>/bin/friday(.cmd)`
      // so repair-all accurately reports every installed provider brought from missing -> ready.
      const beforeItems = new Map<ProviderReadinessId, ProviderReadinessItem>();
      for (const provider of targets) {
        beforeItems.set(provider, await inspectSingleProvider(provider, ctx, localAgents));
      }

      const cleanupLegacyMcpsForProvider = (provider: ProviderReadinessId): void => {
        const allPaths = resolveAllMcpConfigPaths(provider, ctx);
        const extraPaths = allPaths.slice(1);
        groupChatBarrel.unregisterLegacyWorkbenchMcpsForLocalClients({
          homeDir: ctx.homeDir,
          env: ctx.env,
          clients: [provider],
          ...(provider === 'claude'
            ? {
                ...(options.claudeConfigPath?.trim() ? { claudeConfigPath: options.claudeConfigPath } : {}),
                extraClaudeConfigPaths: extraPaths,
              }
            : {}),
          ...(provider === 'codex'
            ? {
                ...(options.codexConfigPath?.trim() ? { codexConfigPath: options.codexConfigPath } : {}),
                extraCodexConfigPaths: extraPaths,
              }
            : {}),
          ...(provider === 'agy' && options.agyConfigPath?.trim()
            ? { agyConfigPath: options.agyConfigPath }
            : {}),
        });
      };

      let ensuredCliBinThisCall = false;
      let cliBinError: string | null = null;

      for (const provider of targets) {
        const spec = PROVIDER_SPECS[provider];
        const beforeItem = beforeItems.get(provider)!;

        if (!beforeItem.installed) {
          if (explicitSingleTarget) {
            errors.push({
              provider,
              message: `${spec.displayName} 未安装，无法修复协作环境`,
            });
          }
          continue;
        }

        // Best-effort cleanup of residual legacy FRIDAY MCP entries on installed providers even when
        // CLI bin & skills are already ready (guaranteed no-op when files are missing or clean).
        cleanupLegacyMcpsForProvider(provider);

        if (!beforeItem.repairable && !explicitSingleTarget) {
          continue;
        }

        try {
          // 1. Ensure FRIDAY's built-in CLI command exists without touching host `~/.gemini`/`~/.claude`/`~/.codex`.
          if (!ensuredCliBinThisCall) {
            ensuredCliBinThisCall = true;
            try {
              await ensureCliBinFn(ctx.dataDir, ctx.platform);
            } catch (err) {
              cliBinError = err instanceof Error ? err.message : String(err);
            }
          }
          if (cliBinError) {
            throw new Error(cliBinError);
          }

          // 2. Idempotently repair built-in skills (including `friday-cli`) in active local agent workspaces.
          const providerAgents = localAgents.filter(
            (agent) =>
              agent.provider.trim().toLowerCase() === provider
              && (agent.status === undefined || agent.status === null || agent.status === 'active')
              && isSafeAgentWorkspace(ctx.workbenchRoot, agent),
          );
          for (const agent of providerAgents) {
            syncSkillsFn(ctx.workbenchRoot, { id: agent.id, workspaceDir: agent.workspaceDir }, provider);
          }

          // 3. Re-inspect post-repair disk state to catch non-throwing skill sync skips or permission failures.
          const afterItem = await inspectSingleProvider(provider, ctx, localAgents);
          if (afterItem.cliStatus !== 'ready' || afterItem.missingSkills.length > 0) {
            errors.push({
              provider,
              message: afterItem.detail || '协作命令或技能修复后仍未就绪',
            });
          } else {
            repairedProviders.push(provider);
          }
        } catch (error) {
          errors.push({
            provider,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const readiness = await getReadiness();
      return {
        ok: true,
        nodeId: ctx.nodeId,
        repairedProviders,
        errors,
        readiness,
      };
    }

    // Opt-in legacy MCP mode (`FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION=1`).
    const port = resolveDefaultServerPort(ctx.env, options.serverPort);
    const dispatchToken = options.dispatchToken?.trim()
      || getOrCreateLocalDispatchToken(ctx.dataDir);
    // Dynamic barrel import avoids static cross-module cycles (`providers` <-> `group-chat`).
    const groupChatBarrel = await import('@/modules/group-chat/index.js');

    for (const provider of targets) {
      const spec = PROVIDER_SPECS[provider];
      const beforeItem = await inspectSingleProvider(provider, ctx, localAgents);

      if (!beforeItem.installed) {
        if (explicitSingleTarget) {
          errors.push({
            provider,
            message: `${spec.displayName} 未安装，无法补装协作配置`,
          });
        }
        continue;
      }

      if (!beforeItem.repairable && !explicitSingleTarget) {
        continue;
      }

      try {
        const configPaths = resolveAllMcpConfigPaths(provider, ctx);

        // 1. Idempotently repair MCP registrations for this provider ONLY (preserving unrelated user config).
        if (provider === 'claude') {
          for (const claudeJsonPath of configPaths) {
            const stat = fs.lstatSync(claudeJsonPath, { throwIfNoEntry: false });
            if (stat?.isSymbolicLink()) {
              throw new Error(`拒绝修改符号链接配置: ${path.basename(claudeJsonPath)}`);
            }
            for (const server of REQUIRED_WORKBENCH_MCPS) {
              groupChatBarrel.upsertJsonMcpConfigFile({
                configPath: claudeJsonPath,
                serverName: server.serverName,
                serverEntry: {
                  type: 'http',
                  url: `http://127.0.0.1:${port}${server.endpointPath}`,
                  headers: {
                    'X-Dispatch-Token': dispatchToken,
                  },
                },
              });
            }
          }
        } else if (provider === 'codex') {
          const repairCodexTomlFile = (tomlPath: string) => {
            const stat = fs.lstatSync(tomlPath, { throwIfNoEntry: false });
            if (stat?.isSymbolicLink()) {
              throw new Error(`拒绝修改符号链接配置: ${path.basename(tomlPath)}`);
            }
            const existing = stat ? fs.readFileSync(tomlPath, 'utf8') : '';
            let content = existing;
            let changed = false;
            for (const server of REQUIRED_WORKBENCH_MCPS) {
              const merged = groupChatBarrel.upsertCodexMcpServerToml(content, {
                serverName: server.serverName,
                url: `http://127.0.0.1:${port}${server.endpointPath}`,
                dispatchToken,
              });
              content = merged.content;
              changed = changed || merged.changed;
            }
            if (changed) {
              writeFileAtomicallySync(tomlPath, content, PRIVATE_MCP_WRITE_OPTIONS);
            }
          };
          for (const tomlPath of configPaths) {
            repairCodexTomlFile(tomlPath);
          }
        } else if (provider === 'agy') {
          const agyConfigPath = configPaths[0]!;
          const stat = fs.lstatSync(agyConfigPath, { throwIfNoEntry: false });
          if (stat?.isSymbolicLink()) {
            throw new Error(`拒绝修改符号链接配置: ${path.basename(agyConfigPath)}`);
          }
          const bridgeScriptPath = groupChatBarrel.resolveMcpStdioBridgeScriptPath();
          for (const server of REQUIRED_WORKBENCH_MCPS) {
            groupChatBarrel.upsertJsonMcpConfigFile({
              configPath: agyConfigPath,
              serverName: server.serverName,
              serverEntry: {
                command: process.execPath,
                args: [bridgeScriptPath, `http://127.0.0.1:${port}${server.endpointPath}`],
                env: {
                  FRIDAY_DISPATCH_TOKEN: dispatchToken,
                },
              },
            });
          }
        }

        // 2. Idempotently repair built-in FRIDAY skills in every active local agent workspace for this provider.
        const providerAgents = localAgents.filter(
          (agent) =>
            agent.provider.trim().toLowerCase() === provider
            && (agent.status === undefined || agent.status === null || agent.status === 'active')
            && isSafeAgentWorkspace(ctx.workbenchRoot, agent),
        );
        for (const agent of providerAgents) {
          syncSkillsFn(ctx.workbenchRoot, { id: agent.id, workspaceDir: agent.workspaceDir }, provider);
        }

        // 3. Verify post-repair disk state (catches non-throwing skill sync skips cleanly).
        const afterItem = await inspectSingleProvider(provider, ctx, localAgents);
        if (afterItem.missingMcps.length > 0 || afterItem.missingSkills.length > 0) {
          errors.push({
            provider,
            message: afterItem.detail || '部分 MCP 或 Skills 修复后仍未就绪',
          });
        } else {
          repairedProviders.push(provider);
        }
      } catch (error) {
        errors.push({
          provider,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const readiness = await getReadiness();
    return {
      ok: true,
      nodeId: ctx.nodeId,
      repairedProviders,
      errors,
      readiness,
    };
  }

  return {
    getReadiness,
    repair,
  };
}

export type ProviderReadinessService = ReturnType<typeof createProviderReadinessService>;

/** Used by provider routes to validate optional `provider` parameter in repair requests. */
export function parseProviderReadinessIdInput(value: unknown): ProviderReadinessId | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new Error('INVALID_PROVIDER');
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (!isProviderReadinessId(normalized)) {
    throw new Error('INVALID_PROVIDER');
  }
  return normalized;
}
