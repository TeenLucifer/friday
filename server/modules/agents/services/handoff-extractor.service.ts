import crypto from 'node:crypto';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { redactMcpActorTokens } from '@/modules/auth/index.js';
import type {
  HandoffDigestExtractorFn,
  HandoffDigestResult as AdapterHandoffDigestResult,
  SupportedAgentProvider,
} from '@/modules/providers/index.js';
import {
  resolveAgyDataDir,
  resolveClaudeConfigDir,
  resolveCodexHomeDir,
} from '@/shared/cli-paths.js';

export const HANDOFF_START_MARKER = '<!-- friday:handoff:start -->';
export const HANDOFF_END_MARKER = '<!-- friday:handoff:end -->';
export const HANDOFF_MAX_BYTES = 12 * 1024;
export const HANDOFF_MAX_RETAINED_FILES = 3;

const MAX_FIRST_USER_CHARS = 800;
const MAX_RECENT_USER_CHARS = 800;
const MAX_RECENT_ASSISTANT_CHARS = 1200;
const MAX_RECENT_TURNS = 12;
const MAX_TOOLS_PER_TURN = 6;
const MAX_TOOL_SUMMARY_CHARS = 110;
const MAX_TRANSCRIPT_READ_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_DEPTH = 5;

export type HandoffProviderId = 'agy' | 'claude' | 'codex' | 'opencode' | 'pi' | 'gemini';

export type HandoffTurn = {
  role: 'user' | 'assistant';
  text: string;
  toolSummaries: string[];
  timestamp?: string;
};

export type ExtractHandoffDigestInput = {
  agentId: string;
  agentName?: string;
  fromProvider: string;
  targetProvider?: string;
  sessionId: string;
  workspaceDir?: string;
  /** Optional explicit transcript path (skips filesystem discovery when provided). */
  transcriptPath?: string | null;
  maxBytes?: number;
  recentTurns?: number;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => Date;
};

export type HandoffDigestResult = {
  provider: HandoffProviderId;
  sessionId: string;
  sourceTranscriptPath: string | null;
  turnCountIncluded: number;
  bytes: number;
  truncated: boolean;
  markdown: string;
  /** Convenience aliases matching Track B internal callers. */
  byteLength: number;
  transcriptPath: string | null;
  turnsExtracted: number;
  totalTurnsParsed: number;
};

export type PersistHandoffFileResult = {
  handoffPath: string;
  filename: string;
  byteLength: number;
  deletedOldFiles: string[];
};

const PEM_PRIVATE_KEY_REGEX =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const AUTH_BEARER_HEADER_REGEX = /(\bAuthorization\s*:\s*Bearer\s+)[^\s"'`]+/gi;
const STANDALONE_BEARER_REGEX = /(\bbearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi;
const SK_API_KEY_REGEX = /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g;
const GITHUB_TOKEN_REGEX = /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const AWS_ACCESS_KEY_REGEX = /\bAKIA[0-9A-Z]{16}\b/g;
const FRIDAY_ENV_TOKEN_REGEX =
  /(\bFRIDAY_(?:DISPATCH|ACTOR|NODE)_TOKEN\s*[=:]\s*["']?)[^\s"'`]+/gi;
const URL_QUERY_SECRET_REGEX =
  /([?&](?:token|access_token|secret|api_key|apikey|password|passwd|auth)=)[^&\s"'`#]+/gi;
const BASE64_DATA_URI_REGEX = /data:[^;\s]+;base64,[A-Za-z0-9+/=]{64,}/g;

const THINKING_TAG_REGEX = /<(?:thinking|thought|reasoning)>[\s\S]*?<\/(?:thinking|thought|reasoning)>/gi;
const NESTED_HANDOFF_BLOCK_REGEX =
  /<!--\s*friday:handoff:start\s*-->[\s\S]*?<!--\s*friday:handoff:end\s*-->/gi;

const WAKE_HEADER_REGEX = /^\[(?:(?:总)?(?:项目群|工作群)|单聊|私聊|飞书)(?:新消息|\s*·)/;
const WAKE_MESSAGE_LINE_REGEX = /^-\s*(?:\[(?:\d{4}-)?(?:\d{2}-\d{2}\s+)?\d{2}:\d{2}\]\s*)?\[[^\]]+\]/;

function normalizeSafeSessionId(raw: string | null | undefined): string | null {
  const clean = (raw ?? '').trim();
  if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..') || clean.includes('\0')) {
    return null;
  }
  return clean;
}

function normalizeProvider(raw: string | null | undefined): HandoffProviderId | null {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean === 'agy' || clean === 'antigravity') return 'agy';
  if (clean === 'claude' || clean === 'claude-code') return 'claude';
  if (clean === 'codex') return 'codex';
  if (clean === 'opencode') return 'opencode';
  if (clean === 'pi' || clean === 'pi-agent') return 'pi';
  if (clean === 'gemini' || clean === 'gemini-cli') return 'gemini';
  return null;
}

/**
 * Redacts all known credentials and secrets before any handoff digest is persisted to disk.
 * Reuses `redactMcpActorTokens()` for `fmat1.*` tokens and replaces common secrets with `[REDACTED_SECRET]`.
 */
export function redactHandoffSecrets(text: string): string {
  if (!text) return '';
  let result = redactMcpActorTokens(text);
  result = result.replace(/\bfmat1\.\[REDACTED\]/g, '[REDACTED_SECRET]');
  result = result.replace(PEM_PRIVATE_KEY_REGEX, '[REDACTED_SECRET]');
  result = result.replace(AUTH_BEARER_HEADER_REGEX, '$1[REDACTED_SECRET]');
  result = result.replace(STANDALONE_BEARER_REGEX, '$1[REDACTED_SECRET]');
  result = result.replace(SK_API_KEY_REGEX, '[REDACTED_SECRET]');
  result = result.replace(GITHUB_TOKEN_REGEX, '[REDACTED_SECRET]');
  result = result.replace(AWS_ACCESS_KEY_REGEX, '[REDACTED_SECRET]');
  result = result.replace(FRIDAY_ENV_TOKEN_REGEX, '$1[REDACTED_SECRET]');
  result = result.replace(URL_QUERY_SECRET_REGEX, '$1[REDACTED_SECRET]');
  result = result.replace(BASE64_DATA_URI_REGEX, '[BASE64_OMITTED]');
  return result;
}

/** Strips nested `<!-- friday:handoff:start --> ... <!-- friday:handoff:end -->` blocks and thinking tags. */
export function stripNestedHandoffAndThinking(text: string): string {
  if (!text) return '';
  return text
    .replace(NESTED_HANDOFF_BLOCK_REGEX, '')
    .replace(THINKING_TAG_REGEX, '')
    .trim();
}

/**
 * Strips FRIDAY group-chat wake prompt boilerplate (`[项目群新消息 ...]`, member ID directory,
 * MCP invocation instructions) while retaining actual message lines (`- [HH:MM] [sender] ...`).
 */
export function stripFridayWakeTemplateHeader(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (!WAKE_HEADER_REGEX.test(trimmed)) {
    return trimmed;
  }

  const lines = trimmed.split(/\r?\n/);
  const extracted: string[] = [];
  let inMessageBody = false;

  for (const line of lines) {
    const cleanLine = line.trim();
    if (!cleanLine) {
      if (inMessageBody) extracted.push('');
      continue;
    }
    if (WAKE_MESSAGE_LINE_REGEX.test(cleanLine)) {
      inMessageBody = true;
      extracted.push(line);
      continue;
    }
    if (
      !inMessageBody
      && (
        WAKE_HEADER_REGEX.test(cleanLine)
        || cleanLine.startsWith('项目目录：')
        || cleanLine.startsWith('本群成员结构化 ID')
        || cleanLine.startsWith('上下文提示：')
        || cleanLine.startsWith('唤醒规则：')
      )
    ) {
      continue;
    }
    if (inMessageBody) {
      extracted.push(line);
    }
  }

  const joined = extracted.join('\n').trim();
  return joined || trimmed;
}

function truncateChars(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function compactSingleLine(value: string, maxChars: number): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function extractKeyToolArg(rawInput: unknown): string {
  if (rawInput == null) return '';
  let obj: Record<string, unknown> | null = null;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        return compactSingleLine(trimmed, 60);
      }
    } else {
      return compactSingleLine(trimmed, 60);
    }
  } else if (typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    obj = rawInput as Record<string, unknown>;
  }

  if (!obj) return '';
  const priorityKeys = [
    'file_path',
    'filePath',
    'path',
    'Path',
    'TargetFile',
    'command',
    'CommandLine',
    'cmd',
    'pattern',
    'query',
    'url',
    'channelId',
    'taskId',
    'agentId',
  ];
  for (const key of priorityKeys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return compactSingleLine(val, 70);
    }
  }
  return '';
}

