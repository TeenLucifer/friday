import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { mintMcpActorToken } from '@/modules/auth/index.js';
import {
  buildHandoffDigestMarkdown,
  buildSilentHandoffPrompt,
  createAdapterHandoffDigestExtractor,
  extractHandoffDigest,
  HANDOFF_END_MARKER,
  HANDOFF_MAX_BYTES,
  HANDOFF_START_MARKER,
  parseProviderTranscriptTurns,
  prependLazyHandoffPrompt,
  redactHandoffSecrets,
  resolveProviderTranscriptPath,
  stripFridayWakeTemplateHeader,
  writeHandoffDigestFile,
} from '@/modules/providers/services/handoff-extractor.service.js';

describe('handoff-extractor.service (CR-5 deterministic digest & security)', () => {
  it('parses transcripts for all 6 providers (agy, claude, codex, opencode, pi, gemini) and strips thinking/raw tool dumps', () => {
    // 1. AGY
    const agyJsonl = [
      JSON.stringify({
        role: 'user',
        content: '请帮我修复 AGY 会话切换问题',
      }),
      JSON.stringify({
        role: 'assistant',
        content: [
          { type: 'thought', text: 'INTERNAL_SECRET_THOUGHT_AGY' },
          { type: 'tool_use', id: 't1', name: 'read_file', input: { Path: '/repo/a.ts' } },
          { type: 'text', text: '我已定位到 AGY 切换入口。' },
        ],
      }),
      JSON.stringify({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'HUGE_FILE_BODY_SHOULD_BE_DROPPED'.repeat(50) }],
      }),
    ].join('\n');
    const agyTurns = parseProviderTranscriptTurns('agy', agyJsonl);
    assert.equal(agyTurns.length, 2);
    assert.ok(agyTurns[1].text.includes('我已定位到 AGY 切换入口'));
    assert.ok(!JSON.stringify(agyTurns).includes('INTERNAL_SECRET_THOUGHT_AGY'));
    assert.ok(!JSON.stringify(agyTurns).includes('HUGE_FILE_BODY_SHOULD_BE_DROPPED'));
    assert.ok(agyTurns[1].toolSummaries.some((s) => s.includes('read_file(/repo/a.ts) [ok]')));

    // 2. Claude Code
    const claudeJsonl = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: '重构数据库迁移' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'CLAUDE_HIDDEN_THINKING' },
            { type: 'tool_use', id: 'cu1', name: 'Edit', input: { file_path: 'server/db.ts' } },
            { type: 'text', text: '已完成数据库迁移改造。' },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'cu1', is_error: true, content: 'LONG_STDERR_BLOB' }],
        },
      }),
    ].join('\n');
    const claudeTurns = parseProviderTranscriptTurns('claude', claudeJsonl);
    assert.equal(claudeTurns.length, 2);
    assert.ok(!JSON.stringify(claudeTurns).includes('CLAUDE_HIDDEN_THINKING'));
    assert.ok(!JSON.stringify(claudeTurns).includes('LONG_STDERR_BLOB'));
    assert.ok(claudeTurns[1].toolSummaries.some((s) => s.includes('Edit(server/db.ts) [error]')));

    // 3. Codex
    const codexJsonl = [
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '优化 Codex 适配器' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'CODEX_REASONING_DROP' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call', call_id: 'fc1', name: 'shell', arguments: '{"command":"npm test"}' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'fc1', output: '{"exit_code":0,"stdout":"HUGE_STDOUT"}' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex 单测全绿。' }] },
      }),
    ].join('\n');
    const codexTurns = parseProviderTranscriptTurns('codex', codexJsonl);
    assert.equal(codexTurns.length, 2);
    assert.ok(!JSON.stringify(codexTurns).includes('CODEX_REASONING_DROP'));
    assert.ok(!JSON.stringify(codexTurns).includes('HUGE_STDOUT'));
    assert.ok(codexTurns[1].toolSummaries.some((s) => s.includes('shell(npm test) [ok]')));

    // 4. OpenCode
    const opencodeJson = JSON.stringify({
      messages: [
        { info: { role: 'user' }, parts: [{ type: 'text', text: '接入 OpenCode MCP' }] },
        {
          info: { role: 'assistant' },
          parts: [
            { type: 'reasoning', text: 'OPENCODE_REASONING_DROP' },
            { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'opencode --version' } } },
            { type: 'text', text: 'OpenCode MCP 已连通。' },
          ],
        },
      ],
    });
    const opencodeTurns = parseProviderTranscriptTurns('opencode', opencodeJson);
    assert.equal(opencodeTurns.length, 2);
    assert.ok(!JSON.stringify(opencodeTurns).includes('OPENCODE_REASONING_DROP'));
    assert.ok(opencodeTurns[1].toolSummaries.some((s) => s.includes('bash(opencode --version) [ok]')));

    // 5. Pi
    const piJsonl = [
      JSON.stringify({ type: 'session', version: 3, id: 'pi-sess-1' }),
      JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '搭建 Pi 扩展桥' }] } }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'PI_THINKING_DROP' },
            { type: 'toolCall', id: 'tc1', name: 'write', arguments: { path: 'friday-pi-bridge.ts' } },
            { type: 'text', text: 'Pi 扩展已完成。' },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        message: { role: 'toolResult', toolCallId: 'tc1', isError: false, content: [{ type: 'text', text: 'RAW_TOOL_RESULT_DROP' }] },
      }),
    ].join('\n');
    const piTurns = parseProviderTranscriptTurns('pi', piJsonl);
    assert.equal(piTurns.length, 2);
    assert.ok(!JSON.stringify(piTurns).includes('PI_THINKING_DROP'));
    assert.ok(!JSON.stringify(piTurns).includes('RAW_TOOL_RESULT_DROP'));
    assert.ok(piTurns[1].toolSummaries.some((s) => s.includes('write(friday-pi-bridge.ts) [ok]')));

    // 6. Gemini CLI
    const geminiJson = JSON.stringify({
      sessionId: 'gem-123',
      messages: [
        { type: 'user', content: [{ text: '实现 Gemini 交接解析' }] },
        {
          type: 'gemini',
          thoughts: [{ description: 'GEMINI_THOUGHT_DROP' }],
          content: 'Gemini 解析器已就绪。',
          toolCalls: [{ name: 'read_file', args: { path: 'GEMINI.md' }, status: 'success', result: 'RAW_GEMINI_DUMP' }],
        },
      ],
    });
    const geminiTurns = parseProviderTranscriptTurns('gemini', geminiJson);
    assert.equal(geminiTurns.length, 2);
    assert.ok(!JSON.stringify(geminiTurns).includes('GEMINI_THOUGHT_DROP'));
    assert.ok(!JSON.stringify(geminiTurns).includes('RAW_GEMINI_DUMP'));
    assert.ok(geminiTurns[1].toolSummaries.some((s) => s.includes('read_file(GEMINI.md) [ok]')));
  });

  it('strips FRIDAY wake template headers and nested handoff blocks to prevent A->B->C snowballing', () => {
    const rawWake = [
      '[项目群新消息 · Agent 任务管理系统 (project:123) · 共 1 条] 请审阅以下项目群消息并按需处理（唤醒规则：正文手打 @名字 仅作展示）',
      '项目目录：`/Users/test/workbench` · 关联仓库：`friday`',
      '本群成员结构化 ID（写入 mentions 数组才唤醒）：阿尔宙斯=`agent:node-1:friday-high`',
      '- [19:00] [阿尔宙斯] 请立刻落地 Track B 的切换接口',
    ].join('\n');

    const strippedWake = stripFridayWakeTemplateHeader(rawWake);
    assert.ok(!strippedWake.includes('本群成员结构化 ID'));
    assert.ok(!strippedWake.includes('唤醒规则'));
    assert.ok(strippedWake.includes('- [19:00] [阿尔宙斯] 请立刻落地 Track B 的切换接口'));

    // Nested handoff block inside a transcript must be stripped completely
    const nestedJsonl = [
      JSON.stringify({
        role: 'user',
        content: [
          HANDOFF_START_MARKER,
          'OLD_HANDOFF_SNOWBALL_CONTENT_FROM_ENGINE_A',
          HANDOFF_END_MARKER,
          '请继续处理实际任务 B',
        ].join('\n'),
      }),
      JSON.stringify({
        role: 'assistant',
        content: '<thinking>HIDDEN_TAG_THOUGHT</thinking>正在推进任务 B。',
      }),
    ].join('\n');

    const turns = parseProviderTranscriptTurns('agy', nestedJsonl);
    const serialized = JSON.stringify(turns);
    assert.ok(!serialized.includes('OLD_HANDOFF_SNOWBALL_CONTENT_FROM_ENGINE_A'));
    assert.ok(!serialized.includes('HIDDEN_TAG_THOUGHT'));
    assert.ok(serialized.includes('请继续处理实际任务 B'));
    assert.ok(serialized.includes('正在推进任务 B'));
  });

  it('redacts fmat1 actor tokens, Bearer tokens, API keys, GitHub/AWS tokens, PEM keys, and URL/env secrets', () => {
    const actorToken = mintMcpActorToken(
      { peerId: 'node-test', agentId: 'eng-3', isCoordinator: false },
      'super-secret-master-key-for-test',
    );
    const sample = [
      `Actor: ${actorToken}`,
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      'OpenAI: sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'GitHub: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890',
      'GitHubPAT: github_pat_11ABCDEFGH0123456789_xyz9876543210',
      'AWS: AKIAIOSFODNN7EXAMPLE',
      'FRIDAY_DISPATCH_TOKEN=disp_secret_value_999',
      'URL: https://example.com/hook?token=urlsecret123&api_key=k999&safe=ok',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtestkeybody\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const redacted = redactHandoffSecrets(sample);
    for (const secret of [
      actorToken,
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890',
      'github_pat_11ABCDEFGH0123456789_xyz9876543210',
      'AKIAIOSFODNN7EXAMPLE',
      'disp_secret_value_999',
      'urlsecret123',
      'k999',
      'MIIEpAIBAAKCAQEAtestkeybody',
    ]) {
      assert.ok(!redacted.includes(secret), `Secret leaked: ${secret}`);
    }
    assert.ok(redacted.includes('[REDACTED_SECRET]'));
    assert.ok(redacted.includes('safe=ok'));
  });

  it('enforces the <= 12 KB UTF-8 hard budget while preserving earliest user objective and latest turns', () => {
    const manyTurns = Array.from({ length: 40 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: i === 0
        ? 'INITIAL_OBJECTIVE_ALPHA: 打造 6 引擎一键切换交接链路'
        : `Turn #${i} 工作内容：${'中文进展摘要测试内容'.repeat(120)}`,
      toolSummaries: [`edit_file(file-${i}.ts) [ok]`],
    }));

    const result = buildHandoffDigestMarkdown({
      agentId: 'eng-3',
      agentName: '工程 3 号',
      fromProvider: 'agy',
      targetProvider: 'claude',
      sessionId: 'sess-big-1',
      turns: manyTurns,
    });

    assert.ok(result.byteLength <= HANDOFF_MAX_BYTES, `Expected <= ${HANDOFF_MAX_BYTES}, got ${result.byteLength}`);
    assert.equal(result.byteLength, Buffer.byteLength(result.markdown, 'utf8'));
    assert.ok(result.markdown.includes('INITIAL_OBJECTIVE_ALPHA'));
    assert.ok(result.markdown.includes('Turn #39'));
  });

  it('persists handoff files with 0600/0700 permissions, rotates to latest 3, and never touches memory.md', async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-handoff-persist-'));
    try {
      const memoryBefore = '# 长期记忆\n保持原样，绝不覆盖！\n';
      await fs.writeFile(path.join(workspace, 'memory.md'), memoryBefore, 'utf8');

      const timestamps = [1700000001000, 1700000002000, 1700000003000, 1700000004000, 1700000005000];
      const createdNames: string[] = [];
      for (const ts of timestamps) {
        const res = await writeHandoffDigestFile({
          workspaceDir: workspace,
          fromProvider: 'claude',
          markdown: `# Digest ${ts}\n`,
          nowMs: () => ts,
        });
        createdNames.push(res.filename);
        // Set explicit mtime so rotation order is deterministic even inside the same ms.
        const sec = ts / 1000;
        await fs.utimes(res.handoffPath, sec, sec);
      }

      const handoffDir = path.join(workspace, '.friday', 'handoff');
      const remaining = (await fs.readdir(handoffDir)).filter((f) => f.endsWith('.md')).sort();
      assert.deepEqual(remaining, createdNames.slice(-3));

      if (process.platform !== 'win32') {
        const dirMode = (await fs.stat(handoffDir)).mode & 0o777;
        const fileMode = (await fs.stat(path.join(handoffDir, remaining[remaining.length - 1]))).mode & 0o777;
        assert.equal(dirMode, 0o700);
        assert.equal(fileMode, 0o600);
      }

      assert.equal(await fs.readFile(path.join(workspace, 'memory.md'), 'utf8'), memoryBefore);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it('resolves local transcript paths across providers and extracts end-to-end digest', async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-handoff-home-'));
    try {
      const piDir = path.join(fakeHome, '.pi', 'agent', 'sessions', 'proj-1');
      await fs.mkdir(piDir, { recursive: true });
      const piFile = path.join(piDir, '2026-12-12_pi-sess-99.jsonl');
      await fs.writeFile(
        piFile,
        [
          JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '测试 Pi 路径发现' }] } }),
          JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '已找到 Pi 会话。' }] } }),
        ].join('\n'),
        'utf8',
      );

      const resolved = await resolveProviderTranscriptPath({
        provider: 'pi',
        sessionId: 'pi-sess-99',
        homeDir: fakeHome,
        env: {},
      });
      assert.equal(resolved, piFile);

      const digest = await extractHandoffDigest({
        agentId: 'eng-pi',
        fromProvider: 'pi',
        targetProvider: 'gemini',
        sessionId: 'pi-sess-99',
        homeDir: fakeHome,
        env: {},
      });
      assert.equal(digest.transcriptPath, piFile);
      assert.equal(digest.sourceTranscriptPath, piFile);
      assert.ok(digest.markdown.includes('测试 Pi 路径发现'));
      assert.ok(digest.markdown.includes('已找到 Pi 会话'));
      assert.ok(digest.markdown.includes(`- Raw Transcript (mandatory, read-only): \`${piFile}\``));
      assert.ok(digest.byteLength <= HANDOFF_MAX_BYTES);
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it('Gate 1 (P1-6/P1-7/P1-8/P2-4): reads OpenCode SQLite opencode.db, honors GEMINI_CLI_HOME, strips main-group/cross-day wakes, redacts truncated PEM & lowercase bearer, and instructs memory.md sync', async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-handoff-gate1-'));
    try {
      // 1. Modern OpenCode SQLite `opencode.db`
      const ocDir = path.join(fakeHome, '.local', 'share', 'opencode');
      await fs.mkdir(ocDir, { recursive: true });
      const ocDbPath = path.join(ocDir, 'opencode.db');
      const ocDb = new Database(ocDbPath);
      try {
        ocDb.exec(`
          CREATE TABLE session (id TEXT PRIMARY KEY);
          CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
          CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, time_created INTEGER);
        `);
        ocDb.prepare('INSERT INTO session (id) VALUES (?)').run('oc-sess-42');
        ocDb.prepare('INSERT INTO message (id, session_id, data, time_created) VALUES (?, ?, ?, ?)').run(
          'm1', 'oc-sess-42', JSON.stringify({ role: 'user' }), 1000,
        );
        ocDb.prepare('INSERT INTO part (id, message_id, session_id, data, time_created) VALUES (?, ?, ?, ?, ?)').run(
          'p1', 'm1', 'oc-sess-42', JSON.stringify({ type: 'text', text: '排查 OpenCode SQLite 日志' }), 1001,
        );
        ocDb.prepare('INSERT INTO message (id, session_id, data, time_created) VALUES (?, ?, ?, ?)').run(
          'm2', 'oc-sess-42', JSON.stringify({ role: 'assistant' }), 2000,
        );
        ocDb.prepare('INSERT INTO part (id, message_id, session_id, data, time_created) VALUES (?, ?, ?, ?, ?)').run(
          'p2', 'm2', 'oc-sess-42', JSON.stringify({ type: 'text', text: '已从 opencode.db 抽出对话记录。' }), 2001,
        );
      } finally {
        ocDb.close();
      }

      const ocDigest = await extractHandoffDigest({
        agentId: 'eng-oc',
        fromProvider: 'opencode',
        targetProvider: 'claude',
        sessionId: 'oc-sess-42',
        homeDir: fakeHome,
        env: {},
      });
      assert.equal(ocDigest.sourceTranscriptPath, ocDbPath);
      assert.ok(ocDigest.markdown.includes('排查 OpenCode SQLite 日志'));
      assert.ok(ocDigest.markdown.includes('已从 opencode.db 抽出对话记录'));

      // 2. GEMINI_CLI_HOME discovery
      const customGeminiHome = path.join(fakeHome, 'custom-gemini');
      const chatsDir = path.join(customGeminiHome, '.gemini', 'tmp', 'projhash', 'chats');
      await fs.mkdir(chatsDir, { recursive: true });
      const gemFile = path.join(chatsDir, 'session-gem-77.json');
      await fs.writeFile(
        gemFile,
        JSON.stringify({ sessionId: 'gem-77', messages: [{ type: 'user', content: 'hi gemini' }] }),
        'utf8',
      );
      const resolvedGem = await resolveProviderTranscriptPath({
        provider: 'gemini',
        sessionId: 'gem-77',
        homeDir: fakeHome,
        env: { GEMINI_CLI_HOME: customGeminiHome },
      });
      assert.equal(resolvedGem, gemFile);

      // 3. P1-7: Main-group + cross-day + timestamp-less wake header stripping
      const mainGroupWake = [
        '[总工作群 · 用户 @了你 · 共 2 条] 请审阅以下消息并按需处理',
        '唤醒规则：正文手打 @名字 仅作展示',
        '- [12-06 18:30] [阿尔宙斯] 跨天消息测试',
        '- [工程 1 号] 无时间戳消息测试',
      ].join('\n');
      const stripped = stripFridayWakeTemplateHeader(mainGroupWake);
      assert.ok(!stripped.includes('唤醒规则'));
      assert.ok(stripped.includes('- [12-06 18:30] [阿尔宙斯] 跨天消息测试'));
      assert.ok(stripped.includes('- [工程 1 号] 无时间戳消息测试'));

      // 4. P2-4: Truncated PEM & lowercase bearer redaction
      const secretText = [
        'token: bearer abcdefghijklmnopqrstuvwxyz123456',
        '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIPartialTruncatedKeyWithoutEndFooter',
      ].join('\n');
      const redacted = redactHandoffSecrets(secretText);
      assert.ok(!redacted.includes('abcdefghijklmnopqrstuvwxyz123456'));
      assert.ok(!redacted.includes('MHcCAQEEIPartialTruncatedKeyWithoutEndFooter'));
      assert.ok(redacted.includes('[REDACTED_SECRET]'));

      // 5. P1-8: memory.md instruction in both silent & lazy handoff prompts + adapter extractor factory
      const silentPrompt = buildSilentHandoffPrompt({
        agentName: '测试员',
        fromProvider: 'agy',
        targetProvider: 'claude',
        handoffPath: '/tmp/h.md',
      });
      const lazyPrompt = prependLazyHandoffPrompt('帮我看一下 PR', '/tmp/h.md');
      assert.ok(silentPrompt.includes('memory.md'));
      assert.ok(lazyPrompt.includes('memory.md'));
      assert.equal(typeof createAdapterHandoffDigestExtractor(), 'function');
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });
});
