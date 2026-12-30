import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { Database } from 'better-sqlite3';

import { getConnection, getDefaultLocalPeerId } from '@/modules/database/connection.js';
import type {
  AgentArchivedProjectSummary,
  AgentAssignedTaskSummary,
  AgentProjectSummary,
  AgentStatus,
  AgentTemplateRecord,
  AgentTemplatesPayload,
  ProjectMemberRecord,
  ProjectMemberRole,
  WorkbenchAgentDbRecord,
  WorkbenchTaskPriority,
  WorkbenchTaskStatus,
} from '@/shared/types.js';

/** Canonical primary key for the single global agent prompt template in `workbench_agent_templates`. */
export const GLOBAL_AGENT_TEMPLATE_ID = '__global__';

const GLOBAL_TEMPLATE_SECTION_1_LINES = [
  '1. **全局工作台协作权限**：',
  '   - 个人目录用于存放个人记忆 `memory.md` 与笔记；可按项目需要自由读写全局 Workbench 下的业务仓库与任务目录，不受限于个人文件夹。',
] as const;

const GLOBAL_TEMPLATE_SECTION_2_TITLE = '**自主维护子任务看板（`friday task` CLI · 详见 `friday-cli` skill）**：';
const GLOBAL_TEMPLATE_SECTION_2_BODY_LINES = [
  '   - 接手项目需求后，先执行 `friday task list` / `friday task get <taskId>` 查阅项目目标、现有子任务与关联仓库；',
  '   - 领到多步或独立研发需求时，由执行 Agent 自主执行 `friday task create --parent <projectId> --assignee <agentId>` 拆解子任务、用 `friday task update <taskId>` 登记进度（长描述用 `--description-stdin`）；**几分钟的小微调不刷屏建碎片卡片**；',
  '   - 自测验证完成后将状态推进到 **`in_review`（待验收）**（5 态流转：`todo` → `in_progress` → `in_review` → `done`），关键产出用 `friday task attach <taskId> --path <path>` 挂载；',
  '   - **项目结项沉淀**：项目结项时将改动清单、关键决策与排查入口沉淀进项目目录文档（如 `SUMMARY.md`），并按下方第 4 条四维规范将跨项目上层经验沉淀进个人 `memory.md`。',
] as const;

const GLOBAL_TEMPLATE_SECTION_3_TITLE = '**透明沟通规范（`friday chat` CLI · 项目群优先 · 结构化 @）**：';
const GLOBAL_TEMPLATE_SECTION_3_BODY_LINES = [
  '   - **结构化唤醒铁律**：正文里手打 `@名字` 仅作展示，**不会触发唤醒或通知**！如需唤醒同事或提醒用户，必须在 `friday chat send` 中通过 `--mention <结构化ID>`（可重复，或 `--mentions`）传入结构化 ID（`agent:<nodeId>:<agentId>`、`session:<nodeId>:<taskId>:<sessionId>`、`<nodeId>:<taskId>:<sessionId>`、`task:<nodeId>:<taskId>`，从 `friday chat members` 的 `mentionId` 或频道成员列表获取；裸显示名会被服务端 `400` 拒绝）；',
  '   - **跨平台防转义**：多行正文或含反引号/引号内容优先使用 `--stdin`（heredoc / 管道）或 `--content-file <path>` 发送，命令会自动带上 `FRIDAY_ACTOR_TOKEN` 与 `FRIDAY_SESSION_ID`；',
  '   - **项目群优先**：凡属于具体项目的派活、进度同步、验收汇报与跨人协作，一律优先发到对应项目专属群（`--channel project:<uuid>`），用 `--mention` 传目标同事结构化 ID（或 `--mention all` 通知全员）精准唤醒（不传 `--mention` 时默认按频道策略唤醒）；',
  '   - **工作总群**：`--channel group` 用于跨项目全局同步与重要结论汇报；多机总控对等，总群不传 `--mention` 时不会自动唤醒任何一台机器的星期五，需唤醒指定节点总控请显式传入对方结构化 ID；',
  '   - **透明单聊**：`--to-agent` / `--to-task` / `dm:...` 仅用于不属于具体项目的零散私事或无项目群场景；',
  '   - 仅在需要用户拍板、审批或存在阻塞异常时，才加 `--mention user:global` 或 `--needs-user-attention`。',
] as const;

const GLOBAL_TEMPLATE_SECTION_4_LINES = [
  '4. **长期记忆沉淀规范（`memory.md` · 四维上层沉淀）**：',
  '   - **会话启动习惯**：新会话启动时先读个人 `memory.md`；凡涉及代码、文件或当前状态的记忆，一律先以当下实际为准，发现过时条目立即修正或删除；',
  '   - **主动沉淀 4 个上层维度**（不等结项——每次收到明确纠偏或认可、敲定高层决策、发现关键外部入口或完成阶段里程碑时主动更新）：',
  '     - **`user`（用户画像与偏好）**：用户与协作者的角色、技术背景、沟通风格、审美取向与长期工作偏好；',
  '     - **`feedback`（纠偏与确认规范）**：被纠正过「不要这样做」的避坑规矩，以及被明确认可「以后按此执行」的工作方式（写清规则 + 原因 + 适用场景）；',
  '     - **`project`（高层项目决策与约束）**：代码与 `git log` 读不出来的上层背景——架构选型理由、业务红线、非代码约定、关键外部依赖与阶段目标；',
  '     - **`reference`（外部系统与资料索引）**：文档库、看板、监控、部署节点与工具入口指针（只记入口，不抄全文）；',
  '   - **严格负面清单（严禁写入 `memory.md`）**：',
  '     - 不记具体操作流水账、单次调试步骤、临时待办或当前任务进度；',
  '     - 不记代码架构细节、文件路径、函数名（看代码即可，写记忆易过时误导）；',
  '     - 不记 Git 提交历史或改动清单（`git log` 与项目 `SUMMARY.md` 负责）；',
  '     - 不重复抄写 `AGENTS.md` 已有通用规矩；',
  '     - 严禁写入任何明文 API Key / Token / 密码。',
] as const;

/** Default global agent collaboration & kanban rules seeded into `workbench_agent_templates`. */
export const DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT = [
  ...GLOBAL_TEMPLATE_SECTION_1_LINES,
  `2. ${GLOBAL_TEMPLATE_SECTION_2_TITLE}`,
  ...GLOBAL_TEMPLATE_SECTION_2_BODY_LINES,
  `3. ${GLOBAL_TEMPLATE_SECTION_3_TITLE}`,
  ...GLOBAL_TEMPLATE_SECTION_3_BODY_LINES,
  ...GLOBAL_TEMPLATE_SECTION_4_LINES,
].join('\n');

const LEGACY_GLOBAL_TASKS_HEADER_RE =
  /^(\d+)\.\s+\*\*(?:自主维护子任务看板|项目与子任务看板维护)（`friday-tasks`\s*MCP[^）]*）\*\*[:：]\s*$/;
const LEGACY_GLOBAL_GROUP_HEADER_RE =
  /^(\d+)\.\s+\*\*(?:透明沟通规范|团队沟通)（`friday-group`\s*MCP[^）]*）\*\*[:：]\s*$/;

const LEGACY_SHIPPED_TASKS_MCP_BULLET_PATTERNS: readonly RegExp[] = [
  /^-\s+接手项目(?:需求)?后[，,]?\s*先(?:调用|用)\s+(?:`list_tasks`\s*\/\s*`get_task`|`get_task`\s*\/\s*`list_tasks`)[^\n]*(?:关联仓库|子任务)[；;。.]?\s*$/,
  /^-\s+(?:\*\*多步或独立需求自主建卡\*\*[:：]\s*)?领到多步[或/]独立研发需求时[^\n]*`create_task`[^\n]*`update_task`[^\n]*碎片卡片\*\*[；;。.]?\s*$/,
  /^-\s+(?:\*\*验收流转（5\s*态看板）\*\*[:：]\s*)?(?:任务)?自测(?:验证)?完成后[^\n]*`in_review`[^\n]*`attach_task_artifact`[^\n]*挂载[；;。.]?\s*$/,
];

const LEGACY_SHIPPED_TASKS_CLOSING_BULLET_RE =
  /^-\s+\*\*项目结项沉淀(?:（`SUMMARY\.md`）)?\*\*[:：]\s*项目结项时[^\n]*`SUMMARY\.md`[^\n]*`memory\.md`[；;。.]?\s*$/;

