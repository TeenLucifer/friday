import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fsPromises } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import assetsRoutes from '@/modules/assets/assets.routes.js';

async function withAssetsServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use('/api/assets', assetsRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as AddressInfo).port;
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

test('B37 POST /api/assets/images rejects 0-byte PNG with 400 and cleans up empty disk files while accepting valid PNGs', async () => {
  const isolatedDataDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'friday-assets-b37-'));
  const prevFridayDataDir = process.env.FRIDAY_DATA_DIR;
  process.env.FRIDAY_DATA_DIR = isolatedDataDir;

  try {
    await withAssetsServer(async (baseUrl) => {
      // 1. 0-byte empty PNG must be rejected with 400 and leave zero files on disk.
      const emptyForm = new FormData();
      emptyForm.append('images', new Blob([], { type: 'image/png' }), 'empty.png');
      const emptyRes = await fetch(`${baseUrl}/api/assets/images`, {
        method: 'POST',
        body: emptyForm,
      });
      assert.equal(emptyRes.status, 400);
      const emptyBody = await emptyRes.json() as { code?: string; error?: string };
      assert.equal(emptyBody.code, 'UPLOAD_EMPTY_FILE');
      assert.match(emptyBody.error ?? '', /empty|0 bytes/i);

      const assetsDir = path.join(isolatedDataDir, 'assets');
      const afterEmptyEntries = await fsPromises.readdir(assetsDir);
      assert.deepEqual(afterEmptyEntries, []);

      // 2. Non-empty PNG succeeds with 200 and persists one file.
      const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const validForm = new FormData();
      validForm.append('images', new Blob([validPng], { type: 'image/png' }), 'ok.png');
      const validRes = await fetch(`${baseUrl}/api/assets/images`, {
        method: 'POST',
        body: validForm,
      });
      assert.equal(validRes.status, 200);
      const validBody = await validRes.json() as { images: Array<{ name: string; size: number; path: string }> };
      assert.equal(validBody.images.length, 1);
      assert.equal(validBody.images[0]?.name, 'ok.png');
      assert.equal(validBody.images[0]?.size, validPng.length);
      const afterValidEntries = await fsPromises.readdir(assetsDir);
      assert.equal(afterValidEntries.length, 1);

      // 3. B40-F1: 6MB Retina screenshot PNG succeeds (exceeds legacy 5MB limit, within 15MB cap).
      const sixMbPng = new Uint8Array(6 * 1024 * 1024);
      sixMbPng.set(validPng, 0);
      const sixMbForm = new FormData();
      sixMbForm.append('images', new Blob([sixMbPng], { type: 'image/png' }), 'retina-6mb.png');
      const sixMbRes = await fetch(`${baseUrl}/api/assets/images`, {
        method: 'POST',
        body: sixMbForm,
      });
      assert.equal(sixMbRes.status, 200);
      const sixMbBody = await sixMbRes.json() as { images: Array<{ name: string; size: number }> };
      assert.equal(sixMbBody.images.length, 1);
      assert.equal(sixMbBody.images[0]?.size, sixMbPng.length);

      // 4. B40-F1: >15MB PNG is rejected with 413 LIMIT_FILE_SIZE.
      const oversizedPng = new Uint8Array(15 * 1024 * 1024 + 1);
      oversizedPng.set(validPng, 0);
      const oversizedForm = new FormData();
      oversizedForm.append('images', new Blob([oversizedPng], { type: 'image/png' }), 'too-large-15mb.png');
      const oversizedRes = await fetch(`${baseUrl}/api/assets/images`, {
        method: 'POST',
        body: oversizedForm,
      });
      assert.equal(oversizedRes.status, 413);
      const oversizedBody = await oversizedRes.json() as { code?: string };
      assert.equal(oversizedBody.code, 'LIMIT_FILE_SIZE');

      // 5. B40-F3: octet-stream PNG upload is accepted with canonical image/png MIME,
      //    while disallowed extensions (.sh/.exe) with octet-stream remain rejected with 400.
      const octetPngForm = new FormData();
      octetPngForm.append('images', new Blob([validPng], { type: 'application/octet-stream' }), 'clip-no-mime.png');
      const octetPngRes = await fetch(`${baseUrl}/api/assets/images`, {
        method: 'POST',
        body: octetPngForm,
      });
      assert.equal(octetPngRes.status, 200);
      const octetPngBody = await octetPngRes.json() as { images: Array<{ name: string; mimeType: string }> };
      assert.equal(octetPngBody.images.length, 1);
      assert.equal(octetPngBody.images[0]?.name, 'clip-no-mime.png');
      assert.equal(octetPngBody.images[0]?.mimeType, 'image/png');

      for (const badName of ['evil.sh', 'payload.exe', 'notes.txt']) {
        const badForm = new FormData();
        badForm.append('images', new Blob([new Uint8Array([1, 2, 3])], { type: 'application/octet-stream' }), badName);
        const badRes = await fetch(`${baseUrl}/api/assets/images`, {
          method: 'POST',
          body: badForm,
        });
        assert.equal(badRes.status, 400, `Expected 400 for ${badName}`);
        const badBody = await badRes.json() as { code?: string };
        assert.equal(badBody.code, 'UPLOAD_INVALID_TYPE');
      }
    });
  } finally {
    if (prevFridayDataDir === undefined) {
      delete process.env.FRIDAY_DATA_DIR;
    } else {
      process.env.FRIDAY_DATA_DIR = prevFridayDataDir;
    }
    await fsPromises.rm(isolatedDataDir, { recursive: true, force: true });
  }
});
