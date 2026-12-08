import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { requestJson } from '@/shared/http-client.js';
import {
  createMcpAuthMiddleware,
  createStatelessMcpHttpRouter,
} from '@/shared/mcp-http.js';

function startExpressApp(
  app: express.Express,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}

function createDemoMcpServer(): McpServer {
  const server = new McpServer(
    { name: 'friday-test-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    'ping_echo',
    {
      title: 'Ping Echo',
      description: 'Echoes input text.',
      inputSchema: {
        message: z.string(),
      },
    },
    async ({ message }) => ({
      content: [{ type: 'text', text: `pong:${message}` }],
    }),
  );

  return server;
}

test('createStatelessMcpHttpRouter enforces auth, serves tools/call over POST, and returns 405 on GET/DELETE', async () => {
  const app = express();
  const authMiddleware = createMcpAuthMiddleware(
    (req) => req.headers.authorization === 'Bearer test-secret',
  );

  app.use(
    '/mcp/demo',
    createStatelessMcpHttpRouter({
      name: 'Demo',
      endpointPath: '/mcp/demo',
      createServer: createDemoMcpServer,
      authMiddleware,
    }),
  );

  const { baseUrl, close } = await startExpressApp(app);

  try {
    // 1. Unauthorized request is rejected with 401 JSON-RPC error.
    const unauthRes = await requestJson<{ error: { code: number } }>(`${baseUrl}/mcp/demo`, {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    assert.equal(unauthRes.statusCode, 401);
    assert.equal(unauthRes.data.error.code, -32001);

    // 2. GET and DELETE return 405 Method Not Allowed.
    const getRes = await requestJson<{ error: { code: number; message: string } }>(
      `${baseUrl}/mcp/demo`,
      {
        method: 'GET',
        headers: { Authorization: 'Bearer test-secret' },
      },
    );
    assert.equal(getRes.statusCode, 405);
    assert.equal(getRes.data.error.code, -32000);
    assert.match(getRes.data.error.message, /\/mcp\/demo/);

    const delRes = await requestJson<{ error: { code: number } }>(`${baseUrl}/mcp/demo`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test-secret' },
    });
    assert.equal(delRes.statusCode, 405);
    assert.equal(delRes.data.error.code, -32000);

    // 3. Authorized POST executes tools/call through StreamableHTTPServerTransport.
    const callRes = await requestJson<{
      result: { content: Array<{ type: string; text: string }> };
    }>(`${baseUrl}/mcp/demo`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret',
        Accept: 'application/json, text/event-stream',
      },
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ping_echo',
          arguments: { message: 'hello-mcp' },
        },
      },
    });
    assert.equal(callRes.statusCode, 200);
    assert.equal(callRes.data.result.content[0].text, 'pong:hello-mcp');
  } finally {
    await close();
  }
});

test('createStatelessMcpHttpRouter returns JSON-RPC 500 error when createServer throws', async () => {
  const loggedErrors: unknown[] = [];
  const app = express();
  app.use(
    '/mcp/broken',
    createStatelessMcpHttpRouter({
      name: 'Broken',
      endpointPath: '/mcp/broken',
      createServer: () => {
        throw new Error('simulated factory failure');
      },
      onError: (err) => loggedErrors.push(err),
    }),
  );

  const { baseUrl, close } = await startExpressApp(app);

  try {
    const res = await requestJson<{ error: { code: number; message: string } }>(
      `${baseUrl}/mcp/broken`,
      {
        method: 'POST',
        headers: { Accept: 'application/json, text/event-stream' },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      },
    );
    assert.equal(res.statusCode, 500);
    assert.equal(res.data.error.code, -32603);
    assert.equal(loggedErrors.length, 1);
  } finally {
    await close();
  }
});
