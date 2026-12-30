import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type {
  NodeRuntimeHealthSnapshot,
  RuntimeHealthCleanupRequest,
  RuntimeHealthCleanupResponse,
  RuntimeHealthProcessMemory,
  RuntimeHealthPtyItem,
  RuntimeHealthSummary,
} from '@shared/runtime-ops-contract.js';
import { workbenchAgentsDb } from '@/modules/database/index.js';
import type { NodesService } from '@/modules/nodes/nodes.service.js';
import {
  cleanupRuntimeHealthPtys,
  listRuntimeHealthPtys,
  type CleanupRuntimeHealthPtysOptions,
  type CleanupRuntimeHealthPtysResult,
  type RuntimeHealthPtyInventoryOptions,
  type RuntimeHealthPtyInventoryRecord,
} from '@/modules/websocket/index.js';

const execFileAsync = promisify(execFile);

const POSIX_PS_TIMEOUT_MS = 1_500;
const WIN32_CIM_TIMEOUT_MS = 2_500;
const MAX_PS_BUFFER_BYTES = 2 * 1024 * 1024;

export type ProcessTableEntry = {
  ppid: number;
  rssBytes: number;
};

export type ExecProcessTableFn = (
  command: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
) => Promise<{ stdout: string }>;

/**
 * Parses `ps -ax -o pid=,ppid=,rss=` / `ps -eo pid=,ppid=,rss=` output where RSS is reported in KiB.
 */
export function parsePosixPsProcessTable(stdout: string): Map<number, ProcessTableEntry> {
  const table = new Map<number, ProcessTableEntry>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const rssKiB = Number.parseInt(match[3]!, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0 || !Number.isFinite(rssKiB) || rssKiB < 0) {
      continue;
    }
    table.set(pid, { ppid, rssBytes: rssKiB * 1024 });
  }
  return table;
}

/**
 * Parses Windows PowerShell `Win32_Process` lines formatted as `<pid> <ppid> <workingSetBytes>`.
 */
export function parseWindowsProcessTable(stdout: string): Map<number, ProcessTableEntry> {
  const table = new Map<number, ProcessTableEntry>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const workingSetBytes = Number.parseInt(match[3]!, 10);
    if (
      !Number.isSafeInteger(pid)
      || pid <= 0
      || !Number.isSafeInteger(ppid)
      || ppid < 0
      || !Number.isFinite(workingSetBytes)
      || workingSetBytes < 0
    ) {
      continue;
    }
    table.set(pid, { ppid, rssBytes: workingSetBytes });
  }
  return table;
}

/**
 * Computes total RSS bytes across `rootPid` and all its descendant processes (with cycle guard).
 * Returns `null` when `rootPid` is absent from the OS process table.
 */
export function sumProcessTreeRssBytes(
  rootPid: number,
  table: ReadonlyMap<number, ProcessTableEntry>,
  prebuiltChildrenByPpid?: ReadonlyMap<number, readonly number[]>,
): number | null {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || !table.has(rootPid)) {
    return null;
  }
  let childrenByPpid: ReadonlyMap<number, readonly number[]>;
  if (prebuiltChildrenByPpid) {
    childrenByPpid = prebuiltChildrenByPpid;
  } else {
    const built = new Map<number, number[]>();
    for (const [pid, entry] of table.entries()) {
      const list = built.get(entry.ppid);
      if (list) list.push(pid);
      else built.set(entry.ppid, [pid]);
    }
    childrenByPpid = built;
  }

  let total = 0;
  const visited = new Set<number>();
  const stack: number[] = [rootPid];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const info = table.get(current);
    if (info) {
      total += info.rssBytes;
    }
    const children = childrenByPpid.get(current);
    if (children) {
      for (const childPid of children) {
        if (!visited.has(childPid)) {
          stack.push(childPid);
        }
      }
    }
  }
  return total;
}