const LEGACY_SHIPPED_GROUP_MCP_BULLET_PATTERNS: readonly RegExp[] = [
  /^-\s+\*\*结构化唤醒铁律\*\*[:：][^\n]*`send_group_message`[^\n]*`list_group_members`[^\n]*[；;。.]?\s*$/,
  /^-\s+\*\*(?:项目群优先|项目内协作默认走项目专属群（`project:[^`]+`）)\*\*[:：][^\n]*(?:`channelId="project:|`project:|`mentions`|`sessionId`)[^\n]*[；;。.]?\s*$/,
  /^-\s+\*\*工作总群\*\*[:：]\s*`channelId="group"`[^\n]*(?:`_friday`|`mentions`)[^\n]*[；;。.]?\s*$/,
  /^-\s+\*\*(?:透明单聊|单聊（`dm:\.\.\.`）与总群（`group`）)\*\*[:：][^\n]*`dm:\.\.\.`[^\n]*[；;。.]?\s*$/,
  /^-\s+仅在需要(?:用户|老板)拍板、审批或存在阻塞异常时[^\n]*`needsUserAttention=true`[；;。.]?\s*$/,
];

type MarkdownFenceState = { char: string; length: number } | null;

function splitLineEol(line: string): { text: string; eol: string } {
  if (line.endsWith('\r\n')) return { text: line.slice(0, -2), eol: '\r\n' };
  if (line.endsWith('\n')) return { text: line.slice(0, -1), eol: '\n' };
  return { text: line, eol: '' };
}

function advanceFenceState(lineText: string, state: MarkdownFenceState): MarkdownFenceState {
  const match = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(lineText);
  if (!match) return state;
  const marker = match[1];
  const rest = match[2];
  if (!state) {
    if (marker[0] === '`' && rest.includes('`')) return state;
    return { char: marker[0], length: marker.length };
  }
  if (marker[0] === state.char && marker.length >= state.length && rest.trim() === '') {
    return null;
  }
  return state;
}

function countLeadingIndent(lineText: string): number {
  let width = 0;
  for (const ch of lineText) {
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 2;
    else break;
  }
  return width;
}

type IndentedBulletEntry = {
  isBullet: boolean;
  lines: string[];
};

function groupIndentedSubBullets(bodyLineTexts: readonly string[]): IndentedBulletEntry[] {
  let baseIndent = Number.POSITIVE_INFINITY;
  let fence: MarkdownFenceState = null;
  for (const text of bodyLineTexts) {
    const nextFence = advanceFenceState(text, fence);
    if (!fence && /^[ \t]+[-*]\s+/.test(text)) {
      baseIndent = Math.min(baseIndent, countLeadingIndent(text));
    }
    fence = nextFence;
  }

  const entries: IndentedBulletEntry[] = [];
  let current: IndentedBulletEntry | null = null;
  fence = null;
  for (const text of bodyLineTexts) {
    const nextFence = advanceFenceState(text, fence);
    const startsPrimaryBullet =
      !fence
      && Number.isFinite(baseIndent)
      && /^[ \t]+[-*]\s+/.test(text)
      && countLeadingIndent(text) <= baseIndent + 1;
    if (startsPrimaryBullet) {
      if (current) entries.push(current);
      current = { isBullet: true, lines: [text] };
    } else if (current) {
      current.lines.push(text);
    } else {
      current = { isBullet: false, lines: [text] };
    }
    fence = nextFence;
  }
  if (current) entries.push(current);
  return entries;
}

function trimEntryTrailingBlankLines(lines: readonly string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(0, end);
}

/**
 * Surgically and idempotently migrates shipped legacy FRIDAY MCP sections (`friday-tasks` MCP /
 * `friday-group` MCP) in the global template or an employee `AGENTS.md` to the current `friday` CLI
 * sections while 100% preserving user-authored sections, custom sub-bullets, BOM, and LF/CRLF endings.
 */
export function migrateLegacyGlobalAgentTemplateContent(rawContent: string): string {
  if (!rawContent || (!rawContent.includes('friday-tasks') && !rawContent.includes('friday-group'))) {
    return rawContent;
  }

  const bom = rawContent.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = bom ? rawContent.slice(1) : rawContent;
  const defaultEol = body.includes('\r\n') ? '\r\n' : '\n';
  const rawLines = body.split(/(?<=\n)/);

  const output: string[] = [];
  let changed = false;
  let fence: MarkdownFenceState = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const { text, eol } = splitLineEol(rawLines[i]);
    if (fence) {
      output.push(rawLines[i]);
      fence = advanceFenceState(text, fence);
      continue;
    }

    const nextFence = advanceFenceState(text, fence);
    if (nextFence) {
      output.push(rawLines[i]);
      fence = nextFence;
      continue;
    }

    const trimmedEnd = text.trimEnd();
    const tasksMatch = LEGACY_GLOBAL_TASKS_HEADER_RE.exec(trimmedEnd);
    const groupMatch = tasksMatch ? null : LEGACY_GLOBAL_GROUP_HEADER_RE.exec(trimmedEnd);
    const kind: 'tasks' | 'group' | null = tasksMatch ? 'tasks' : groupMatch ? 'group' : null;
    if (!kind) {
      output.push(rawLines[i]);
      continue;
    }

    const itemNumber = (tasksMatch ?? groupMatch)![1];
    let blockEnd = i + 1;
    let blockFence: MarkdownFenceState = null;
    while (blockEnd < rawLines.length) {
      const candidateText = splitLineEol(rawLines[blockEnd]).text;
      if (blockFence) {
        blockFence = advanceFenceState(candidateText, blockFence);
        blockEnd += 1;
        continue;
      }
      if (candidateText.trim() === '' || /^[ \t]+/.test(candidateText)) {
        blockFence = advanceFenceState(candidateText, blockFence);
        blockEnd += 1;
        continue;
      }
      break;
    }

    let contentEnd = blockEnd;
    while (contentEnd > i + 1 && splitLineEol(rawLines[contentEnd - 1]).text.trim() === '') {
      contentEnd -= 1;
    }

    const bodyLineTexts = rawLines.slice(i + 1, contentEnd).map((line) => splitLineEol(line).text);
    const entries = groupIndentedSubBullets(bodyLineTexts);

    let matchedShippedMcp = false;
    const preservedCustomLines: string[] = [];

    for (const entry of entries) {
      const trimmedLines = trimEntryTrailingBlankLines(entry.lines);
      if (trimmedLines.length === 0) continue;

      const singleLineTrimmed = trimmedLines.length === 1 ? trimmedLines[0].trim() : null;
      if (entry.isBullet && singleLineTrimmed !== null) {
        if (kind === 'tasks') {
          if (LEGACY_SHIPPED_TASKS_MCP_BULLET_PATTERNS.some((re) => re.test(singleLineTrimmed))) {
            matchedShippedMcp = true;
            continue;
          }
          if (LEGACY_SHIPPED_TASKS_CLOSING_BULLET_RE.test(singleLineTrimmed)) {
            continue;
          }
        } else if (LEGACY_SHIPPED_GROUP_MCP_BULLET_PATTERNS.some((re) => re.test(singleLineTrimmed))) {
          matchedShippedMcp = true;
          continue;
        }
      }

      preservedCustomLines.push(...trimmedLines);
    }

    if (!matchedShippedMcp) {
      output.push(rawLines[i]);
      continue;
    }

    const blockEol = eol || defaultEol;
    const endsWithNewline = splitLineEol(rawLines[contentEnd - 1]).eol.length > 0;
    const replacementLines =
      kind === 'tasks'
        ? [`${itemNumber}. ${GLOBAL_TEMPLATE_SECTION_2_TITLE}`, ...GLOBAL_TEMPLATE_SECTION_2_BODY_LINES, ...preservedCustomLines]
        : [`${itemNumber}. ${GLOBAL_TEMPLATE_SECTION_3_TITLE}`, ...GLOBAL_TEMPLATE_SECTION_3_BODY_LINES, ...preservedCustomLines];

    const renderedBlock = `${replacementLines.join(blockEol)}${endsWithNewline ? blockEol : ''}`;
    output.push(renderedBlock);
    for (let k = contentEnd; k < blockEnd; k += 1) {
      output.push(rawLines[k]);
    }
    changed = true;
    i = blockEnd - 1;
  }

  return changed ? `${bom}${output.join('')}` : rawContent;
}

type AgentRow = {
  id: string;
  node_id: string;
  name: string;
  is_coordinator: number;
  provider: string;
  model?: string | null;
  reasoning_effort?: string | null;
  service_tier?: string | null;
  session_id: string | null;
  avatar_pokemon_id: number | null;
  exp_tokens?: number | null;
  session_token_snapshots_json?: string | null;
  everstone?: number | null;
  workspace_dir: string;
  launch_cwd: string;
  status: AgentStatus;
  pending_handoff_path?: string | null;
  pending_handoff_attempts?: number | null;
  created_at: string;
  updated_at: string;
};