function formatToolSummary(name: string, rawInput: unknown, status?: 'ok' | 'error'): string {
  const cleanName = (name || 'tool').trim();
  const keyArg = extractKeyToolArg(rawInput);
  const statusSuffix = status ? ` [${status}]` : '';
  const raw = keyArg ? `${cleanName}(${keyArg})${statusSuffix}` : `${cleanName}${statusSuffix}`;
  return compactSingleLine(redactHandoffSecrets(raw), MAX_TOOL_SUMMARY_CHARS);
}

function sanitizeTurnText(role: 'user' | 'assistant', rawText: string): string {
  let text = stripNestedHandoffAndThinking(rawText);
  if (role === 'user') {
    text = stripFridayWakeTemplateHeader(text);
  }
  text = redactHandoffSecrets(text);
  return text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function extractTextAndToolsFromContentBlocks(
  content: unknown,
  toolStatusById: ReadonlyMap<string, 'ok' | 'error'>,
): { textParts: string[]; toolSummaries: string[] } {
  const textParts: string[] = [];
  const toolSummaries: string[] = [];

  if (typeof content === 'string') {
    if (content.trim()) textParts.push(content);
    return { textParts, toolSummaries };
  }
  if (!Array.isArray(content)) {
    return { textParts, toolSummaries };
  }

  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) textParts.push(block);
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    const item = block as Record<string, unknown>;
    const type = typeof item.type === 'string' ? item.type.toLowerCase() : '';

    // Filter 1: Strip thinking / reasoning / thought blocks completely.
    if (
      type === 'thinking'
      || type === 'redacted_thinking'
      || type === 'reasoning'
      || type === 'thought'
      || item.thought === true
    ) {
      continue;
    }

    // Filter 2: Summarize tool calls, drop raw tool outputs.
    if (type === 'tool_result' || type === 'toolresult' || type === 'functionresponse') {
      continue;
    }
    if (
      type === 'tool_use'
      || type === 'toolcall'
      || type === 'tool_call'
      || type === 'tool-invocation'
      || type === 'tool'
      || item.functionCall
    ) {
      const fnCall = (item.functionCall && typeof item.functionCall === 'object'
        ? (item.functionCall as Record<string, unknown>)
        : item);
      const toolName = String(fnCall.name ?? fnCall.tool ?? fnCall.toolName ?? 'tool');
      const toolId = typeof fnCall.id === 'string'
        ? fnCall.id
        : typeof item.toolCallId === 'string'
          ? item.toolCallId
          : typeof item.call_id === 'string'
            ? item.call_id
            : '';
      const toolInput = fnCall.input ?? fnCall.arguments ?? fnCall.args ?? (item.state && typeof item.state === 'object'
        ? (item.state as Record<string, unknown>).input
        : undefined);
      let status: 'ok' | 'error' | undefined = toolId ? toolStatusById.get(toolId) : undefined;
      if (!status && item.state && typeof item.state === 'object') {
        const st = String((item.state as Record<string, unknown>).status ?? '').toLowerCase();
        if (st === 'error' || st === 'failed') status = 'error';
        else if (st === 'completed' || st === 'done' || st === 'ok') status = 'ok';
      }
      if (toolSummaries.length < MAX_TOOLS_PER_TURN) {
        toolSummaries.push(formatToolSummary(toolName, toolInput, status));
      }
      continue;
    }

    if (
      type === 'text'
      || type === 'input_text'
      || type === 'output_text'
      || type === ''
    ) {
      const txt = typeof item.text === 'string'
        ? item.text
        : typeof item.content === 'string'
          ? item.content
          : '';
      if (txt.trim()) textParts.push(txt);
    }
  }

  return { textParts, toolSummaries };
}

