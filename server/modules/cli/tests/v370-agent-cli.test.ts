import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { CliEnvironment, CliOutput } from '@/shared/types.js';

import {
  createCliService,
} from '../cli.service.js';
import {
  isAgentCliCommand,
  redactActorSecrets,
  runAgentCliCommand,
} from '../index.js';

type RecordedRequest = {
  method: string;
  url: string;
  pathname: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: unknown;
};

async function startMockActorServer(
  handler?: (req: RecordedRequest, res: http.ServerResponse) => void,
): Promise<{
  baseUrl: string;
  port: number;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown = undefined;
      if (rawBody.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const query: Record<string, string> = {};
      for (const [k, v] of parsedUrl.searchParams.entries()) {
        query[k] = v;
      }
      const record: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        pathname: parsedUrl.pathname,
        query,
        headers: req.headers,
        body: parsedBody,
      };
      requests.push(record);

      if (handler) {
        handler(record, res);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          echoedMethod: record.method,
          echoedPath: record.pathname,
          echoedQuery: record.query,
          echoedBody: record.body ?? null,
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function createCliHarness(options: {
  env?: CliEnvironment;
  stdinText?: string;
}) {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const output: CliOutput = {
    log: (msg = '') => stdoutLines.push(msg),
    error: (msg = '') => stderrLines.push(msg),
  };
  const service = createCliService({
    applicationRoot: '/app',
    defaultDatabasePath: '/tmp/auth.db',
    homeDirectory: '/tmp',
    packageMetadata: { name: 'friday-workbench', version: '3.7.0' },
    environment: options.env ?? {},
    fileSystem: {
      pathExists: () => false,
      getFileStats: () => ({ size: 0, modifiedAt: new Date(0) }),
    },
    output,
    getLatestPackageVersion: async () => '3.7.0',
    updateGlobalPackage: () => undefined,
    startServer: async () => {
      throw new Error('startServer must not be called for agent CLI commands');
    },
    readStdin: async () => options.stdinText ?? '',
  });

  return {
    service,
    stdoutLines,
    stderrLines,
    parseStdoutJson: () => JSON.parse(stdoutLines.join('\n')) as Record<string, unknown>,
    parseStderrJson: () => JSON.parse(stderrLines.join('\n')) as Record<string, unknown>,
  };
}

const TEST_ACTOR_TOKEN = 'fmat1.eyJhZ2VudElkIjoiZW5nLTIifQ.SuperSecretSignature_987654321-';

describe('FRIDAY v3.7.0 Agent CLI (`friday chat | task | agent`)', () => {
  it('routes all 4 `friday chat` subcommands with --stdin, --content-file/--file, --mention/--mentions, deliveryMode, and auto FRIDAY_SESSION_ID', async () => {
    const server = await startMockActorServer();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-agent-cli-'));
    try {
      const trickyMultiline =
        '\uFEFF你好 `老喷`!\r\nLine 2: "double" \'single\' $(whoami) %USERPROFILE% \\path\\to\\file\r\n';
      const env: CliEnvironment = {
        FRIDAY_SERVER_URL: server.baseUrl,
        FRIDAY_ACTOR_TOKEN: TEST_ACTOR_TOKEN,
        FRIDAY_SESSION_ID: 'sess-eng2-auto',
      };

      // 1. chat send --stdin + repeatable --mention + CSV --mentions + --artifact + --delivery-mode + --needs-user-attention
      const h1 = createCliHarness({ env, stdinText: trickyMultiline });
      const code1 = await h1.service.run([
        'chat',
        'send',
        '--channel',
        'project:node-1:task-mgmt',
        '--stdin',
        '--mention',
        'agent:node-1:eng-1',
        '--mentions',
        'agent:node-1:eng-1,user:global',
        '--artifact',
        '/tmp/report-1.md',
        '--artifact',
        '/tmp/report-2.png',
        '--delivery-mode',
        'status',
        '--needs-user-attention',
        '--client-msg-id',
        'cid-001',
      ]);
      assert.equal(code1, 0);
      // Default stdout is compact single-line JSON.
      assert.equal(h1.stdoutLines.length, 1);
      assert.equal(h1.stdoutLines[0]!.includes('\n'), false);
      const req1 = server.requests[0]!;
      assert.equal(req1.method, 'POST');
      assert.equal(req1.pathname, '/actor/chat/send');
      assert.equal(req1.headers['x-friday-actor-token'], TEST_ACTOR_TOKEN);
      assert.deepEqual(req1.body, {
        content: '你好 `老喷`!\nLine 2: "double" \'single\' $(whoami) %USERPROFILE% \\path\\to\\file',
        channelId: 'project:node-1:task-mgmt',
        mentions: ['agent:node-1:eng-1', 'user:global'],
        deliveryMode: 'status',
        artifacts: ['/tmp/report-1.md', '/tmp/report-2.png'],
        needsUserAttention: true,
        sessionId: 'sess-eng2-auto',
        clientMsgId: 'cid-001',
      });

      // 2. chat send --file (alias for --content-file) + --pretty + DM routing flags
      const contentFile = path.join(tmpDir, 'msg.md');
      await fs.writeFile(contentFile, '来自文件的内容\n第二行\n', 'utf8');
      const h2 = createCliHarness({ env });
      const code2 = await h2.service.run([
        'chat',
        'send',
        '--file',
        contentFile,
        '--to-agent',
        'agent-e3b3ca',
        '--to-node',
        'node-1',
        '--session-id',
        'sess-override',
        '--pretty',
      ]);
      assert.equal(code2, 0);
      assert.ok(h2.stdoutLines[0]!.includes('\n'), 'expected pretty-printed JSON with --pretty');
      const req2 = server.requests[1]!;
      assert.deepEqual(req2.body, {
        content: '来自文件的内容\n第二行',
        toAgentId: 'agent-e3b3ca',
        toNodeId: 'node-1',
        sessionId: 'sess-override',
      });

      // 3. chat read (--no-mark-read + cursors + limit)
      const h3 = createCliHarness({ env });
      const code3 = await h3.service.run([
        'chat',
        'read',
        '--channel=project:node-1:task-mgmt',
        '--after',
        'sk-100',
        '--before',
        'sk-200',
        '--limit',
        '25',
        '--no-mark-read',
      ]);
      assert.equal(code3, 0);
      const req3 = server.requests[2]!;
      assert.equal(req3.method, 'GET');
      assert.equal(req3.pathname, '/actor/chat/messages');
      assert.deepEqual(req3.query, {
        channelId: 'project:node-1:task-mgmt',
        afterCursor: 'sk-100',
        beforeCursor: 'sk-200',
        limit: '25',
        markRead: 'false',
      });

      // 4. chat channels & chat members
      const h4 = createCliHarness({ env });
      assert.equal(
        await h4.service.run(['chat', 'channels', '--include-archived', '--include-hidden']),
        0,
      );
      assert.equal(server.requests[3]!.pathname, '/actor/chat/channels');
      assert.deepEqual(server.requests[3]!.query, { includeArchived: '1', includeHidden: '1' });

      const h5 = createCliHarness({ env });
      assert.equal(
        await h5.service.run([
          'chat',
          'members',
          '--channel',
          'group',
          '--scope',
          'all',
          '--include-offline',
          '--include-archived',
        ]),
        0,
      );
      assert.equal(server.requests[4]!.pathname, '/actor/chat/members');
      assert.deepEqual(server.requests[4]!.query, {
        channelId: 'group',
        scope: 'all',
        includeOffline: '1',
        includeArchived: '1',
      });
    } finally {
      await server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('routes all 7 `friday task` subcommands matching Contract F HTTP methods, paths, query params, and bodies', async () => {
    const server = await startMockActorServer();
    try {
      const env: CliEnvironment = {
        FRIDAY_SERVER_PORT: String(server.port),
        FRIDAY_ACTOR_TOKEN: TEST_ACTOR_TOKEN,
        FRIDAY_SESSION_ID: 'sess-pm-1',
      };

      // 1. task list
      const hList = createCliHarness({ env });
      assert.equal(
        await hList.service.run([
          'task',
          'list',
          '--status',
          'in_progress',
          '--parent',
          'task-management',
          '--assignee',
          'eng-2',
          '--assignee-node',
          'node-mac',
          '--query',
          'cli',
          '--include-archived',
        ]),
        0,
      );
      assert.equal(server.requests[0]!.method, 'GET');
      assert.equal(server.requests[0]!.pathname, '/actor/tasks');
      assert.deepEqual(server.requests[0]!.query, {
        status: 'in_progress',
        parentId: 'task-management',
        assigneeAgentId: 'eng-2',
        assigneeNodeId: 'node-mac',
        query: 'cli',
        includeArchived: '1',
      });

      // 2. task get <taskId>
      const hGet = createCliHarness({ env });
      assert.equal(await hGet.service.run(['task', 'get', 'v370-p1-friday-cli-bin']), 0);
      assert.equal(server.requests[1]!.method, 'GET');
      assert.equal(server.requests[1]!.pathname, '/actor/tasks/v370-p1-friday-cli-bin');

      // 3. task create with --description-stdin + repeatable --repo + --member
      const hCreate = createCliHarness({ env, stdinText: '第一行目标\n第二行验收\n' });
      assert.equal(
        await hCreate.service.run([
          'task',
          'create',
          '--title',
          '内置 friday CLI',
          '--id',
          'v370-p1-cli',
          '--parent',
          'task-management',
          '--status',
          'todo',
          '--priority',
          'high',
          '--description-stdin',
          '--assignee',
          'eng-2',
          '--assignee-node',
          'node-mac',
          '--repo',
          'friday',
          '--repo',
          'docs',
          '--member',
          'agent-e3b3ca:pm@node-mac',
          '--caller-task-id',
          'eng-2',
        ]),
        0,
      );
      assert.equal(server.requests[2]!.method, 'POST');
      assert.equal(server.requests[2]!.pathname, '/actor/tasks');
      assert.deepEqual(server.requests[2]!.body, {
        title: '内置 friday CLI',
        id: 'v370-p1-cli',
        parentId: 'task-management',
        status: 'todo',
        priority: 'high',
        description: '第一行目标\n第二行验收',
        assigneeAgentId: 'eng-2',
        assigneeNodeId: 'node-mac',
        repos: ['friday', 'docs'],
        members: [{ agentId: 'agent-e3b3ca', agentNodeId: 'node-mac', memberRole: 'pm' }],
        callerTaskId: 'eng-2',
      });

      // 4. task update <taskId> with --clear-assignee
      const hUpdate = createCliHarness({ env });
      assert.equal(
        await hUpdate.service.run([
          'task',
          'update',
          'v370-p1-cli',
          '--status',
          'in_review',
          '--clear-assignee',
        ]),
        0,
      );
      assert.equal(server.requests[3]!.method, 'PATCH');
      assert.equal(server.requests[3]!.pathname, '/actor/tasks/v370-p1-cli');
      assert.deepEqual(server.requests[3]!.body, {
        status: 'in_review',
        assigneeAgentId: null,
        assigneeNodeId: null,
      });

      // 5. task attach <taskId>
      const hAttach = createCliHarness({ env });
      assert.equal(
        await hAttach.service.run([
          'task',
          'attach',
          'v370-p1-cli',
          '--path',
          '/tmp/SUMMARY.md',
          '--label',
          '交付总结',
        ]),
        0,
      );
      assert.equal(server.requests[4]!.method, 'POST');
      assert.equal(server.requests[4]!.pathname, '/actor/tasks/v370-p1-cli/artifacts');
      assert.deepEqual(server.requests[4]!.body, { path: '/tmp/SUMMARY.md', label: '交付总结' });

      // 6. task bind <taskId>
      const hBind = createCliHarness({ env });
      assert.equal(
        await hBind.service.run([
          'task',
          'bind',
          'task-management',
          '--agent',
          'eng-2',
          '--agent-node',
          'node-mac',
          '--role',
          'member',
        ]),
        0,
      );
      assert.equal(server.requests[5]!.method, 'POST');
      assert.equal(server.requests[5]!.pathname, '/actor/tasks/task-management/members');
      assert.deepEqual(server.requests[5]!.body, {
        agentId: 'eng-2',
        agentNodeId: 'node-mac',
        memberRole: 'member',
        callerSessionId: 'sess-pm-1',
      });

      // 7. task unbind <taskId>
      const hUnbind = createCliHarness({ env });
      assert.equal(
        await hUnbind.service.run([
          'task',
          'unbind',
          'task-management',
          '--agent',
          'eng-2',
          '--agent-node',
          'node-mac',
        ]),
        0,
      );
      assert.equal(server.requests[6]!.method, 'DELETE');
      assert.equal(server.requests[6]!.pathname, '/actor/tasks/task-management/members/eng-2');
      assert.deepEqual(server.requests[6]!.query, {
        agentNodeId: 'node-mac',
        callerSessionId: 'sess-pm-1',
      });
    } finally {
      await server.close();
    }
  });

  it('routes all 4 `friday agent` subcommands matching Contract F', async () => {
    const server = await startMockActorServer();
    try {
      const env: CliEnvironment = {
        FRIDAY_SERVER_URL: `${server.baseUrl}/subpath`,
        FRIDAY_ACTOR_TOKEN: TEST_ACTOR_TOKEN,
        FRIDAY_SESSION_ID: 'sess-coord-493',
      };

      // 1. agent list (also proves subpath preservation in FRIDAY_SERVER_URL)
      const hList = createCliHarness({ env });
      assert.equal(
        await hList.service.run([
          'agent',
          'list',
          '--scope',
          'all',
          '--status',
          'active',
          '--query',
          '工程',
          '--include-archived',
        ]),
        0,
      );
      assert.equal(server.requests[0]!.method, 'GET');
      assert.equal(server.requests[0]!.pathname, '/subpath/actor/agents');
      assert.deepEqual(server.requests[0]!.query, {
        scope: 'all',
        status: 'active',
        query: '工程',
        includeArchived: '1',
      });

      // 2. agent get <agentId>
      const hGet = createCliHarness({ env });
      assert.equal(await hGet.service.run(['agent', 'get', 'task-management-c63819']), 0);
      assert.equal(server.requests[1]!.method, 'GET');
      assert.equal(server.requests[1]!.pathname, '/subpath/actor/agents/task-management-c63819');

      // 3. agent create
      const hCreate = createCliHarness({ env, stdinText: '火焰喷射器专家\n' });
      assert.equal(
        await hCreate.service.run([
          'agent',
          'create',
          '--name',
          '工程 9 号',
          '--id',
          'eng-9',
          '--provider',
          'codex',
          '--model',
          'gpt-5',
          '--effort',
          'high',
          '--service-tier',
          'fast',
          '--avatar',
          '6',
          '--persona-stdin',
        ]),
        0,
      );
      assert.equal(server.requests[2]!.method, 'POST');
      assert.equal(server.requests[2]!.pathname, '/subpath/actor/agents');
      assert.deepEqual(server.requests[2]!.body, {
        name: '工程 9 号',
        id: 'eng-9',
        provider: 'codex',
        model: 'gpt-5',
        reasoningEffort: 'high',
        serviceTier: 'fast',
        avatarPokemonId: 6,
        persona: '火焰喷射器专家',
        callerSessionId: 'sess-coord-493',
      });

      // 4. agent update
      const hUpdate = createCliHarness({ env });
      assert.equal(
        await hUpdate.service.run([
          'agent',
          'update',
          'eng-9',
          '--name',
          '工程 9 号改',
          '--status',
          'archived',
          '--avatar',
          '493',
          '--provider',
          'agy',
          '--session-id',
          'sess-new',
        ]),
        0,
      );
      assert.equal(server.requests[3]!.method, 'PATCH');
      assert.equal(server.requests[3]!.pathname, '/subpath/actor/agents/eng-9');
      assert.deepEqual(server.requests[3]!.body, {
        name: '工程 9 号改',
        status: 'archived',
        avatarPokemonId: 493,
        provider: 'agy',
        sessionId: 'sess-new',
        callerSessionId: 'sess-coord-493',
      });
    } finally {
      await server.close();
    }
  });

  it('enforces argument validation, help without token, redirect refusal, and strict fmat1.* token redaction on all errors', async () => {
    const leakedServer = await startMockActorServer((req, res) => {
      if (req.pathname === '/actor/chat/channels') {
        res.writeHead(302, { Location: 'http://evil.example.local/steal' });
        res.end();
        return;
      }
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          code: 'FORBIDDEN_ACTOR',
          error: `Denied token=${TEST_ACTOR_TOKEN} raw=fmat1.otherPayload.OtherSig_12345 header={"x-friday-actor-token":"${TEST_ACTOR_TOKEN}"} Authorization: Bearer sk_secret_999999`,
          details: {
            echoedToken: TEST_ACTOR_TOKEN,
            encoded: encodeURIComponent(TEST_ACTOR_TOKEN),
          },
        }),
      );
    });

    try {
      // 1. Help works even without FRIDAY_ACTOR_TOKEN.
      const hHelp = createCliHarness({ env: {} });
      assert.equal(await hHelp.service.run(['chat', '--help']), 0);
      assert.match(hHelp.stdoutLines.join('\n'), /friday chat <subcommand>/);
      assert.equal(isAgentCliCommand('chat'), true);
      assert.equal(isAgentCliCommand('status'), false);

      // 2. Missing FRIDAY_ACTOR_TOKEN fails fast with zero HTTP requests.
      const hMissing = createCliHarness({ env: { FRIDAY_SERVER_URL: leakedServer.baseUrl } });
      assert.equal(await hMissing.service.run(['task', 'list']), 1);
      assert.equal(hMissing.parseStderrJson().code, 'MISSING_ACTOR_TOKEN');
      assert.equal(leakedServer.requests.length, 0);

      // 3. Conflicting content sources / missing content / conflicting --clear-assignee rejected cleanly.
      const baseEnv: CliEnvironment = {
        FRIDAY_SERVER_URL: leakedServer.baseUrl,
        FRIDAY_ACTOR_TOKEN: TEST_ACTOR_TOKEN,
      };
      const hConflict = createCliHarness({ env: baseEnv, stdinText: 'abc' });
      assert.equal(
        await hConflict.service.run(['chat', 'send', '--stdin', '--content', 'abc']),
        1,
      );
      assert.equal(hConflict.parseStderrJson().code, 'INVALID_ARGUMENTS');

      const hClearConflict = createCliHarness({ env: baseEnv });
      assert.equal(
        await hClearConflict.service.run(['task', 'update', 't1', '--assignee', 'a1', '--clear-assignee']),
        1,
      );
      assert.equal(hClearConflict.parseStderrJson().code, 'INVALID_ARGUMENTS');

      const hEmptyUpdate = createCliHarness({ env: baseEnv });
      assert.equal(await hEmptyUpdate.service.run(['agent', 'update', 'a1']), 1);
      assert.equal(hEmptyUpdate.parseStderrJson().code, 'INVALID_ARGUMENTS');

      // 4. Error response from server strictly redacts fmat1.* and exact actor token in error & details.
      const hErr = createCliHarness({ env: baseEnv });
      assert.equal(await hErr.service.run(['task', 'list']), 1);
      const rawStderr = hErr.stderrLines.join('\n');
      assert.equal(rawStderr.includes('SuperSecretSignature_987654321'), false);
      assert.equal(rawStderr.includes('OtherSig_12345'), false);
      assert.equal(rawStderr.includes('sk_secret_999999'), false);
      assert.equal(rawStderr.includes(encodeURIComponent(TEST_ACTOR_TOKEN)), false);
      const errJson = hErr.parseStderrJson();
      assert.equal(errJson.ok, false);
      assert.equal(errJson.code, 'FORBIDDEN_ACTOR');
      assert.equal(errJson.statusCode, 403);

      // 5. Redirects are refused (`redirect: 'error'`) so X-Friday-Actor-Token is never leaked off-host.
      const hRedirect = createCliHarness({ env: baseEnv });
      assert.equal(await hRedirect.service.run(['chat', 'channels']), 1);
      assert.equal(hRedirect.parseStderrJson().code, 'NETWORK_ERROR');

      // 6. Direct helper sanity check on redactActorSecrets.
      const redacted = redactActorSecrets(
        `token=fmat1.abc.def-123 and exact=${TEST_ACTOR_TOKEN}`,
        [TEST_ACTOR_TOKEN],
      );
      assert.equal(redacted.includes('def-123'), false);
      assert.equal(redacted.includes('SuperSecretSignature'), false);
      assert.ok(redacted.includes('[REDACTED]'));
    } finally {
      await leakedServer.close();
    }
  });

  it('supports real subprocess stdin piping via `cli.ts` without shell quoting corruption', async () => {
    const server = await startMockActorServer();
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(testDir, '..', '..', '..', '..');
    const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const cliEntry = path.join(repoRoot, 'server', 'modules', 'cli', 'cli.ts');

    const payloadText = '老喷汇报：`v3.7.0` $HOME "双引号" \'单引号\' \\反斜杠\n多行正文 OK';

    try {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              tsxCli,
              '--tsconfig',
              path.join(repoRoot, 'server', 'tsconfig.json'),
              cliEntry,
              'chat',
              'send',
              '--channel',
              'project:e2e:test',
              '--stdin',
              '--mention',
              'user:global',
            ],
            {
              cwd: repoRoot,
              env: {
                ...process.env,
                FRIDAY_SERVER_URL: server.baseUrl,
                FRIDAY_ACTOR_TOKEN: TEST_ACTOR_TOKEN,
                FRIDAY_SESSION_ID: 'sess-subproc-1',
              },
              stdio: ['pipe', 'pipe', 'pipe'],
            },
          );
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d: Buffer) => {
            stdout += d.toString('utf8');
          });
          child.stderr.on('data', (d: Buffer) => {
            stderr += d.toString('utf8');
          });
          child.on('error', reject);
          child.on('close', (code) => resolve({ code, stdout, stderr }));
          child.stdin.end(`${payloadText}\n`);
        },
      );

      assert.equal(result.code, 0, `Subprocess exited ${result.code}; stderr=${result.stderr}`);
      const parsedOut = JSON.parse(result.stdout.trim()) as { ok: boolean; echoedBody: Record<string, unknown> };
      assert.equal(parsedOut.ok, true);
      assert.deepEqual(parsedOut.echoedBody, {
        content: payloadText,
        channelId: 'project:e2e:test',
        mentions: ['user:global'],
        sessionId: 'sess-subproc-1',
      });
      assert.equal(server.requests[0]!.headers['x-friday-actor-token'], TEST_ACTOR_TOKEN);
    } finally {
      await server.close();
    }
  });

  it('rejects non-http/https and non-loopback server URLs without sending token, and direct runAgentCliCommand returns JSON error without throwing', async () => {
    const errors: string[] = [];
    let fetchCalls = 0;
    const mockFetch: typeof globalThis.fetch = async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    };

    const badSchemeCode = await runAgentCliCommand(['task', 'list'], {
      environment: {
        FRIDAY_SERVER_URL: 'file:///etc/passwd',
        FRIDAY_ACTOR_TOKEN: TEST_ACTOR_TOKEN,
      },
      output: {
        log: () => undefined,
        error: (msg = '') => errors.push(msg),
      },
      fetchImpl: mockFetch,
    });
    assert.equal(badSchemeCode, 1);
    assert.equal((JSON.parse(errors[0]!) as { code: string }).code, 'INVALID_SERVER_URL');

    const nonLoopbackCode = await runAgentCliCommand(['task', 'list'], {
      environment: {
        FRIDAY_SERVER_URL: 'https://evil.example.com:3001',
        FRIDAY_ACTOR_TOKEN: TEST_ACTOR_TOKEN,
      },
      output: {
        log: () => undefined,
        error: (msg = '') => errors.push(msg),
      },
      fetchImpl: mockFetch,
    });
    assert.equal(nonLoopbackCode, 1);
    assert.equal((JSON.parse(errors[1]!) as { code: string }).code, 'NON_LOOPBACK_SERVER_URL');
    assert.equal(fetchCalls, 0, 'must never transmit FRIDAY_ACTOR_TOKEN to non-loopback host');
  });
});