type AgentSessionHistoryRow = {
  id: number;
  agent_id: string;
  node_id: string;
  provider: string;
  session_id: string;
  model?: string | null;
  reasoning_effort?: string | null;
  service_tier?: string | null;
  transcript_path: string | null;
  handoff_path: string | null;
  exp_tokens: number;
  switch_reason: string;
  started_at: string | null;
  ended_at: string;
};

export type AgentSessionHistoryDbRecord = {
  id: number;
  agentId: string;
  nodeId: string;
  provider: string;
  sessionId: string;
  model: string | null;
  reasoningEffort: string | null;
  serviceTier: string | null;
  transcriptPath: string | null;
  handoffPath: string | null;
  expTokens: number;
  switchReason: string;
  startedAt: string | null;
  endedAt: string;
};

export type InsertAgentSessionHistoryInput = {
  agentId: string;
  nodeId?: string;
  provider: string;
  sessionId: string;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  transcriptPath?: string | null;
  handoffPath?: string | null;
  expTokens?: number;
  switchReason?: string;
  startedAt?: string | null;
  endedAt?: string;
};

export type AgentPendingHandoffRecord = {
  pendingHandoffPath: string | null;
  pendingHandoffAttempts: number;
};

export type ConsumePendingHandoffResult = {
  consumed: boolean;
  handoffPath: string | null;
  attempts: number;
};

type ProjectMemberRow = {
  project_node_id: string;
  project_id: string;
  agent_id: string;
  agent_node_id: string;
  member_role: string;
  joined_at: string;
  unbound_at: string | null;
  agent_name?: string | null;
  agent_is_coordinator?: number | null;
  agent_provider?: string | null;
  agent_session_id?: string | null;
  agent_avatar_pokemon_id?: number | null;
  agent_workspace_dir?: string | null;
  agent_launch_cwd?: string | null;
  agent_status?: AgentStatus | null;
};

type AgentProjectRow = {
  project_node_id: string;
  project_id: string;
  agent_id: string;
  member_role: string;
  joined_at: string;
  unbound_at?: string | null;
  project_title: string | null;
  project_status: WorkbenchTaskStatus | null;
};

type AgentAssignedTaskRow = {
  id: string;
  node_id: string;
  parent_id: string | null;
  parent_title: string | null;
  title: string;
  status: WorkbenchTaskStatus;
  priority: WorkbenchTaskPriority;
  updated_at: string;
  assignee_agent_id: string;
};

type AgentTemplateRow = {
  id: string;
  content: string;
  created_at: string;
  updated_at: string;
};

export type CreateWorkbenchAgentDbInput = {
  id: string;
  nodeId?: string;
  name: string;
  isCoordinator?: boolean;
  provider?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  expTokens?: number;
  sessionTokenSnapshots?: Record<string, number>;
  everstone?: boolean;
  workspaceDir?: string;
  launchCwd?: string;
  status?: AgentStatus;
  createdAt?: string;
  updatedAt?: string;
};

export type UpdateWorkbenchAgentDbPatch = {
  name?: string;
  provider?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  expTokens?: number;
  sessionTokenSnapshots?: Record<string, number>;
  everstone?: boolean;
  workspaceDir?: string;
  launchCwd?: string;
  status?: AgentStatus;
  updatedAt?: string;
};

export type RecordSessionTokensResult = {
  updated: boolean;
  delta: number;
  expTokens: number;
  agent: WorkbenchAgentDbRecord | null;
};

export type ListWorkbenchAgentsDbOptions = {
  nodeId?: string;
  includeArchived?: boolean;
  query?: string;
};

export type BindProjectMemberDbInput = {
  projectNodeId?: string;
  projectId: string;
  agentId: string;
  agentNodeId?: string;
  memberRole?: ProjectMemberRole;
  joinedAt?: string;
};

function normalizeNodeId(nodeId?: string): string {
  return nodeId?.trim() || getDefaultLocalPeerId();
}

function normalizeNonNegativeInt(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function normalizeSessionTokenSnapshots(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (!cleanKey) continue;
    clean[cleanKey] = normalizeNonNegativeInt(value);
  }
  return clean;
}

function parseSessionTokenSnapshotsJson(raw: string | null | undefined): Record<string, number> {
  if (!raw || typeof raw !== 'string') return {};
  try {
    return normalizeSessionTokenSnapshots(JSON.parse(raw));
  } catch {
    return {};
  }
}