async function defaultExecProcessTable(
  command: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
): Promise<{ stdout: string }> {
  const { stdout } = await execFileAsync(command, [...args], {
    encoding: 'utf8',
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    windowsHide: options.windowsHide,
  });
  return { stdout: typeof stdout === 'string' ? stdout : '' };
}

/**
 * Asynchronously collects process-tree RSS bytes for a batch of PTY root PIDs in a single
 * non-blocking OS query. Never throws or blocks the event loop; returns `null` entries on failure.
 */
export async function collectProcessTreeRssBytes(
  pids: readonly number[],
  options?: {
    platform?: NodeJS.Platform;
    execProcessTable?: ExecProcessTableFn;
  },
): Promise<Map<number, number | null>> {
  const uniquePids = Array.from(
    new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0)),
  );
  const result = new Map<number, number | null>();
  for (const pid of uniquePids) {
    result.set(pid, null);
  }
  if (uniquePids.length === 0) {
    return result;
  }

  const platform = options?.platform ?? process.platform;
  const execFn = options?.execProcessTable ?? defaultExecProcessTable;

  try {
    let table: Map<number, ProcessTableEntry>;
    if (platform === 'win32') {
      const psScript =
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)" }';
      const { stdout } = await execFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: WIN32_CIM_TIMEOUT_MS, maxBuffer: MAX_PS_BUFFER_BYTES, windowsHide: true },
      );
      table = parseWindowsProcessTable(stdout);
    } else {
      const args = platform === 'darwin'
        ? ['-ax', '-o', 'pid=,ppid=,rss=']
        : ['-eo', 'pid=,ppid=,rss='];
      const { stdout } = await execFn('ps', args, {
        timeout: POSIX_PS_TIMEOUT_MS,
        maxBuffer: MAX_PS_BUFFER_BYTES,
        windowsHide: true,
      });
      table = parsePosixPsProcessTable(stdout);
    }

    const childrenByPpid = new Map<number, number[]>();
    for (const [pid, entry] of table.entries()) {
      const list = childrenByPpid.get(entry.ppid);
      if (list) list.push(pid);
      else childrenByPpid.set(entry.ppid, [pid]);
    }

    for (const pid of uniquePids) {
      result.set(pid, sumProcessTreeRssBytes(pid, table, childrenByPpid));
    }
  } catch {
    // Graceful platform fallback: leave rssBytes as null without failing runtime health API.
  }

  return result;
}

export type RuntimeHealthServiceDependencies = {
  nodesService: Pick<NodesService, 'getSelfId' | 'getSelfDisplayName' | 'getLocalPlatform'>;
  now?: () => Date;
  readProcessMemory?: () => RuntimeHealthProcessMemory;
  listPtys?: (options?: RuntimeHealthPtyInventoryOptions) => RuntimeHealthPtyInventoryRecord[];
  cleanupPtys?: (options: CleanupRuntimeHealthPtysOptions) => CleanupRuntimeHealthPtysResult;
  collectProcessRss?: (pids: readonly number[]) => Promise<Map<number, number | null>>;
  resolveAgentName?: (agentId: string) => string | null;
  claimedGraceMs?: number;
};

function defaultReadProcessMemory(): RuntimeHealthProcessMemory {
  const usage = process.memoryUsage();
  return {
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
  };
}

function defaultResolveAgentName(agentId: string): string | null {
  try {
    return workbenchAgentsDb.getAgent(agentId)?.name?.trim() || null;
  } catch {
    return null;
  }
}