function collectToolResultStatusesFromJsonl(entries: readonly Record<string, unknown>[]): Map<string, 'ok' | 'error'> {
  const statusMap = new Map<string, 'ok' | 'error'>();
  for (const entry of entries) {
    const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : '';
    const message = entry.message && typeof entry.message === 'object'
      ? (entry.message as Record<string, unknown>)
      : null;

    // Pi toolResult line
    if (message?.role === 'toolResult' || type === 'tool_result') {
      const id = String(message?.toolCallId ?? entry.tool_use_id ?? entry.call_id ?? '').trim();
      if (id) {
        statusMap.set(id, (message?.isError || entry.is_error || entry.isError) ? 'error' : 'ok');
      }
    }

    // Codex response_item function_call_output
    if (type === 'response_item' && entry.payload && typeof entry.payload === 'object') {
      const payload = entry.payload as Record<string, unknown>;
      if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
        if (callId) {
          const out = typeof payload.output === 'string' ? payload.output : '';
          const isErr = /"exit_code"\s*:\s*[1-9]|^Error:/i.test(out);
          statusMap.set(callId, isErr ? 'error' : 'ok');
        }
      }
    }

    // Claude/AGY content blocks with tool_result
    const contentBlocks = Array.isArray(message?.content)
      ? message.content
      : Array.isArray(entry.content)
        ? entry.content
        : null;
    if (contentBlocks) {
      for (const block of contentBlocks) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          statusMap.set(b.tool_use_id, b.is_error ? 'error' : 'ok');
        }
      }
    }
  }
  return statusMap;
}

function parseJsonlEntries(raw: string): Record<string, unknown>[] {
  const entries: Record<string, unknown>[] = [];
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entries.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Tolerate partial trailing lines during active CLI flush.
    }
  }
  return entries;
}

function appendTurn(turns: HandoffTurn[], candidate: HandoffTurn): void {
  const cleanText = sanitizeTurnText(candidate.role, candidate.text);
  const cleanTools = candidate.toolSummaries.filter(Boolean).slice(0, MAX_TOOLS_PER_TURN);
  if (!cleanText && cleanTools.length === 0) return;

  const prev = turns[turns.length - 1];
  if (prev && prev.role === candidate.role) {
    if (cleanText) {
      prev.text = prev.text ? `${prev.text}\n${cleanText}` : cleanText;
    }
    for (const tool of cleanTools) {
      if (prev.toolSummaries.length < MAX_TOOLS_PER_TURN) {
        prev.toolSummaries.push(tool);
      }
    }
    if (candidate.timestamp) prev.timestamp = candidate.timestamp;
    return;
  }

  turns.push({
    role: candidate.role,
    text: cleanText,
    toolSummaries: cleanTools,
    timestamp: candidate.timestamp,
  });
}

/** Parses Claude Code / AGY / Pi / OpenCode-JSONL transcripts into normalized turns. */
function parseGenericJsonlTranscript(raw: string, provider: HandoffProviderId): HandoffTurn[] {
  const entries = parseJsonlEntries(raw);
  const toolStatusById = collectToolResultStatusesFromJsonl(entries);
  const turns: HandoffTurn[] = [];

  for (const entry of entries) {
    const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : '';
    const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;

    if (
      type === 'thinking'
      || type === 'redacted_thinking'
      || type === 'reasoning'
      || type === 'thought'
      || type === 'system'
      || type === 'progress'
      || type === 'file-history-snapshot'
      || type === 'session'
      || type === 'model_change'
      || type === 'thinking_level_change'
      || type === 'tool_result'
    ) {
      continue;
    }

    if (entry.isMeta === true || entry.isSidechain === true) {
      continue;
    }

    // Pi compaction summary entry preserves condensed historical work cleanly.
    if (provider === 'pi' && type === 'compaction' && typeof entry.summary === 'string' && entry.summary.trim()) {
      appendTurn(turns, {
        role: 'assistant',
        text: `[历史压缩摘要] ${entry.summary}`,
        toolSummaries: [],
        timestamp,
      });
      continue;
    }

    // Top-level AGY tool_use record
    if (type === 'tool_use' || type === 'tool_call') {
      const toolId = typeof entry.id === 'string' ? entry.id : typeof entry.tool_use_id === 'string' ? entry.tool_use_id : '';
      const summary = formatToolSummary(
        String(entry.name ?? entry.toolName ?? 'tool'),
        entry.input ?? entry.arguments ?? entry.args,
        toolId ? toolStatusById.get(toolId) : undefined,
      );
      appendTurn(turns, { role: 'assistant', text: '', toolSummaries: [summary], timestamp });
      continue;
    }

    const messageObj = entry.message && typeof entry.message === 'object'
      ? (entry.message as Record<string, unknown>)
      : entry.info && typeof entry.info === 'object'
        ? (entry.info as Record<string, unknown>)
        : null;

    const rawRole = String(messageObj?.role ?? entry.role ?? type).toLowerCase();
    const role: 'user' | 'assistant' | null =
      rawRole === 'user'
        ? 'user'
        : rawRole === 'assistant' || rawRole === 'model' || rawRole === 'gemini'
          ? 'assistant'
          : null;

    if (!role) continue;

    const contentSource =
      entry.parts !== undefined
        ? entry.parts
        : messageObj?.content !== undefined
          ? messageObj.content
          : entry.content !== undefined
            ? entry.content
            : entry.text;

    const { textParts, toolSummaries } = extractTextAndToolsFromContentBlocks(contentSource, toolStatusById);
    appendTurn(turns, {
      role,
      text: textParts.join('\n'),
      toolSummaries,
      timestamp,
    });
  }

  return turns;
}