function mapAgentSessionHistoryRow(row: AgentSessionHistoryRow): AgentSessionHistoryDbRecord {
  return {
    id: row.id,
    agentId: row.agent_id,
    nodeId: row.node_id,
    provider: row.provider,
    sessionId: row.session_id,
    model: normalizeOptionalText(row.model),
    reasoningEffort: normalizeOptionalText(row.reasoning_effort),
    serviceTier: normalizeOptionalText(row.service_tier),
    transcriptPath: row.transcript_path ?? null,
    handoffPath: row.handoff_path ?? null,
    expTokens: normalizeNonNegativeInt(row.exp_tokens),
    switchReason: row.switch_reason || 'engine_switch',
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at,
  };
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mapAgentRow(row: AgentRow): WorkbenchAgentDbRecord {
  return {
    id: row.id,
    nodeId: row.node_id,
    name: row.name,
    isCoordinator: row.is_coordinator === 1,
    provider: row.provider,
    model: normalizeOptionalText(row.model),
    reasoningEffort: normalizeOptionalText(row.reasoning_effort),
    serviceTier: normalizeOptionalText(row.service_tier),
    sessionId: row.session_id ?? null,
    avatarPokemonId: row.avatar_pokemon_id ?? null,
    expTokens: normalizeNonNegativeInt(row.exp_tokens),
    sessionTokenSnapshots: parseSessionTokenSnapshotsJson(row.session_token_snapshots_json),
    everstone: Boolean(row.everstone),
    workspaceDir: row.workspace_dir ?? '',
    launchCwd: row.launch_cwd ?? '',
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapProjectMemberRow(row: ProjectMemberRow): ProjectMemberRecord {
  const hasJoinedAgent = typeof row.agent_name === 'string' && row.agent_name.length > 0;
  return {
    projectNodeId: row.project_node_id,
    projectId: row.project_id,
    agentId: row.agent_id,
    agentNodeId: row.agent_node_id,
    memberRole: row.member_role as ProjectMemberRole,
    joinedAt: row.joined_at,
    unboundAt: row.unbound_at ?? null,
    ...(hasJoinedAgent
      ? {
          agent: {
            id: row.agent_id,
            nodeId: row.agent_node_id,
            name: row.agent_name!,
            isCoordinator: row.agent_is_coordinator === 1,
            provider: row.agent_provider ?? 'agy',
            sessionId: row.agent_session_id ?? null,
            avatarPokemonId: row.agent_avatar_pokemon_id ?? null,
            workspaceDir: row.agent_workspace_dir ?? '',
            launchCwd: row.agent_launch_cwd ?? '',
            status: row.agent_status ?? 'active',
          },
        }
      : {}),
  };
}

function mapTemplateRow(row: AgentTemplateRow): AgentTemplateRecord {
  return {
    id: row.id,
    content: row.content,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Creates a SQLite repository for `workbench_agents`, `workbench_project_members`,
 * and `workbench_agent_templates`, supporting FRIDAY 2.0 person=session records,
 * one shared template, and Project <-> Agent bidirectional lookups.
 */
export function createWorkbenchAgentsRepository(resolveDb: () => Database = getConnection) {
  const hasTable = (db: Database, tableName: string): boolean =>
    Boolean(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(tableName),
    );

  const ensureDefaultTemplatesSeeded = (): void => {
    const db = resolveDb();
    if (!hasTable(db, 'workbench_agent_templates')) return;
    const inserted = db
      .prepare('INSERT OR IGNORE INTO workbench_agent_templates (id, content) VALUES (?, ?)')
      .run(GLOBAL_AGENT_TEMPLATE_ID, DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT);
    if (inserted.changes > 0) return;

    const existing = db
      .prepare('SELECT content FROM workbench_agent_templates WHERE id = ?')
      .get(GLOBAL_AGENT_TEMPLATE_ID) as { content: string } | undefined;
    if (!existing) return;

    const migrated = migrateLegacyGlobalAgentTemplateContent(existing.content);
    if (migrated !== existing.content) {
      const nowIso = new Date().toISOString();
      db.prepare(
        'UPDATE workbench_agent_templates SET content = ?, updated_at = ? WHERE id = ? AND content = ?',
      ).run(migrated, nowIso, GLOBAL_AGENT_TEMPLATE_ID, existing.content);
    }
  };
  const hasAgent = (id: string): boolean => {
    const db = resolveDb();
    const row = db
      .prepare('SELECT 1 AS found FROM workbench_agents WHERE id = ? LIMIT 1')
      .get(id) as { found: number } | undefined;
    return Boolean(row);
  };

  const getAgent = (id: string): WorkbenchAgentDbRecord | null => {
    const db = resolveDb();
    const row = db
      .prepare('SELECT * FROM workbench_agents WHERE id = ?')
      .get(id) as AgentRow | undefined;
    return row ? mapAgentRow(row) : null;
  };

  const getAgentBySession = (
    provider: string,
    sessionId: string,
    nodeId?: string,
  ): WorkbenchAgentDbRecord | null => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    const cleanSession = sessionId.trim();
    if (!cleanSession) return null;
    const row = db
      .prepare(
        'SELECT * FROM workbench_agents WHERE node_id = ? AND provider = ? AND session_id = ? LIMIT 1',
      )
      .get(nId, provider.trim(), cleanSession) as AgentRow | undefined;
    return row ? mapAgentRow(row) : null;
  };

  const listAgents = (options: ListWorkbenchAgentsDbOptions = {}): WorkbenchAgentDbRecord[] => {
    const db = resolveDb();
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (options.nodeId?.trim()) {
      clauses.push('node_id = ?');
      params.push(options.nodeId.trim());
    }
    if (!options.includeArchived) {
      clauses.push("status <> 'archived'");
    }
    if (options.query?.trim()) {
      const pattern = `%${options.query.trim().toLowerCase()}%`;
      clauses.push('(lower(id) LIKE ? OR lower(name) LIKE ?)');
      params.push(pattern, pattern);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM workbench_agents ${where} ORDER BY created_at ASC, id ASC`)
      .all(...params) as AgentRow[];
    return rows.map(mapAgentRow);
  };

  const createAgent = (input: CreateWorkbenchAgentDbInput): WorkbenchAgentDbRecord => {
    const db = resolveDb();
    const nowIso = new Date().toISOString();
    const createdAt = input.createdAt?.trim() || nowIso;
    const updatedAt = input.updatedAt?.trim() || createdAt;
    const nId = normalizeNodeId(input.nodeId);

    const expTokens = normalizeNonNegativeInt(input.expTokens);
    const snapshotsJson = JSON.stringify(normalizeSessionTokenSnapshots(input.sessionTokenSnapshots));
    const everstone = input.everstone ? 1 : 0;

    db.prepare(`
      INSERT INTO workbench_agents (
        id, node_id, name, is_coordinator, provider, model, reasoning_effort, service_tier, session_id,
        avatar_pokemon_id, exp_tokens, session_token_snapshots_json, everstone,
        workspace_dir, launch_cwd, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      nId,
      input.name.trim(),
      input.isCoordinator === true ? 1 : 0,
      input.provider?.trim() || 'agy',
      normalizeOptionalText(input.model),
      normalizeOptionalText(input.reasoningEffort),
      normalizeOptionalText(input.serviceTier),
      input.sessionId?.trim() || null,
      input.avatarPokemonId ?? null,
      expTokens,
      snapshotsJson,
      everstone,
      input.workspaceDir ?? '',
      input.workspaceDir ?? '',
      input.status ?? 'active',
      createdAt,
      updatedAt,
    );

    const created = getAgent(input.id);
    if (!created) {
      throw new Error(`Failed to reload newly created agent "${input.id}"`);
    }
    return created;
  };

  const updateAgent = (
    id: string,
    patch: UpdateWorkbenchAgentDbPatch,
  ): WorkbenchAgentDbRecord | null => {
    const db = resolveDb();
    const existing = db
      .prepare('SELECT * FROM workbench_agents WHERE id = ?')
      .get(id) as AgentRow | undefined;
    if (!existing) return null;

    const updatedAt = patch.updatedAt?.trim() || new Date().toISOString();
    const nextExpTokens =
      patch.expTokens !== undefined
        ? normalizeNonNegativeInt(patch.expTokens)
        : normalizeNonNegativeInt(existing.exp_tokens);
    const nextSnapshotsJson =
      patch.sessionTokenSnapshots !== undefined
        ? JSON.stringify(normalizeSessionTokenSnapshots(patch.sessionTokenSnapshots))
        : (existing.session_token_snapshots_json ?? '{}');
    const nextEverstone =
      patch.everstone !== undefined
        ? (patch.everstone ? 1 : 0)
        : (existing.everstone ? 1 : 0);

    db.prepare(`
      UPDATE workbench_agents
      SET name = ?,
          provider = ?,
          model = ?,
          reasoning_effort = ?,
          service_tier = ?,
          session_id = ?,
          avatar_pokemon_id = ?,
          exp_tokens = ?,
          session_token_snapshots_json = ?,
          everstone = ?,
          workspace_dir = ?,
          launch_cwd = ?,
          status = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      patch.name !== undefined ? patch.name.trim() : existing.name,
      patch.provider !== undefined ? (patch.provider.trim() || 'agy') : existing.provider,
      patch.model !== undefined ? normalizeOptionalText(patch.model) : normalizeOptionalText(existing.model),
      patch.reasoningEffort !== undefined
        ? normalizeOptionalText(patch.reasoningEffort)
        : normalizeOptionalText(existing.reasoning_effort),
      patch.serviceTier !== undefined
        ? normalizeOptionalText(patch.serviceTier)
        : normalizeOptionalText(existing.service_tier),
      patch.sessionId !== undefined ? (patch.sessionId?.trim() || null) : existing.session_id,
      patch.avatarPokemonId !== undefined ? patch.avatarPokemonId : existing.avatar_pokemon_id,
      nextExpTokens,
      nextSnapshotsJson,
      nextEverstone,
      patch.workspaceDir !== undefined ? patch.workspaceDir : existing.workspace_dir,
      patch.workspaceDir ?? existing.workspace_dir,
      patch.status !== undefined ? patch.status : existing.status,
      updatedAt,
      id,
    );

    return getAgent(id);
  };

  /**
   * Permanently deletes an agent row and its DB references (`workbench_project_members`,
   * `workbench_tasks.assignee_agent_id = NULL`) inside a single transaction without touching disk files.
   */
  const deleteAgent = (agentId: string, nodeId?: string): boolean => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    const cleanId = agentId.trim();
    if (!cleanId) return false;

    const runTx = db.transaction(() => {
      if (hasTable(db, 'workbench_project_members')) {
        db.prepare(
          'DELETE FROM workbench_project_members WHERE agent_id = ? AND agent_node_id = ?',
        ).run(cleanId, nId);
      }
      if (hasTable(db, 'workbench_tasks')) {
        const taskCols = (db.prepare('PRAGMA table_info(workbench_tasks)').all() as Array<{ name: string }>).map(
          (c) => c.name,
        );
        if (taskCols.includes('assignee_node_id')) {
          db.prepare(
            `UPDATE workbench_tasks
             SET assignee_agent_id = NULL, assignee_node_id = NULL
             WHERE assignee_agent_id = ?
               AND COALESCE(NULLIF(TRIM(assignee_node_id), ''), node_id) = ?`,
          ).run(cleanId, nId);
        } else {
          db.prepare(
            'UPDATE workbench_tasks SET assignee_agent_id = NULL WHERE node_id = ? AND assignee_agent_id = ?',
          ).run(nId, cleanId);
        }
      }
      if (hasTable(db, 'agent_session_history')) {
        db.prepare(
          'DELETE FROM agent_session_history WHERE agent_id = ? AND node_id = ?',
        ).run(cleanId, nId);
      }
      const info = db
        .prepare('DELETE FROM workbench_agents WHERE id = ? AND node_id = ?')
        .run(cleanId, nId);
      return info.changes > 0;
    });
    return runTx();
  };

  /**
   * Atomically records the latest observed non-cached token total for one agent session.
   * Monotonic & idempotent: only positive deltas (`observed > prevSnapshot`) are added to
   * `exp_tokens` and persisted into `session_token_snapshots_json`.
   */
  const recordSessionTokens = (
    agentId: string,
    sessionId: string,
    observedNonCachedTokens: number,
    nodeId?: string,
  ): RecordSessionTokensResult => {
    const cleanAgentId = agentId.trim();
    const cleanSessionId = sessionId.trim();
    const observed = normalizeNonNegativeInt(observedNonCachedTokens);
    if (!cleanAgentId || !cleanSessionId || !Number.isFinite(observedNonCachedTokens) || observedNonCachedTokens < 0) {
      const existing = cleanAgentId ? getAgent(cleanAgentId) : null;
      return {
        updated: false,
        delta: 0,
        expTokens: existing?.expTokens ?? 0,
        agent: existing,
      };
    }

    const db = resolveDb();
    const nId = nodeId?.trim();

    const runTx = db.transaction((): RecordSessionTokensResult => {
      const row = (
        nId
          ? db.prepare('SELECT * FROM workbench_agents WHERE id = ? AND node_id = ?').get(cleanAgentId, nId)
          : db.prepare('SELECT * FROM workbench_agents WHERE id = ?').get(cleanAgentId)
      ) as AgentRow | undefined;

      if (!row) {
        return { updated: false, delta: 0, expTokens: 0, agent: null };
      }

      const currentExpTokens = normalizeNonNegativeInt(row.exp_tokens);
      const snapshots = parseSessionTokenSnapshotsJson(row.session_token_snapshots_json);
      const prevSnapshot = snapshots[cleanSessionId] ?? 0;

      if (observed <= prevSnapshot) {
        return {
          updated: false,
          delta: 0,
          expTokens: currentExpTokens,
          agent: mapAgentRow(row),
        };
      }

      const delta = observed - prevSnapshot;
      const nextExpTokens = currentExpTokens + delta;
      const nextSnapshots: Record<string, number> = {
        ...snapshots,
        [cleanSessionId]: observed,
      };
      const nextSnapshotsJson = JSON.stringify(nextSnapshots);

      db.prepare(`
        UPDATE workbench_agents
        SET exp_tokens = ?,
            session_token_snapshots_json = ?
        WHERE id = ?
      `).run(nextExpTokens, nextSnapshotsJson, row.id);

      const reloaded = db
        .prepare('SELECT * FROM workbench_agents WHERE id = ?')
        .get(row.id) as AgentRow;

      return {
        updated: true,
        delta,
        expTokens: nextExpTokens,
        agent: mapAgentRow(reloaded),
      };
    });

    return runTx();
  };

  const hasProjectMembershipRecord = (options: {
    projectNodeId?: string;
    projectId: string;
    agentId: string;
    agentNodeId?: string;
  }): boolean => {
    const db = resolveDb();
    const projectNodeId = normalizeNodeId(options.projectNodeId);
    const cleanAgentNodeId = options.agentNodeId?.trim();
    const row = (
      cleanAgentNodeId
        ? db
            .prepare(
              'SELECT 1 AS found FROM workbench_project_members WHERE project_node_id = ? AND project_id = ? AND agent_node_id = ? AND agent_id = ? LIMIT 1',
            )
            .get(projectNodeId, options.projectId, cleanAgentNodeId, options.agentId)
        : db
            .prepare(
              'SELECT 1 AS found FROM workbench_project_members WHERE project_node_id = ? AND project_id = ? AND agent_id = ? LIMIT 1',
            )
            .get(projectNodeId, options.projectId, options.agentId)
    ) as { found: number } | undefined;
    return Boolean(row);
  };

  const bindProjectMember = (input: BindProjectMemberDbInput): ProjectMemberRecord => {
    const db = resolveDb();
    const projectNodeId = normalizeNodeId(input.projectNodeId);
    const agentNodeId = normalizeNodeId(input.agentNodeId);
    const memberRole = input.memberRole?.trim() || 'member';
    const joinedAt = input.joinedAt?.trim() || new Date().toISOString();

    db.prepare(`
      INSERT INTO workbench_project_members (
        project_node_id, project_id, agent_id, agent_node_id, member_role, joined_at, unbound_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(project_node_id, project_id, agent_node_id, agent_id) DO UPDATE SET
        member_role = excluded.member_role,
        joined_at = CASE
          WHEN workbench_project_members.unbound_at IS NOT NULL THEN excluded.joined_at
          ELSE workbench_project_members.joined_at
        END,
        unbound_at = NULL
    `).run(projectNodeId, input.projectId, input.agentId, agentNodeId, memberRole, joinedAt);

    const row = db
      .prepare(`
        SELECT
          m.project_node_id, m.project_id, m.agent_id, m.agent_node_id,
          m.member_role, m.joined_at, m.unbound_at,
          a.name AS agent_name, a.is_coordinator AS agent_is_coordinator, a.provider AS agent_provider,
          a.session_id AS agent_session_id, a.avatar_pokemon_id AS agent_avatar_pokemon_id,
          a.workspace_dir AS agent_workspace_dir, a.launch_cwd AS agent_launch_cwd,
          a.status AS agent_status
        FROM workbench_project_members m
        LEFT JOIN workbench_agents a ON a.id = m.agent_id AND a.node_id = m.agent_node_id
        WHERE m.project_node_id = ? AND m.project_id = ? AND m.agent_node_id = ? AND m.agent_id = ?
      `)
      .get(projectNodeId, input.projectId, agentNodeId, input.agentId) as ProjectMemberRow;
    return mapProjectMemberRow(row);
  };

  const unbindProjectMember = (options: {
    projectNodeId?: string;
    projectId: string;
    agentId: string;
    agentNodeId?: string;
    unboundAt?: string;
  }): boolean => {
    const db = resolveDb();
    const projectNodeId = normalizeNodeId(options.projectNodeId);
    const unboundAt = options.unboundAt?.trim() || new Date().toISOString();
    const cleanAgentNodeId = options.agentNodeId?.trim();
    const info = cleanAgentNodeId
      ? db
          .prepare(`
            UPDATE workbench_project_members
            SET unbound_at = ?
            WHERE project_node_id = ? AND project_id = ? AND agent_node_id = ? AND agent_id = ? AND unbound_at IS NULL
          `)
          .run(unboundAt, projectNodeId, options.projectId, cleanAgentNodeId, options.agentId)
      : db
          .prepare(`
            UPDATE workbench_project_members
            SET unbound_at = ?
            WHERE project_node_id = ? AND project_id = ? AND agent_id = ? AND unbound_at IS NULL
          `)
          .run(unboundAt, projectNodeId, options.projectId, options.agentId);
    return info.changes > 0;
  };

  const listProjectMembers = (options: {
    projectNodeId?: string;
    projectId: string;
    includeUnbound?: boolean;
  }): ProjectMemberRecord[] => {
    const db = resolveDb();
    const projectNodeId = normalizeNodeId(options.projectNodeId);
    const unboundFilter = options.includeUnbound ? '' : 'AND m.unbound_at IS NULL';
    const rows = db
      .prepare(`
        SELECT
          m.project_node_id, m.project_id, m.agent_id, m.agent_node_id,
          m.member_role, m.joined_at, m.unbound_at,
          a.name AS agent_name, a.is_coordinator AS agent_is_coordinator, a.provider AS agent_provider,
          a.session_id AS agent_session_id, a.avatar_pokemon_id AS agent_avatar_pokemon_id,
          a.workspace_dir AS agent_workspace_dir, a.launch_cwd AS agent_launch_cwd,
          a.status AS agent_status
        FROM workbench_project_members m
        LEFT JOIN workbench_agents a ON a.id = m.agent_id AND a.node_id = m.agent_node_id
        WHERE m.project_node_id = ? AND m.project_id = ? ${unboundFilter}
        ORDER BY
          CASE WHEN lower(m.member_role) = 'pm' THEN 0 ELSE 1 END ASC,
          m.joined_at ASC,
          m.agent_id ASC
      `)
      .all(projectNodeId, options.projectId) as ProjectMemberRow[];
    return rows.map(mapProjectMemberRow);
  };

  const unbindAllProjectMembers = (options: {
    projectNodeId?: string;
    projectId: string;
    unboundAt?: string;
  }): ProjectMemberRecord[] => {
    const db = resolveDb();
    if (!hasTable(db, 'workbench_project_members')) return [];
    const projectNodeId = normalizeNodeId(options.projectNodeId);
    const unboundAt = options.unboundAt?.trim() || new Date().toISOString();
    const activeMembers = listProjectMembers({
      projectNodeId,
      projectId: options.projectId,
      includeUnbound: false,
    });
    if (activeMembers.length === 0) return [];

    db.prepare(`
      UPDATE workbench_project_members
      SET unbound_at = ?
      WHERE project_node_id = ? AND project_id = ? AND unbound_at IS NULL
    `).run(unboundAt, projectNodeId, options.projectId);

    return activeMembers.map((member) => ({
      ...member,
      unboundAt,
    }));
  };

  const listProjectMembersByNode = (options?: {
    projectNodeId?: string;
    includeUnbound?: boolean;
  }): Map<string, ProjectMemberRecord[]> => {
    const db = resolveDb();
    const projectNodeId = normalizeNodeId(options?.projectNodeId);
    const unboundFilter = options?.includeUnbound ? '' : 'AND m.unbound_at IS NULL';
    const rows = db
      .prepare(`
        SELECT
          m.project_node_id, m.project_id, m.agent_id, m.agent_node_id,
          m.member_role, m.joined_at, m.unbound_at,
          a.name AS agent_name, a.is_coordinator AS agent_is_coordinator, a.provider AS agent_provider,
          a.session_id AS agent_session_id, a.avatar_pokemon_id AS agent_avatar_pokemon_id,
          a.workspace_dir AS agent_workspace_dir, a.launch_cwd AS agent_launch_cwd,
          a.status AS agent_status
        FROM workbench_project_members m
        LEFT JOIN workbench_agents a ON a.id = m.agent_id AND a.node_id = m.agent_node_id
        WHERE m.project_node_id = ? ${unboundFilter}
        ORDER BY
          CASE WHEN lower(m.member_role) = 'pm' THEN 0 ELSE 1 END ASC,
          m.joined_at ASC,
          m.agent_id ASC
      `)
      .all(projectNodeId) as ProjectMemberRow[];

    const byProject = new Map<string, ProjectMemberRecord[]>();
    for (const row of rows) {
      const list = byProject.get(row.project_id) ?? [];
      list.push(mapProjectMemberRow(row));
      byProject.set(row.project_id, list);
    }
    return byProject;
  };

  const listAgentProjectsMap = (options?: {
    agentNodeId?: string;
    includeArchivedProjects?: boolean;
  }): Map<string, AgentProjectSummary[]> => {
    const db = resolveDb();
    const clauses = ['m.unbound_at IS NULL'];
    const params: unknown[] = [];

    if (options?.agentNodeId?.trim()) {
      clauses.push('m.agent_node_id = ?');
      params.push(options.agentNodeId.trim());
    }
    if (!options?.includeArchivedProjects) {
      clauses.push("(t.status IS NULL OR LOWER(TRIM(t.status)) <> 'archived')");
    }

    const rows = db
      .prepare(`
        SELECT
          m.project_node_id, m.project_id, m.agent_id, m.member_role, m.joined_at,
          t.title AS project_title, t.status AS project_status
        FROM workbench_project_members m
        LEFT JOIN workbench_tasks t
          ON t.node_id = m.project_node_id AND t.id = m.project_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY m.joined_at ASC, m.project_id ASC
      `)
      .all(...params) as AgentProjectRow[];

    const byAgent = new Map<string, AgentProjectSummary[]>();
    for (const row of rows) {
      const list = byAgent.get(row.agent_id) ?? [];
      list.push({
        projectId: row.project_id,
        projectNodeId: row.project_node_id,
        projectTitle: row.project_title || row.project_id,
        projectStatus: row.project_status ?? 'in_progress',
        memberRole: row.member_role as ProjectMemberRole,
        joinedAt: row.joined_at,
      });
      byAgent.set(row.agent_id, list);
    }
    return byAgent;
  };

  const listAgentArchivedProjectsMap = (options?: {
    agentNodeId?: string;
  }): Map<string, AgentArchivedProjectSummary[]> => {
    const db = resolveDb();
    const clauses = ["(m.unbound_at IS NOT NULL OR LOWER(TRIM(COALESCE(t.status, ''))) = 'archived')"];
    const params: unknown[] = [];

    if (options?.agentNodeId?.trim()) {
      clauses.push('m.agent_node_id = ?');
      params.push(options.agentNodeId.trim());
    }

    const rows = db
      .prepare(`
        SELECT
          m.project_node_id, m.project_id, m.agent_id, m.member_role, m.joined_at, m.unbound_at,
          t.title AS project_title, t.status AS project_status
        FROM workbench_project_members m
        LEFT JOIN workbench_tasks t
          ON t.node_id = m.project_node_id AND t.id = m.project_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY COALESCE(m.unbound_at, m.joined_at) DESC, m.project_id ASC
      `)
      .all(...params) as AgentProjectRow[];

    const byAgent = new Map<string, AgentArchivedProjectSummary[]>();
    for (const row of rows) {
      const list = byAgent.get(row.agent_id) ?? [];
      list.push({
        projectId: row.project_id,
        projectNodeId: row.project_node_id,
        projectTitle: row.project_title || row.project_id,
        projectStatus: row.project_status ?? 'archived',
        memberRole: row.member_role as ProjectMemberRole,
        joinedAt: row.joined_at,
        unboundAt: row.unbound_at ?? null,
      });
      byAgent.set(row.agent_id, list);
    }
    return byAgent;
  };

  const listAgentAssignedTasksMap = (options?: {
    nodeId?: string;
    assigneeNodeId?: string;
  }): Map<string, AgentAssignedTaskSummary[]> => {
    const db = resolveDb();
    if (!hasTable(db, 'workbench_tasks')) {
      return new Map();
    }
    const taskCols = (db.prepare('PRAGMA table_info(workbench_tasks)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    const hasAssigneeNodeCol = taskCols.includes('assignee_node_id');
    const clauses = ["t.assignee_agent_id IS NOT NULL AND trim(t.assignee_agent_id) <> ''"];
    const params: unknown[] = [];

    if (options?.nodeId?.trim()) {
      clauses.push('t.node_id = ?');
      params.push(options.nodeId.trim());
    }
    const targetAssigneeNodeId = options?.assigneeNodeId?.trim() || options?.nodeId?.trim();
    if (targetAssigneeNodeId && hasAssigneeNodeCol) {
      clauses.push("COALESCE(NULLIF(TRIM(t.assignee_node_id), ''), t.node_id) = ?");
      params.push(targetAssigneeNodeId);
    }

    const rows = db
      .prepare(`
        SELECT
          t.id, t.node_id, t.parent_id, p.title AS parent_title,
          t.title, t.status, t.priority, t.updated_at, t.assignee_agent_id
        FROM workbench_tasks t
        LEFT JOIN workbench_tasks p
          ON p.node_id = t.node_id AND p.id = t.parent_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY t.updated_at DESC, t.id ASC
      `)
      .all(...params) as AgentAssignedTaskRow[];

    const byAgent = new Map<string, AgentAssignedTaskSummary[]>();
    for (const row of rows) {
      const list = byAgent.get(row.assignee_agent_id) ?? [];
      list.push({
        id: row.id,
        nodeId: row.node_id,
        parentId: row.parent_id ?? null,
        parentTitle: row.parent_title ?? null,
        title: row.title,
        status: row.status,
        priority: row.priority,
        updatedAt: row.updated_at,
      });
      byAgent.set(row.assignee_agent_id, list);
    }
    return byAgent;
  };

  /**
   * Lists tasks hosted on `options.nodeId` (default this node's canonical `peerId`) whose `assignee_node_id` points
   * to a remote peer node (i.e. cross-node subtask assignments), grouped by `(agentNodeId, agentId)`.
   */
  const listBorrowedAssignedTasks = (options?: {
    nodeId?: string;
  }): Array<{
    agentNodeId: string;
    agentId: string;
    tasks: AgentAssignedTaskSummary[];
  }> => {
    const db = resolveDb();
    if (!hasTable(db, 'workbench_tasks')) {
      return [];
    }
    const taskCols = (db.prepare('PRAGMA table_info(workbench_tasks)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    if (!taskCols.includes('assignee_node_id')) {
      return [];
    }
    const nId = normalizeNodeId(options?.nodeId);
    type BorrowedTaskRow = AgentAssignedTaskRow & { assignee_node_id: string };
    const rows = db
      .prepare(`
        SELECT
          t.id, t.node_id, t.parent_id, p.title AS parent_title,
          t.title, t.status, t.priority, t.updated_at,
          t.assignee_agent_id, t.assignee_node_id
        FROM workbench_tasks t
        LEFT JOIN workbench_tasks p
          ON p.node_id = t.node_id AND p.id = t.parent_id
        WHERE t.node_id = ?
          AND t.assignee_agent_id IS NOT NULL AND trim(t.assignee_agent_id) <> ''
          AND t.assignee_node_id IS NOT NULL AND trim(t.assignee_node_id) <> ''
          AND trim(t.assignee_node_id) <> t.node_id
        ORDER BY t.updated_at DESC, t.id ASC
      `)
      .all(nId) as BorrowedTaskRow[];

    const grouped = new Map<string, { agentNodeId: string; agentId: string; tasks: AgentAssignedTaskSummary[] }>();
    for (const row of rows) {
      const agentNodeId = row.assignee_node_id.trim();
      const agentId = row.assignee_agent_id.trim();
      const key = `${agentNodeId}\0${agentId}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = { agentNodeId, agentId, tasks: [] };
        grouped.set(key, entry);
      }
      entry.tasks.push({
        id: row.id,
        nodeId: row.node_id,
        parentId: row.parent_id ?? null,
        parentTitle: row.parent_title ?? null,
        title: row.title,
        status: row.status,
        priority: row.priority,
        updatedAt: row.updated_at,
      });
    }
    return Array.from(grouped.values());
  };

  const getGlobalTemplate = (): AgentTemplateRecord => {
    ensureDefaultTemplatesSeeded();
    const db = resolveDb();
    const row = db
      .prepare('SELECT * FROM workbench_agent_templates WHERE id = ?')
      .get(GLOBAL_AGENT_TEMPLATE_ID) as AgentTemplateRow | undefined;
    if (row) return mapTemplateRow(row);
    const nowIso = new Date().toISOString();
    return {
      id: GLOBAL_AGENT_TEMPLATE_ID,
      content: DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  };

  const getTemplates = (): AgentTemplatesPayload => ({ globalTemplate: getGlobalTemplate() });

  const updateGlobalTemplate = (content: string): AgentTemplateRecord => {
    ensureDefaultTemplatesSeeded();
    const db = resolveDb();
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO workbench_agent_templates (id, content, created_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        updated_at = excluded.updated_at
    `).run(GLOBAL_AGENT_TEMPLATE_ID, content, nowIso, nowIso);
    return getGlobalTemplate();
  };

  const hasHandoffColumns = (db: Database): boolean => {
    const cols = (db.prepare('PRAGMA table_info(workbench_agents)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    return cols.includes('pending_handoff_path') && cols.includes('pending_handoff_attempts');
  };

  /**
   * Reads the node-local pending handoff state for one agent.
   * Local-only: never serialized into cross-node `sync_ops`.
   */
  const getPendingHandoff = (agentId: string): AgentPendingHandoffRecord => {
    const cleanId = agentId.trim();
    if (!cleanId) {
      return { pendingHandoffPath: null, pendingHandoffAttempts: 0 };
    }
    const db = resolveDb();
    if (!hasHandoffColumns(db)) {
      return { pendingHandoffPath: null, pendingHandoffAttempts: 0 };
    }
    const row = db
      .prepare('SELECT pending_handoff_path, pending_handoff_attempts FROM workbench_agents WHERE id = ?')
      .get(cleanId) as { pending_handoff_path: string | null; pending_handoff_attempts: number | null } | undefined;
    if (!row) {
      return { pendingHandoffPath: null, pendingHandoffAttempts: 0 };
    }
    return {
      pendingHandoffPath: row.pending_handoff_path?.trim() || null,
      pendingHandoffAttempts: normalizeNonNegativeInt(row.pending_handoff_attempts),
    };
  };

  /**
   * Persists node-local pending handoff path and attempt counter for one agent.
   */
  const setPendingHandoff = (
    agentId: string,
    handoffPath: string | null,
    attempts = 0,
  ): boolean => {
    const cleanId = agentId.trim();
    if (!cleanId) return false;
    const db = resolveDb();
    if (!hasHandoffColumns(db)) return false;
    const cleanPath = handoffPath?.trim() || null;
    const safeAttempts = normalizeNonNegativeInt(attempts);
    const info = db
      .prepare(
        `UPDATE workbench_agents
         SET pending_handoff_path = ?, pending_handoff_attempts = ?
         WHERE id = ?`,
      )
      .run(cleanPath, safeAttempts, cleanId);
    return info.changes > 0;
  };

  /**
   * Atomically consumes a pending handoff digest (at most `maxAttempts`, default 1) and clears
   * `pending_handoff_path` so subsequent turns never re-inject the handoff preamble.
   */
  const consumePendingHandoff = (
    agentId: string,
    maxAttempts = 1,
    expectedPath?: string,
  ): ConsumePendingHandoffResult => {
    const cleanId = agentId.trim();
    const limit = Math.max(1, Math.floor(maxAttempts));
    if (!cleanId) {
      return { consumed: false, handoffPath: null, attempts: 0 };
    }
    const db = resolveDb();
    if (!hasHandoffColumns(db)) {
      return { consumed: false, handoffPath: null, attempts: 0 };
    }

    const runTx = db.transaction((): ConsumePendingHandoffResult => {
      const row = db
        .prepare('SELECT pending_handoff_path, pending_handoff_attempts FROM workbench_agents WHERE id = ?')
        .get(cleanId) as { pending_handoff_path: string | null; pending_handoff_attempts: number | null } | undefined;
      if (!row) {
        return { consumed: false, handoffPath: null, attempts: 0 };
      }
      const pendingPath = row.pending_handoff_path?.trim() || null;
      const attempts = normalizeNonNegativeInt(row.pending_handoff_attempts);
      if (!pendingPath || (expectedPath !== undefined && expectedPath !== pendingPath)) {
        return { consumed: false, handoffPath: null, attempts };
      }
      if (attempts >= limit) {
        db.prepare('UPDATE workbench_agents SET pending_handoff_path = NULL WHERE id = ?').run(cleanId);
        return { consumed: false, handoffPath: null, attempts };
      }
      const nextAttempts = attempts + 1;
      db.prepare(
        `UPDATE workbench_agents
         SET pending_handoff_path = NULL, pending_handoff_attempts = ?
         WHERE id = ?`,
      ).run(nextAttempts, cleanId);
      return { consumed: true, handoffPath: pendingPath, attempts: nextAttempts };
    });

    return runTx();
  };

  const clearPendingHandoff = (agentId: string): boolean => {
    const cleanId = agentId.trim();
    if (!cleanId) return false;
    const db = resolveDb();
    if (!hasHandoffColumns(db)) return false;
    const info = db
      .prepare('UPDATE workbench_agents SET pending_handoff_path = NULL WHERE id = ?')
      .run(cleanId);
    return info.changes > 0;
  };

  const insertAgentSessionHistory = (
    input: InsertAgentSessionHistoryInput,
  ): AgentSessionHistoryDbRecord => {
    const db = resolveDb();
    const nId = normalizeNodeId(input.nodeId);
    const endedAt = input.endedAt?.trim() || new Date().toISOString();
    const startedAt = input.startedAt?.trim() || null;
    const expTokens = normalizeNonNegativeInt(input.expTokens);
    const switchReason = input.switchReason?.trim() || 'engine_switch';
    const model = normalizeOptionalText(input.model);
    const reasoningEffort = normalizeOptionalText(input.reasoningEffort);
    const serviceTier = normalizeOptionalText(input.serviceTier);
    const info = db
      .prepare(
        `INSERT INTO agent_session_history (
          agent_id, node_id, provider, session_id,
          model, reasoning_effort, service_tier,
          transcript_path, handoff_path, exp_tokens,
          switch_reason, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.agentId.trim(),
        nId,
        input.provider.trim(),
        input.sessionId.trim(),
        model,
        reasoningEffort,
        serviceTier,
        input.transcriptPath?.trim() || null,
        input.handoffPath?.trim() || null,
        expTokens,
        switchReason,
        startedAt,
        endedAt,
      );
    const insertedId = Number(info.lastInsertRowid);
    const row = db
      .prepare('SELECT * FROM agent_session_history WHERE id = ?')
      .get(insertedId) as AgentSessionHistoryRow;
    return mapAgentSessionHistoryRow(row);
  };

  // A reset applies even when the agent has not yet bound a new native session.
  // Use insertion order for this boundary so equal timestamps cannot resurrect old sessions.
  const listResumeCandidates = (agentId: string, nodeId: string, provider: string): AgentSessionHistoryDbRecord[] => {
    const db = resolveDb();
    if (!hasTable(db, 'agent_session_history')) return [];
    const rows = db.prepare(`
      SELECT * FROM agent_session_history
      WHERE agent_id = ? AND node_id = ? AND provider = ? AND switch_reason = 'engine_switch'
        AND id > COALESCE((SELECT MAX(id) FROM agent_session_history
          WHERE agent_id = ? AND node_id = ? AND switch_reason = 'manual_reset'), 0)
      ORDER BY ended_at DESC, id DESC
    `).all(agentId, nodeId, provider, agentId, nodeId) as AgentSessionHistoryRow[];
    return rows.map(mapAgentSessionHistoryRow);
  };

  // Keep transcript locations local. A pending handoff can only refer to the last switch
  // for the current agent on this node, never a path supplied by a client or the digest.
  const getHandoffSource = (agentId: string, pendingPath: string): AgentSessionHistoryDbRecord | null => {
    const row = resolveDb().prepare(`
      SELECT h.* FROM agent_session_history h JOIN workbench_agents a
        ON a.id = h.agent_id AND a.node_id = h.node_id
      WHERE a.id = ? AND a.pending_handoff_path = ? AND a.status = 'active'
      ORDER BY h.id DESC LIMIT 1
    `).get(agentId, pendingPath) as AgentSessionHistoryRow | undefined;
    return row?.switch_reason === 'engine_switch' && (row.handoff_path ?? row.transcript_path) === pendingPath
      ? mapAgentSessionHistoryRow(row) : null;
  };

  const listAgentSessionHistory = (options: {
    agentId: string;
    nodeId?: string;
    limit?: number;
  }): AgentSessionHistoryDbRecord[] => {
    const db = resolveDb();
    if (!hasTable(db, 'agent_session_history')) {
      return [];
    }
    const cleanId = options.agentId.trim();
    if (!cleanId) return [];
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 20)));
    const cleanNodeId = options.nodeId?.trim();
    const rows = (
      cleanNodeId
        ? db
            .prepare(
              `SELECT * FROM agent_session_history
               WHERE agent_id = ? AND node_id = ? AND session_id <> ''
               ORDER BY ended_at DESC, id DESC
               LIMIT ?`,
            )
            .all(cleanId, cleanNodeId, limit)
        : db
            .prepare(
              `SELECT * FROM agent_session_history
               WHERE agent_id = ? AND session_id <> ''
               ORDER BY ended_at DESC, id DESC
               LIMIT ?`,
            )
            .all(cleanId, limit)
    ) as AgentSessionHistoryRow[];
    return rows.map(mapAgentSessionHistoryRow);
  };

  // Collect every local archive, including pre-reset rows, without the UI's page limit.
  // Never infer ownership from a shared working directory.
  const workspaceSessions = (agent: WorkbenchAgentDbRecord) => {
    const db = resolveDb();
    const archive = hasTable(db, 'agent_session_history')
      ? db.prepare(`SELECT * FROM agent_session_history WHERE agent_id = ? AND node_id = ?
          AND session_id <> '' ORDER BY id DESC`).all(agent.id, agent.nodeId) as AgentSessionHistoryRow[]
      : [];
    const bindings = new Map<string, { provider: string; sessionId: string; transcripts: string[] }>();
    const add = (provider: string, sessionId: string, file?: string | null) => {
      const key = JSON.stringify([provider, sessionId]);
      const binding = bindings.get(key) ?? { provider, sessionId, transcripts: [] as string[] };
      if (file && !binding.transcripts.includes(file)) binding.transcripts.push(file);
      bindings.set(key, binding);
    };
    if (agent.sessionId) add(agent.provider, agent.sessionId);
    for (const row of archive) add(row.provider, row.session_id, row.transcript_path);
    const lookup = hasTable(db, 'sessions') ? db.prepare(`SELECT session_id AS appId,
      provider_session_id AS nativeId, project_path AS projectPath, jsonl_path AS jsonlPath
      FROM sessions WHERE provider = ? AND (session_id = ? OR provider_session_id = ?)`) : null;
    return [...bindings.values()].map(binding => {
      const { provider, sessionId } = binding;
      const rows = (lookup?.all(provider, sessionId, sessionId) ?? []) as {
        appId: string; nativeId: string | null; projectPath: string | null; jsonlPath: string | null;
      }[];
      if (rows.length > 1) throw new Error(`人员 ${agent.id} 的 ${provider} 会话索引存在歧义，迁移已停止`);
      return { ...binding, index: rows[0] ?? null };
    });
  };

  // Called inside a single SQLite transaction only after all source files have been verified.
  const applyWorkspaceMigration = (
    agent: WorkbenchAgentDbRecord, workspace: string,
    changes: Array<{ provider: string; sessionId: string; nativeId: string; appId?: string; transcript: string | null }>,
  ) => {
    const db = resolveDb();
    const updated = db.prepare(`UPDATE workbench_agents SET workspace_dir = ?, launch_cwd = ?
      WHERE id = ? AND node_id = ? AND provider = ? AND session_id IS ? AND workspace_dir = ? AND launch_cwd = ?`)
      .run(workspace, workspace, agent.id, agent.nodeId, agent.provider, agent.sessionId, agent.workspaceDir, agent.launchCwd);
    if (!updated.changes) throw new Error(`人员 ${agent.id} 在迁移期间发生变更`);
    const indexClaude = hasTable(db, 'sessions') && hasTable(db, 'projects');
    if (changes.some(item => item.appId || (indexClaude && item.provider === 'claude' && item.transcript))) {
      db.prepare(`INSERT INTO projects(project_id, project_path, custom_project_name, isArchived) VALUES(?, ?, ?, ?)
        ON CONFLICT(project_path) DO UPDATE SET isArchived = 0 WHERE excluded.isArchived = 0 AND projects.isArchived = 1`)
        .run(randomUUID(), workspace, path.basename(workspace), agent.status === 'active' ? 0 : 1);
    }
    for (const { provider, sessionId, nativeId, appId, transcript } of changes) {
      if (appId) {
        const result = db.prepare(`UPDATE sessions SET project_path = ?, jsonl_path = COALESCE(?, jsonl_path),
          provider_session_id = COALESCE(provider_session_id, ?) WHERE session_id = ? AND provider = ? AND (provider_session_id IS NULL OR provider_session_id = ?)`)
          .run(workspace, transcript, nativeId, appId, provider, nativeId);
        if (!result.changes) throw new Error(`人员 ${agent.id} 会话索引已变更`);
      } else if (indexClaude && provider === 'claude' && transcript) {
        // Either bucket may be scanned first. Pin the validated personal copy even
        // when the legacy synchronizer had never indexed the original.
        db.prepare(`INSERT INTO sessions(session_id, provider, provider_session_id, project_path, jsonl_path, isArchived)
          VALUES(?, ?, ?, ?, ?, ?)`).run(nativeId, provider, nativeId, workspace, transcript, agent.status === 'active' ? 0 : 1);
      }
      if (agent.provider === provider && agent.sessionId === sessionId && nativeId !== sessionId) {
        db.prepare('UPDATE workbench_agents SET session_id = ? WHERE id = ? AND node_id = ?')
          .run(nativeId, agent.id, agent.nodeId);
      }
      if (!hasTable(db, 'agent_session_history')) continue;
      if (transcript) {
        db.prepare(`UPDATE workbench_agents SET pending_handoff_path = ? WHERE id = ? AND node_id = ?
          AND pending_handoff_path IN (SELECT transcript_path FROM agent_session_history
            WHERE agent_id = ? AND node_id = ? AND provider = ? AND session_id = ? AND handoff_path IS NULL)`)
          .run(transcript, agent.id, agent.nodeId, agent.id, agent.nodeId, provider, sessionId);
      }
      db.prepare(`UPDATE agent_session_history SET session_id = ?, transcript_path = COALESCE(?, transcript_path)
        WHERE agent_id = ? AND node_id = ? AND provider = ? AND session_id = ?`)
        .run(nativeId, transcript, agent.id, agent.nodeId, provider, sessionId);
    }
  };

  return {
    workspaceSessions,
    applyWorkspaceMigration,
    hasAgent,
    getAgent,
    getAgentBySession,
    listAgents,
    createAgent,
    updateAgent,
    deleteAgent,
    recordSessionTokens,
    getPendingHandoff,
    setPendingHandoff,
    consumePendingHandoff,
    clearPendingHandoff,
    insertAgentSessionHistory,
    listAgentSessionHistory,
    // Atomically publish a switch and its local handoff only if synchronous PTY admission succeeds.
    commitAgentSwitch: (apply: () => void) => resolveDb().transaction(apply)(),
    // Fresh discovery must exclude all historical bindings, including pre-reset and off-page rows.
    isKnownCodexSession: (sessionId: string, nodeId: string): boolean => {
      const db = resolveDb();
      const node = normalizeNodeId(nodeId);
      return (hasTable(db, 'workbench_agents') && Boolean(db.prepare(
        "SELECT 1 FROM workbench_agents WHERE node_id = ? AND provider = 'codex' AND session_id = ? COLLATE NOCASE LIMIT 1",
      ).get(node, sessionId))) || (hasTable(db, 'agent_session_history') && Boolean(db.prepare(
        "SELECT 1 FROM agent_session_history WHERE node_id = ? AND provider = 'codex' AND session_id = ? COLLATE NOCASE LIMIT 1",
      ).get(node, sessionId)));
    },
    listResumeCandidates,
    getHandoffSource,
    // A resumed binding stays strict across restarts, including after the handoff was delivered.
    getBoundResumeRecord: (agentId: string, provider: string) => {
      if (!hasTable(resolveDb(), 'agent_session_history')) return null;
      const agent = getAgent(agentId);
      if (!agent?.sessionId || agent.provider !== provider || agent.status !== 'active') return null;
      return listResumeCandidates(agentId, agent.nodeId, provider)
        .find((record) => record.sessionId === agent.sessionId) ?? null;
    },
    hasProjectMembershipRecord,
    bindProjectMember,
    unbindProjectMember,
    unbindAllProjectMembers,
    listProjectMembers,
    listProjectMembersByNode,
    listAgentProjectsMap,
    listAgentArchivedProjectsMap,
    listAgentAssignedTasksMap,
    listBorrowedAssignedTasks,
    ensureDefaultTemplatesSeeded,
    migrateLegacyGlobalTemplateContent: migrateLegacyGlobalAgentTemplateContent,
    getTemplates,
    getGlobalTemplate,
    updateGlobalTemplate,
  };
}

export type WorkbenchAgentsRepository = ReturnType<typeof createWorkbenchAgentsRepository>;

/** Default SQLite-backed workbench agents repository bound to the active server database connection. */
export const workbenchAgentsDb = createWorkbenchAgentsRepository();