export function createRuntimeHealthService(deps: RuntimeHealthServiceDependencies) {
  const nowFn = deps.now ?? (() => new Date());
  const readProcessMemory = deps.readProcessMemory ?? defaultReadProcessMemory;
  const listPtys = deps.listPtys ?? listRuntimeHealthPtys;
  const runCleanupPtys = deps.cleanupPtys ?? cleanupRuntimeHealthPtys;
  const collectRss = deps.collectProcessRss ?? ((pids) => collectProcessTreeRssBytes(pids, {
    platform: deps.nodesService.getLocalPlatform() as NodeJS.Platform,
  }));
  const resolveAgentName = deps.resolveAgentName ?? defaultResolveAgentName;

  async function getRuntimeHealthSnapshot(): Promise<NodeRuntimeHealthSnapshot> {
    const nowDate = nowFn();
    const nowMs = nowDate.getTime();
    const inventory = listPtys({
      now: nowMs,
      ...(deps.claimedGraceMs !== undefined ? { claimedGraceMs: deps.claimedGraceMs } : {}),
    });

    const pids = inventory
      .map((item) => item.pid)
      .filter((pid): pid is number => typeof pid === 'number' && pid > 0);
    const rssByPid = await collectRss(pids);

    const agentNameCache = new Map<string, string | null>();
    const lookupAgentName = (agentId: string | null): string | null => {
      if (!agentId) return null;
      if (agentNameCache.has(agentId)) {
        return agentNameCache.get(agentId) ?? null;
      }
      const name = resolveAgentName(agentId);
      agentNameCache.set(agentId, name);
      return name;
    };

    const ptys: RuntimeHealthPtyItem[] = [];
    let activeWsPtys = 0;
    let busyPtys = 0;
    let orphanPtys = 0;
    let headlessRunners = 0;
    let totalPtyRssBytes = 0;

    for (const item of inventory) {
      const runtimeMode = item.runtimeMode ?? 'pty';
      const rssBytes = item.pid !== null ? (rssByPid.get(item.pid) ?? null) : null;
      if (runtimeMode === 'headless') {
        headlessRunners += 1;
      }
      if (item.hasActiveWs) activeWsPtys += 1;
      if (item.busy) busyPtys += 1;
      if (item.isOrphan) orphanPtys += 1;
      if (typeof rssBytes === 'number' && Number.isFinite(rssBytes) && rssBytes > 0) {
        totalPtyRssBytes += rssBytes;
      }
      ptys.push({
        ptyKey: item.ptyKey,
        pid: item.pid,
        rssBytes,
        provider: item.provider,
        agentId: item.agentId,
        agentName: lookupAgentName(item.agentId),
        taskId: item.taskId,
        sessionId: item.sessionId,
        cwd: item.cwd,
        hasActiveWs: item.hasActiveWs,
        wsCount: item.wsCount,
        busy: item.busy,
        hasDraft: item.hasDraft,
        isOrphan: item.isOrphan,
        idleMs: item.idleMs,
        protected: item.protected,
        protectedReason: item.protectedReason,
        runtimeMode,
      });
    }

    const summary: RuntimeHealthSummary = {
      totalPtys: ptys.length - headlessRunners,
      activeWsPtys,
      busyPtys,
      orphanPtys,
      totalPtyRssBytes,
      headlessRunners,
    };

    return {
      ok: true,
      nodeId: deps.nodesService.getSelfId(),
      nodeName: deps.nodesService.getSelfDisplayName(),
      platform: deps.nodesService.getLocalPlatform(),
      capturedAt: nowDate.toISOString(),
      processMemory: readProcessMemory(),
      summary,
      ptys,
    };
  }

  async function cleanupPtys(
    input: RuntimeHealthCleanupRequest,
  ): Promise<RuntimeHealthCleanupResponse> {
    const nowMs = nowFn().getTime();
    const result = runCleanupPtys({
      mode: input.mode,
      ptyKeys: input.ptyKeys,
      now: nowMs,
      ...(deps.claimedGraceMs !== undefined ? { claimedGraceMs: deps.claimedGraceMs } : {}),
    });
    const snapshot = await getRuntimeHealthSnapshot();
    return {
      ok: true,
      nodeId: deps.nodesService.getSelfId(),
      terminated: result.terminated,
      skipped: result.skipped,
      snapshot,
    };
  }

  return {
    getRuntimeHealthSnapshot,
    cleanupPtys,
  };
}

export type RuntimeHealthService = ReturnType<typeof createRuntimeHealthService>;