/** Parses Codex `rollout-*.jsonl` transcripts (`response_item` + `event_msg`). */
function parseCodexTranscript(raw: string): HandoffTurn[] {
  const entries = parseJsonlEntries(raw);
  const toolStatusById = collectToolResultStatusesFromJsonl(entries);
  const turns: HandoffTurn[] = [];
  let sawResponseItemMessages = false;

  for (const entry of entries) {
    const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : '';
    const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
    const payload = entry.payload && typeof entry.payload === 'object'
      ? (entry.payload as Record<string, unknown>)
      : null;

    if (type === 'response_item' && payload) {
      const pType = typeof payload.type === 'string' ? payload.type.toLowerCase() : '';
      if (pType === 'reasoning') continue;

      if (pType === 'message') {
        const rawRole = String(payload.role ?? '').toLowerCase();
        if (rawRole !== 'user' && rawRole !== 'assistant') continue;
        sawResponseItemMessages = true;
        const { textParts, toolSummaries } = extractTextAndToolsFromContentBlocks(payload.content, toolStatusById);
        appendTurn(turns, {
          role: rawRole,
          text: textParts.join('\n'),
          toolSummaries,
          timestamp,
        });
        continue;
      }

      if (pType === 'function_call' || pType === 'custom_tool_call') {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
        const summary = formatToolSummary(
          String(payload.name ?? 'tool'),
          payload.arguments ?? payload.input,
          callId ? toolStatusById.get(callId) : undefined,
        );
        appendTurn(turns, { role: 'assistant', text: '', toolSummaries: [summary], timestamp });
      }
      continue;
    }

    if (type === 'event_msg' && payload && !sawResponseItemMessages) {
      const pType = typeof payload.type === 'string' ? payload.type.toLowerCase() : '';
      if (pType === 'agent_reasoning') continue;
      if (pType === 'user_message' && typeof payload.message === 'string') {
        appendTurn(turns, { role: 'user', text: payload.message, toolSummaries: [], timestamp });
      } else if (pType === 'agent_message' && typeof payload.message === 'string') {
        appendTurn(turns, { role: 'assistant', text: payload.message, toolSummaries: [], timestamp });
      }
    }
  }

  return turns;
}

/** Parses Gemini CLI JSON chat files (`~/.gemini/tmp/<hash>/chats/session-*.json`). */
function parseGeminiTranscript(raw: string): HandoffTurn[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return parseGenericJsonlTranscript(raw, 'gemini');
  }
  if (!parsed || typeof parsed !== 'object') return [];

  const root = parsed as Record<string, unknown>;
  const messages = Array.isArray(root.messages) ? root.messages : Array.isArray(parsed) ? parsed : [];
  const turns: HandoffTurn[] = [];
  const emptyStatusMap = new Map<string, 'ok' | 'error'>();

  for (const item of messages) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as Record<string, unknown>;
    const rawType = String(msg.type ?? msg.role ?? '').toLowerCase();
    const role: 'user' | 'assistant' | null =
      rawType === 'user'
        ? 'user'
        : rawType === 'gemini' || rawType === 'assistant' || rawType === 'model'
          ? 'assistant'
          : null;
    if (!role) continue;

    const timestamp = typeof msg.timestamp === 'string' ? msg.timestamp : undefined;
    const { textParts, toolSummaries } = extractTextAndToolsFromContentBlocks(
      msg.content ?? msg.parts ?? msg.text,
      emptyStatusMap,
    );

    if (Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (!tc || typeof tc !== 'object') continue;
        const call = tc as Record<string, unknown>;
        const rawStatus = String(call.status ?? '').toLowerCase();
        const status: 'ok' | 'error' | undefined =
          rawStatus === 'error' || rawStatus === 'failed'
            ? 'error'
            : rawStatus === 'success' || rawStatus === 'ok' || rawStatus === 'completed'
              ? 'ok'
              : undefined;
        if (toolSummaries.length < MAX_TOOLS_PER_TURN) {
          toolSummaries.push(
            formatToolSummary(String(call.name ?? 'tool'), call.args ?? call.input, status),
          );
        }
      }
    }

    appendTurn(turns, {
      role,
      text: textParts.join('\n'),
      toolSummaries,
      timestamp,
    });
  }

  return turns;
}

/** Parses OpenCode JSON session exports or JSONL transcripts. */
function parseOpenCodeTranscript(raw: string): HandoffTurn[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object') {
      const messages = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as Record<string, unknown>).messages)
          ? ((parsed as Record<string, unknown>).messages as unknown[])
          : [];
      if (messages.length > 0) {
        const turns: HandoffTurn[] = [];
        const emptyStatusMap = new Map<string, 'ok' | 'error'>();
        for (const item of messages) {
          if (!item || typeof item !== 'object') continue;
          const msg = item as Record<string, unknown>;
          const info = msg.info && typeof msg.info === 'object'
            ? (msg.info as Record<string, unknown>)
            : msg;
          const rawRole = String(info.role ?? msg.role ?? '').toLowerCase();
          if (rawRole !== 'user' && rawRole !== 'assistant') continue;
          const { textParts, toolSummaries } = extractTextAndToolsFromContentBlocks(
            msg.parts ?? msg.content ?? info.content,
            emptyStatusMap,
          );
          appendTurn(turns, {
            role: rawRole,
            text: textParts.join('\n'),
            toolSummaries,
            timestamp: typeof info.createdAt === 'string' ? info.createdAt : undefined,
          });
        }
        return turns;
      }
    }
  } catch {
    // Fall through to JSONL parser.
  }
  return parseGenericJsonlTranscript(raw, 'opencode');
}

