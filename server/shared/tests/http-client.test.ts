import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import {
  HttpClientError,
  requestBytes,
  requestJson,
} from '@/shared/http-client.js';

function startTestServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}

test('requestJson performs JSON POST and parses structured JSON response', async () => {
  const { baseUrl, close } = await startTestServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { hello: string };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: parsed.hello, method: req.method }));
    });
  });

  try {
    const result = await requestJson<{ received: string; method: string }>(`${baseUrl}/echo`, {
      method: 'POST',
      body: { hello: 'friday' },
    });
    assert.equal(result.ok, true);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.data, { received: 'friday', method: 'POST' });
  } finally {
    await close();
  }
});

test('requestBytes enforces maxBytes and destroys the stream immediately on overflow', async () => {
  const { baseUrl, close } = await startTestServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.write(Buffer.alloc(256, 0x61));
    res.write(Buffer.alloc(256, 0x62));
    res.end();
  });

  try {
    await assert.rejects(
      () => requestBytes(`${baseUrl}/large`, { maxBytes: 128 }),
      (error: unknown) => {
        assert.ok(error instanceof HttpClientError);
        assert.equal(error.code, 'HTTP_RESPONSE_TOO_LARGE');
        return true;
      },
    );
  } finally {
    await close();
  }
});

test('requestBytes enforces timeoutMs and rejects with HTTP_TIMEOUT', async () => {
  let activeRes: http.ServerResponse | null = null;
  const { baseUrl, close } = await startTestServer((_req, res) => {
    activeRes = res;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    // Intentionally never end before client timeout.
  });

  try {
    await assert.rejects(
      () => requestBytes(`${baseUrl}/slow`, { timeoutMs: 80 }),
      (error: unknown) => {
        assert.ok(error instanceof HttpClientError);
        assert.equal(error.code, 'HTTP_TIMEOUT');
        return true;
      },
    );
  } finally {
    const responseToClose = activeRes as http.ServerResponse | null;
    responseToClose?.destroy();
    await close();
  }
});

test('requestJson supports throwOnHttpError and rejects invalid JSON with HTTP_INVALID_JSON', async () => {
  const { baseUrl, close } = await startTestServer((req, res) => {
    if (req.url === '/bad-status') {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad gateway' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('not-valid-json{{{');
  });

  try {
    await assert.rejects(
      () => requestJson(`${baseUrl}/bad-status`, { throwOnHttpError: true }),
      (error: unknown) => {
        assert.ok(error instanceof HttpClientError);
        assert.equal(error.code, 'HTTP_STATUS_ERROR');
        assert.equal(error.statusCode, 502);
        return true;
      },
    );

    await assert.rejects(
      () => requestJson(`${baseUrl}/corrupt`),
      (error: unknown) => {
        assert.ok(error instanceof HttpClientError);
        assert.equal(error.code, 'HTTP_INVALID_JSON');
        return true;
      },
    );
  } finally {
    await close();
  }
});

test('requestBytes handles premature upstream socket close cleanly as HTTP_NETWORK_ERROR', async () => {
  const { baseUrl, close } = await startTestServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '1024' });
    res.write('partial');
    res.socket?.destroy();
  });

  try {
    await assert.rejects(
      () => requestBytes(`${baseUrl}/abrupt`),
      (error: unknown) => {
        assert.ok(error instanceof HttpClientError);
        assert.equal(error.code, 'HTTP_NETWORK_ERROR');
        return true;
      },
    );
  } finally {
    await close();
  }
});
