import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  createAgentTokenCollector,
  parseAgyTranscriptNonCachedTokens,
  parseClaudeTranscriptNonCachedTokens,
  parseCodexTranscriptNonCachedTokens,
} from '@/modules/providers/index.js';

describe('agent-token-collector.service (AGY / Claude Code / Codex non-cached token collection)', () => {
  it('parses AGY transcript.jsonl summing input_tokens + output_tokens while strictly excluding cache_read_tokens', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-tokens-'));
    try {
      const sessionId = 'agy-session-001';
      const logDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const transcriptPath = path.join(logDir, 'transcript.jsonl');

      const lines = [
        JSON.stringify({ type: 'USER_INPUT', content: 'hello' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          input_tokens: 20_110,
          output_tokens: 299,
          cache_read_tokens: 0,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10_537,
          output_tokens: 312,
          cache_read_tokens: 20_111, // MUST be excluded!
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          input_tokens: 12_173,
          output_tokens: 494,
          cache_read_tokens: 500_000, // MUST be excluded!
        }),
        '{"type":"PLANNER_RESPONSE","input_tokens":999', // partial trailing line tolerated
      ];
      fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

      let readCount = 0;
      const collector = createAgentTokenCollector({
        getHomeDirectory: () => tmpHome,
        readTextFile: async (filePath) => {
          readCount += 1;
          return fsp.readFile(filePath, 'utf8');
        },
      });

      const expected = (20_110 + 299) + (10_537 + 312) + (12_173 + 494);
      const first = await collector.collectSessionNonCachedTokens({ provider: 'agy', sessionId });
      assert.equal(first, expected);
      assert.equal(readCount, 1);

      // Second call with unchanged file hits (mtimeMs, size) cache -> zero disk reads!
      const second = await collector.collectSessionNonCachedTokens({ provider: 'agy', sessionId });
      assert.equal(second, expected);
      assert.equal(readCount, 1);

      // Appending a new turn invalidates cache and reflects the new total.
      fs.appendFileSync(
        transcriptPath,
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 5_000, output_tokens: 250, cache_read_tokens: 99_999 })}\n`,
        'utf8',
      );
      const third = await collector.collectSessionNonCachedTokens({ provider: 'agy', sessionId });
      assert.equal(third, expected + 5_250);
      assert.equal(readCount, 2);

      // Missing AGY session returns null.
      const missing = await collector.collectSessionNonCachedTokens({ provider: 'agy', sessionId: 'does-not-exist' });
      assert.equal(missing, null);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('parses Claude Code project JSONL summing input + cache_creation + output, excluding cache_read, deduplicating streaming chunks, and caching path/mtime', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-claude-tokens-'));
    try {
      const sessionId = 'b743caca-18f4-4a07-a35c-e78ae0dcf707';
      const projDir = path.join(tmpHome, '.claude', 'projects', '-Users-boss-workbench-friday');
      fs.mkdirSync(projDir, { recursive: true });
      const transcriptPath = path.join(projDir, `${sessionId}.jsonl`);

      const lines = [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
        // Streaming chunk 1 of msg-1 (repeated message.id -> must deduplicate!)
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg-1',
            role: 'assistant',
            usage: {
              input_tokens: 1_200,
              cache_creation_input_tokens: 3_000,
              cache_read_input_tokens: 80_000, // MUST be excluded!
              output_tokens: 50,
            },
          },
        }),
        // Streaming chunk 2 of msg-1 with updated output_tokens (keeps max, never double-counts input_tokens!)
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg-1',
            role: 'assistant',
            usage: {
              input_tokens: 1_200,
              cache_creation_input_tokens: 3_000,
              cache_read_input_tokens: 80_000,
              output_tokens: 180,
            },
          },
        }),
        // Turn 2 (msg-2)
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg-2',
            role: 'assistant',
            usage: {
              input_tokens: 400,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 120_000, // MUST be excluded!
              output_tokens: 600,
            },
          },
        }),
      ];
      fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

      let readDirCount = 0;
      let readFileCount = 0;
      const collector = createAgentTokenCollector({
        getHomeDirectory: () => tmpHome,
        readDirectory: async (dirPath) => {
          readDirCount += 1;
          return fsp.readdir(dirPath, { withFileTypes: true });
        },
        readTextFile: async (filePath) => {
          readFileCount += 1;
          return fsp.readFile(filePath, 'utf8');
        },
      });

      const expected = (1_200 + 3_000 + 180) + (400 + 0 + 600);
      const first = await collector.collectSessionNonCachedTokens({ provider: 'claude', sessionId });
      assert.equal(first, expected);
      assert.equal(readFileCount, 1);
      const dirsWalkedOnFirst = readDirCount;
      assert.ok(dirsWalkedOnFirst >= 1);

      // Cached path + (mtimeMs, size): zero directory walks AND zero file reads!
      const second = await collector.collectSessionNonCachedTokens({ provider: 'claude', sessionId });
      assert.equal(second, expected);
      assert.equal(readDirCount, dirsWalkedOnFirst);
      assert.equal(readFileCount, 1);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('parses Codex session JSONL using latest total_token_usage ((input - cached) + output) with fallback and mtime cache', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-tokens-'));
    try {
      const sessionId = '01a11a40-7237-79d2-860e-f83d381f7e99';
      const sessDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '06');
      fs.mkdirSync(sessDir, { recursive: true });
      const transcriptPath = path.join(sessDir, `rollout-2026-12-06T22-00-00-${sessionId}.jsonl`);

      const lines = [
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 20_000,
                cached_input_tokens: 15_000,
                output_tokens: 500,
              },
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 120_000,
                cached_input_tokens: 100_000,
                output_tokens: 3_400,
              },
            },
          },
        }),
      ];
      fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

      let tailReadCount = 0;
      const collector = createAgentTokenCollector({
        getHomeDirectory: () => tmpHome,
        readTextFileTail: async (filePath) => {
          tailReadCount += 1;
          return { content: await fsp.readFile(filePath, 'utf8'), isComplete: true };
        },
      });

      const first = await collector.collectSessionNonCachedTokens({ provider: 'codex', sessionId });
      assert.equal(first, (120_000 - 100_000) + 3_400);
      assert.equal(tailReadCount, 1);

      // Cached hit: zero disk reads!
      const second = await collector.collectSessionNonCachedTokens({ provider: 'codex', sessionId });
      assert.equal(second, 23_400);
      assert.equal(tailReadCount, 1);

      // Pure parser edge cases: missing cached_input_tokens defaults to 0; cached > input clamps at 0.
      assert.equal(
        parseCodexTranscriptNonCachedTokens(
          JSON.stringify({ payload: { info: { total_token_usage: { input_tokens: 4_000, output_tokens: 150 } } } }),
        ),
        4_150,
      );
      assert.equal(
        parseCodexTranscriptNonCachedTokens(
          JSON.stringify({ payload: { info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 500, output_tokens: 42 } } } }),
        ),
        42,
      );
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('safely returns null for unsupported providers, blank sessionId, or path traversal attempts', async () => {
    const collector = createAgentTokenCollector({ getHomeDirectory: () => os.tmpdir() });
    assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'unknown', sessionId: 'abc' }), null);
    assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'agy', sessionId: '' }), null);
    assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'agy', sessionId: '../etc/passwd' }), null);
    assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'claude', sessionId: 'a/b' }), null);
    assert.equal(parseAgyTranscriptNonCachedTokens(''), 0);
    assert.equal(parseClaudeTranscriptNonCachedTokens(''), 0);
  });
});