/** Parses raw transcript text for any of the 6 supported providers into sanitized turns. */
export function parseProviderTranscriptTurns(provider: string, rawContent: string): HandoffTurn[] {
  const normalized = normalizeProvider(provider);
  if (!normalized || !rawContent.trim()) return [];
  switch (normalized) {
    case 'codex':
      return parseCodexTranscript(rawContent);
    case 'gemini':
      return parseGeminiTranscript(rawContent);
    case 'opencode':
      return parseOpenCodeTranscript(rawContent);
    case 'agy':
    case 'claude':
    case 'pi':
      return parseGenericJsonlTranscript(rawContent, normalized);
  }
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(targetPath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function findMatchingFileRecursive(
  dirPath: string,
  predicate: (entryName: string, fullPath: string) => boolean | Promise<boolean>,
  maxDepth: number,
  depth = 0,
): Promise<string | null> {
  if (depth > maxDepth) return null;
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isFile() && await predicate(entry.name, fullPath)) {
      return fullPath;
    }
  }
  if (depth >= maxDepth) return null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nested = await findMatchingFileRecursive(
      path.join(dirPath, entry.name),
      predicate,
      maxDepth,
      depth + 1,
    );
    if (nested) return nested;
  }
  return null;
}

/** Resolves the local transcript file path for any of the 6 providers. */
export async function resolveProviderTranscriptPath(options: {
  provider: string;
  sessionId: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<string | null> {
  const provider = normalizeProvider(options.provider);
  const sessionId = normalizeSafeSessionId(options.sessionId);
  if (!provider || !sessionId) return null;

  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const pathOptions = { homeDir, env };

  if (provider === 'agy') {
    const candidate = path.join(
      resolveAgyDataDir(pathOptions),
      'brain',
      sessionId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    return (await fileExists(candidate)) ? candidate : null;
  }

  if (provider === 'claude') {
    const projectsRoot = path.join(resolveClaudeConfigDir(pathOptions), 'projects');
    return findMatchingFileRecursive(
      projectsRoot,
      (name) => name === `${sessionId}.jsonl`,
      4,
    );
  }

  if (provider === 'codex') {
    const sessionsRoot = path.join(resolveCodexHomeDir(pathOptions), 'sessions');
    return findMatchingFileRecursive(
      sessionsRoot,
      (name) => name.endsWith('.jsonl') && name.includes(sessionId),
      MAX_SEARCH_DEPTH,
    );
  }

  if (provider === 'pi') {
    const piAgentDir = env.PI_CODING_AGENT_DIR?.trim()
      ? path.resolve(env.PI_CODING_AGENT_DIR.trim())
      : path.join(homeDir, '.pi', 'agent');
    const sessionsRoot = path.join(piAgentDir, 'sessions');
    return findMatchingFileRecursive(
      sessionsRoot,
      (name) => name.endsWith('.jsonl') && name.includes(sessionId),
      MAX_SEARCH_DEPTH,
    );
  }

  if (provider === 'gemini') {
    const geminiRoots: string[] = [];
    const cliHome = env.GEMINI_CLI_HOME?.trim();
    if (cliHome) {
      const resolvedCliHome = path.resolve(cliHome);
      geminiRoots.push(path.join(resolvedCliHome, '.gemini', 'tmp'));
      geminiRoots.push(path.join(resolvedCliHome, 'tmp'));
    }
    geminiRoots.push(path.join(homeDir, '.gemini', 'tmp'));

    for (const geminiTmpRoot of geminiRoots) {
      const byFilename = await findMatchingFileRecursive(
        geminiTmpRoot,
        (name, fullPath) =>
          name.endsWith('.json')
          && fullPath.includes(`${path.sep}chats${path.sep}`)
          && name.includes(sessionId),
        4,
      );
      if (byFilename) return byFilename;
      const byContent = await findMatchingFileRecursive(
        geminiTmpRoot,
        async (name, fullPath) => {
          if (!name.endsWith('.json') || !fullPath.includes(`${path.sep}chats${path.sep}`)) {
            return false;
          }
          try {
            const head = (await fs.readFile(fullPath, 'utf8')).slice(0, 512);
            return head.includes(sessionId);
          } catch {
            return false;
          }
        },
        4,
      );
      if (byContent) return byContent;
    }
    return null;
  }

  if (provider === 'opencode') {
    const candidateBaseDirs: string[] = [];
    if (env.XDG_DATA_HOME?.trim()) {
      candidateBaseDirs.push(path.join(path.resolve(env.XDG_DATA_HOME.trim()), 'opencode'));
    }
    candidateBaseDirs.push(path.join(homeDir, '.local', 'share', 'opencode'));
    if (env.LOCALAPPDATA?.trim()) {
      candidateBaseDirs.push(path.join(path.resolve(env.LOCALAPPDATA.trim()), 'opencode'));
    }

    const seenDirs = new Set<string>();
    for (const baseDir of candidateBaseDirs) {
      if (seenDirs.has(baseDir)) continue;
      seenDirs.add(baseDir);

      // Modern OpenCode (>= 1.x) stores sessions in SQLite `opencode.db`.
      const sqlitePath = path.join(baseDir, 'opencode.db');
      if (await fileExists(sqlitePath)) {
        if (hasOpenCodeSqliteSession(sqlitePath, sessionId)) {
          return sqlitePath;
        }
      }

      // Legacy OpenCode storage layout: `storage/message/<sessionId>/*.json` or `storage/session/**/<sessionId>*.json`.
      const messageDir = path.join(baseDir, 'storage', 'message', sessionId);
      try {
        const stat = await fs.stat(messageDir);
        if (stat.isDirectory()) {
          return messageDir;
        }
      } catch {
        // Not a directory; continue searching storage files.
      }

      const storageRoot = path.join(baseDir, 'storage');
      const directMatch = await findMatchingFileRecursive(
        storageRoot,
        (name) => (name.endsWith('.json') || name.endsWith('.jsonl')) && name.includes(sessionId),
        MAX_SEARCH_DEPTH,
      );
      if (directMatch) return directMatch;
    }
    return null;
  }

  return null;
}

function hasOpenCodeSqliteSession(dbPath: string, sessionId: string): boolean {
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    if (tables.has('session')) {
      const hit = db.prepare('SELECT 1 AS found FROM session WHERE id = ? LIMIT 1').get(sessionId);
      if (hit) return true;
    }
    if (tables.has('message')) {
      const hit = db.prepare('SELECT 1 AS found FROM message WHERE session_id = ? LIMIT 1').get(sessionId);
      if (hit) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

function parseOpenCodeSqliteTurns(dbPath: string, sessionId: string): HandoffTurn[] {
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    if (!tables.has('message')) return [];

    const msgRows = db
      .prepare('SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC')
      .all(sessionId) as Array<{ id: string; data: string; time_created?: number | string | null }>;

    const partsByMessageId = new Map<string, unknown[]>();
    if (tables.has('part')) {
      const partRows = db
        .prepare('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC')
        .all(sessionId) as Array<{ message_id: string; data: string }>;
      for (const row of partRows) {
        try {
          const parsed = JSON.parse(row.data) as unknown;
          const list = partsByMessageId.get(row.message_id) ?? [];
          list.push(parsed);
          partsByMessageId.set(row.message_id, list);
        } catch {
          // Skip malformed part rows.
        }
      }
    }

    const turns: HandoffTurn[] = [];
    const emptyStatusMap = new Map<string, 'ok' | 'error'>();
    for (const row of msgRows) {
      let info: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(row.data) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          info = parsed as Record<string, unknown>;
        }
      } catch {
        continue;
      }
      const rawRole = String(info.role ?? '').toLowerCase();
      if (rawRole !== 'user' && rawRole !== 'assistant') continue;
      const parts = partsByMessageId.get(row.id) ?? info.parts ?? info.content;
      const { textParts, toolSummaries } = extractTextAndToolsFromContentBlocks(parts, emptyStatusMap);
      const timestamp =
        typeof row.time_created === 'number'
          ? new Date(row.time_created).toISOString()
          : typeof row.time_created === 'string'
            ? row.time_created
            : undefined;
      appendTurn(turns, {
        role: rawRole,
        text: textParts.join('\n'),
        toolSummaries,
        timestamp,
      });
    }
    return turns;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

async function parseOpenCodeMessageDirTurns(dirPath: string): Promise<HandoffTurn[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    const jsonFiles = entries
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name)
      .sort();
    const messages: unknown[] = [];
    for (const file of jsonFiles) {
      try {
        const raw = await fs.readFile(path.join(dirPath, file), 'utf8');
        messages.push(JSON.parse(raw));
      } catch {
        // Ignore unreadable message files.
      }
    }
    return parseOpenCodeTranscript(JSON.stringify({ messages }));
  } catch {
    return [];
  }
}

async function readBoundedFileTail(filePath: string, maxBytes: number): Promise<string> {
  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    if (size <= maxBytes) {
      return await handle.readFile({ encoding: 'utf8' });
    }
    const buf = Buffer.alloc(maxBytes);
    await handle.read(buf, 0, maxBytes, size - maxBytes);
    const content = buf.toString('utf8');
    const firstNewline = content.indexOf('\n');
    return firstNewline === -1 ? content : content.slice(firstNewline + 1);
  } finally {
    await handle.close();
  }
}

function formatTurnBlock(turn: HandoffTurn, index: number): string {
  const roleLabel = turn.role === 'user' ? 'User' : 'Assistant';
  const maxChars = turn.role === 'user' ? MAX_RECENT_USER_CHARS : MAX_RECENT_ASSISTANT_CHARS;
  const lines: string[] = [`### Turn ${index + 1} (${roleLabel})`];
  if (turn.text) {
    lines.push(truncateChars(turn.text, maxChars));
  }
  if (turn.toolSummaries.length > 0) {
    lines.push(`- Tools: ${turn.toolSummaries.map((t) => `\`${t}\``).join(', ')}`);
  }
  return lines.join('\n');
}

function truncateUtf8ToByteLimit(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '\n\n…(truncated to 12KB handoff budget)\n';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const target = Math.max(0, maxBytes - suffixBytes);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= target) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${text.slice(0, low).trimEnd()}${suffix}`;
}

/**
 * Formats normalized turns into a deterministic Markdown handoff digest guaranteed to stay
 * within `HANDOFF_MAX_BYTES` (12 KB UTF-8), preserving the earliest user objective plus the
 * latest chronological working turns.
 */
export function buildHandoffDigestMarkdown(options: {
  agentId: string;
  agentName?: string;
  fromProvider: string;
  targetProvider?: string;
  sessionId: string;
  transcriptPath?: string | null;
  turns: readonly HandoffTurn[];
  generatedAtIso?: string;
  maxBytes?: number;
  recentTurns?: number;
}): { markdown: string; turnsExtracted: number; byteLength: number; truncated: boolean } {
  const maxBytes = Math.max(1024, options.maxBytes ?? HANDOFF_MAX_BYTES);
  const maxRecentTurns = Math.max(1, Math.min(20, Math.floor(options.recentTurns ?? MAX_RECENT_TURNS)));
  const generatedAt = options.generatedAtIso ?? new Date().toISOString();
  const firstUserTurn = options.turns.find((t) => t.role === 'user' && t.text.trim().length > 0) ?? null;
  const recentCandidates = options.turns.slice(-maxRecentTurns);
  const rawTranscriptDisplay = options.transcriptPath?.trim()
    ? `\`${options.transcriptPath.trim()}\``
    : 'N/A';

  const headerLines = [
    `# Session Handoff Digest (${options.fromProvider} -> ${options.targetProvider ?? 'next-engine'})`,
    '',
    `- **Agent**: ${options.agentName ? `${options.agentName} (\`${options.agentId}\`)` : `\`${options.agentId}\``}`,
    `- **Previous Engine**: \`${options.fromProvider}\``,
    `- **Previous Session ID**: \`${options.sessionId}\``,
    `- **Generated At**: ${generatedAt}`,
    `- Raw Transcript (read on demand only): ${rawTranscriptDisplay}`,
    '',
    '## 初始任务目标',
    '',
    firstUserTurn
      ? truncateChars(redactHandoffSecrets(firstUserTurn.text), MAX_FIRST_USER_CHARS)
      : '（原会话未提取到明确的初始用户输入，请结合个人工作区 `AGENTS.md` / `memory.md` 与当前代码状态推进。）',
    '',
    '## 最近工作进展（按时间顺序）',
    '',
  ];

  const footer = [
    '',
    '## 交接提醒',
    '',
    '- 以上摘要仅由服务端从旧引擎本地日志确定性提取，不含思考过程、原始工具输出及敏感凭证。',
    '- 涉及代码、分支或运行状态请以当前磁盘实际为准，不要重复执行已完成的文件修改或命令。',
    '- 若摘要中有跨会话长期有效的用户偏好、纠偏规范或高层决策，请按规范沉淀到个人 `memory.md`。',
    '',
  ].join('\n');

  const renderWithSlice = (turnsSlice: readonly HandoffTurn[]): string => {
    const body = turnsSlice.length > 0
      ? turnsSlice.map((turn, idx) => formatTurnBlock(turn, idx)).join('\n\n')
      : '（无可用最近对话轮次。）';
    const raw = `${headerLines.join('\n')}${body}${footer}`;
    return redactHandoffSecrets(raw);
  };

  // Progressively trim oldest turns in recentCandidates until we fit within the 12 KB hard budget.
  let chosenSlice = recentCandidates;
  let rendered = renderWithSlice(chosenSlice);
  let truncated = options.turns.length > recentCandidates.length;
  while (chosenSlice.length > 1 && Buffer.byteLength(rendered, 'utf8') > maxBytes) {
    chosenSlice = chosenSlice.slice(1);
    rendered = renderWithSlice(chosenSlice);
    truncated = true;
  }

  if (Buffer.byteLength(rendered, 'utf8') > maxBytes) {
    rendered = truncateUtf8ToByteLimit(rendered, maxBytes);
    truncated = true;
  }

  return {
    markdown: rendered,
    turnsExtracted: chosenSlice.length,
    byteLength: Buffer.byteLength(rendered, 'utf8'),
    truncated,
  };
}

/**
 * Deterministically extracts a sanitized <= 12 KB Markdown handoff digest from a provider's
 * local transcript without spawning any extra LLM turn.
 */
export async function extractHandoffDigest(
  input: ExtractHandoffDigestInput,
): Promise<HandoffDigestResult> {
  const provider = normalizeProvider(input.fromProvider) ?? 'agy';
  const transcriptPath = input.transcriptPath?.trim()
    ? path.resolve(input.transcriptPath.trim())
    : await resolveProviderTranscriptPath({
        provider: input.fromProvider,
        sessionId: input.sessionId,
        homeDir: input.homeDir,
        env: input.env,
      });

  let turns: HandoffTurn[] = [];
  if (transcriptPath) {
    try {
      if (provider === 'opencode' && transcriptPath.endsWith('.db')) {
        turns = parseOpenCodeSqliteTurns(transcriptPath, input.sessionId);
      } else {
        const stat = await fs.stat(transcriptPath);
        if (stat.isDirectory() && provider === 'opencode') {
          turns = await parseOpenCodeMessageDirTurns(transcriptPath);
        } else {
          const rawContent = await readBoundedFileTail(transcriptPath, MAX_TRANSCRIPT_READ_BYTES);
          turns = parseProviderTranscriptTurns(input.fromProvider, rawContent);
        }
      }
    } catch {
      turns = [];
    }
  }

  const built = buildHandoffDigestMarkdown({
    agentId: input.agentId,
    agentName: input.agentName,
    fromProvider: input.fromProvider,
    targetProvider: input.targetProvider,
    sessionId: input.sessionId,
    transcriptPath,
    turns,
    generatedAtIso: (input.now ? input.now() : new Date()).toISOString(),
    maxBytes: input.maxBytes,
    recentTurns: input.recentTurns,
  });

  return {
    provider,
    sessionId: input.sessionId,
    sourceTranscriptPath: transcriptPath,
    turnCountIncluded: built.turnsExtracted,
    bytes: built.byteLength,
    truncated: built.truncated,
    markdown: built.markdown,
    byteLength: built.byteLength,
    transcriptPath,
    turnsExtracted: built.turnsExtracted,
    totalTurnsParsed: turns.length,
  };
}

/**
 * Creates a `HandoffDigestExtractorFn` compatible with `registerHandoffDigestExtractor(...)`
 * so every `AgentProviderAdapter.extractHandoffDigest(...)` delegates to this deterministic extractor.
 */
export function createAdapterHandoffDigestExtractor(): HandoffDigestExtractorFn {
  return async (
    provider: SupportedAgentProvider,
    sessionId: string,
    options: {
      cwd?: string | null;
      maxBytes?: number;
      recentTurns?: number;
      agentId?: string;
      agentName?: string;
      targetProvider?: string;
    },
  ): Promise<AdapterHandoffDigestResult | null> => {
    const resolvedAgentId = options.agentId?.trim() || (options.cwd ? path.basename(options.cwd) : 'agent');
    const digest = await extractHandoffDigest({
      agentId: resolvedAgentId,
      agentName: options.agentName?.trim() || undefined,
      fromProvider: provider,
      targetProvider: options.targetProvider?.trim() || undefined,
      sessionId,
      workspaceDir: options.cwd ?? undefined,
      maxBytes: options.maxBytes,
      recentTurns: options.recentTurns,
    });
    return {
      provider: digest.provider,
      sessionId: digest.sessionId,
      sourceTranscriptPath: digest.sourceTranscriptPath,
      turnCountIncluded: digest.turnCountIncluded,
      bytes: digest.bytes,
      truncated: digest.truncated,
      markdown: digest.markdown,
    };
  };
}

/**
 * Atomically writes a handoff digest to `<workspaceDir>/.friday/handoff/handoff-<ts>-<fromProvider>.md`
 * with restricted permissions (`0700` dir, `0600` file), rotating older files to retain only the
 * latest `HANDOFF_MAX_RETAINED_FILES` (3). Never touches `memory.md`.
 */
export async function writeHandoffDigestFile(options: {
  workspaceDir: string;
  fromProvider: string;
  markdown: string;
  nowMs?: () => number;
  maxRetainedFiles?: number;
}): Promise<PersistHandoffFileResult> {
  const handoffDir = path.join(path.resolve(options.workspaceDir), '.friday', 'handoff');
  await fs.mkdir(handoffDir, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(handoffDir, 0o700);
  } catch {
    // Windows does not enforce POSIX chmod bits.
  }

  const safeProvider = options.fromProvider.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'unknown';
  const ts = options.nowMs ? options.nowMs() : Date.now();
  const filename = `handoff-${ts}-${safeProvider}.md`;
  const handoffPath = path.join(handoffDir, filename);
  const tempPath = path.join(
    handoffDir,
    `.${filename}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`,
  );

  const sanitizedMarkdown = redactHandoffSecrets(options.markdown);
  try {
    await fs.writeFile(tempPath, sanitizedMarkdown, { encoding: 'utf8', mode: 0o600 });
    try {
      await fs.chmod(tempPath, 0o600);
    } catch {
      // Windows does not enforce POSIX chmod bits.
    }
    await fs.rename(tempPath, handoffPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }

  // Rotate older handoff files, keeping only the latest `maxRetainedFiles` (default 3).
  const maxRetained = Math.max(1, Math.floor(options.maxRetainedFiles ?? HANDOFF_MAX_RETAINED_FILES));
  const deletedOldFiles: string[] = [];
  try {
    const entries = await fs.readdir(handoffDir, { withFileTypes: true });
    const handoffFiles: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith('handoff-') || !entry.name.endsWith('.md')) {
        continue;
      }
      const fullPath = path.join(handoffDir, entry.name);
      const stat = await fs.stat(fullPath).catch(() => null);
      handoffFiles.push({
        name: entry.name,
        fullPath,
        mtimeMs: stat?.mtimeMs ?? 0,
      });
    }
    handoffFiles.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return b.name.localeCompare(a.name);
    });
    for (const stale of handoffFiles.slice(maxRetained)) {
      if (stale.fullPath === handoffPath) continue;
      await fs.unlink(stale.fullPath).catch(() => undefined);
      deletedOldFiles.push(stale.name);
    }
  } catch {
    // Non-fatal: rotation failure must never break the switch flow.
  }

  return {
    handoffPath,
    filename,
    byteLength: Buffer.byteLength(sanitizedMarkdown, 'utf8'),
    deletedOldFiles,
  };
}

/**
 * Builds the controlled silent handoff prompt used when switching an agent's engine with
 * `wakeForHandoff: true`. Wrapped in `<!-- friday:handoff:start/end -->` markers so subsequent
 * engine switches automatically strip it, and explicitly forbids group chat broadcasts or
 * re-running completed edits/commands.
 */
export function buildSilentHandoffPrompt(options: {
  agentName: string;
  fromProvider: string;
  targetProvider: string;
  handoffPath?: string | null;
  workspaceDir?: string | null;
}): string {
  const cleanHandoffPath = options.handoffPath?.trim() || null;
  const cleanWorkspaceDir = options.workspaceDir?.trim() || null;
  const agentsMdPath = cleanWorkspaceDir ? path.join(cleanWorkspaceDir, 'AGENTS.md') : 'AGENTS.md';
  const memoryMdPath = cleanWorkspaceDir ? path.join(cleanWorkspaceDir, 'memory.md') : 'memory.md';

  const readingLines = cleanHandoffPath
    ? [
        '请依次读取以下文件以完整恢复上下文：',
        `- 上一引擎历史会话交接摘要：\`${cleanHandoffPath}\``,
        `- 个人角色与规范：\`${agentsMdPath}\``,
        `- 个人长期记忆：\`${memoryMdPath}\``,
      ]
    : [
        '上一引擎暂无可提取的历史会话摘要，请依次读取以下文件熟悉角色职责与历史沉淀：',
        `- 个人角色与规范：\`${agentsMdPath}\``,
        `- 个人长期记忆：\`${memoryMdPath}\``,
      ];

  return [
    HANDOFF_START_MARKER,
    `[系统静默交接通知] 你（${options.agentName}）刚刚从 \`${options.fromProvider}\` 引擎切换至 \`${options.targetProvider}\` 引擎。`,
    ...readingLines,
    '【严格约束】：',
    '1. 严禁调用 `send_group_message` 向任何群聊或单聊频道发送消息打扰同事或用户；',
    '2. 严禁重复执行摘要中已完成的文件修改、代码提交或终端命令；涉及代码与分支状态一律以当前磁盘实际为准；',
    `3. 若摘要中有跨会话长期有效的决策、用户偏好或避坑规范，请合并沉淀进 \`${memoryMdPath}\`（勿写入流水账或敏感凭证）；`,
    '4. 阅读完成后仅在当前终端简短回复「已接手上下文」即可进入待命状态。',
    HANDOFF_END_MARKER,
  ].join('\n');
}

/**
 * Prepends a concise lazy handoff preamble to the first real wakeup or interactive prompt
 * after an engine switch (`wakeForHandoff: false`). Idempotent when markers already exist.
 */
export function prependLazyHandoffPrompt(prompt: string, handoffPath: string): string {
  if (!handoffPath.trim() || prompt.includes(HANDOFF_START_MARKER)) {
    return prompt;
  }
  const preamble = [
    HANDOFF_START_MARKER,
    `[交接上下文提示] 你刚刚切换至新引擎，开始处理下方请求前请先阅读历史会话交接摘要：\`${handoffPath}\`。`,
    '请仅将其作为背景参考（涉及代码与仓库状态以当前磁盘实际为准，切勿重复执行已完成的操作）；若有长期有效的决策、偏好或避坑规范，请顺手合并沉淀进个人 `memory.md`。',
    HANDOFF_END_MARKER,
  ].join('\n');
  return `${preamble}\n\n${prompt}`;
}
