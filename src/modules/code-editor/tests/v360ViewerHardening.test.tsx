import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileReadOnlyViewer } from '@/modules/code-editor';
import {
  clearReadOnlyViewerProjectCache,
  createBoundedImagePreviewBlob,
  extractFileSnapshotMeta,
  FILE_CHANGED_DURING_READ_CODE,
  FILE_CHANGED_DURING_READ_MESSAGE,
  FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
  FILE_OUTSIDE_ALLOWED_ROOTS_MESSAGE,
  inspectImageBinaryDimensions,
  readChunkedTextWithGuard,
  releaseCanvasGpuMemory,
  validateImagePreviewLimits,
} from '@/modules/code-editor/utils/fileReader';
import { api } from '@/shared/api';

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));

function makePngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(24));
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // Chunk length (13) + 'IHDR'
  buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

function makeJpegSof0Header(width: number, height: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x0b, // length 11
    0x08, // precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

function makeGifHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(10));
  buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
  buf[6] = width & 0xff;
  buf[7] = (width >> 8) & 0xff;
  buf[8] = height & 0xff;
  buf[9] = (height >> 8) & 0xff;
  return buf;
}

const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;

describe('v3.6.0 FileReadOnlyViewer 403 FILE_OUTSIDE_ALLOWED_ROOTS, image/Canvas guard, and chunked anti-tearing', () => {
  beforeEach(() => {
    clearReadOnlyViewerProjectCache();
    URL.createObjectURL = vi.fn(() => 'blob:http://127.0.0.1:3001/guarded-preview');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it('distinguishes 403 FILE_OUTSIDE_ALLOWED_ROOTS from corrupted media in both image and text views', async () => {
    vi.spyOn(api, 'readFileBlob').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
            message: 'Path outside allowed roots',
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const { rerender } = render(
      <FileReadOnlyViewer
        file={{ name: 'secret.png', path: '/etc/external/secret.png', projectName: 'wb-1' }}
      />,
    );

    const mediaErr = await screen.findByTestId('file-viewer-error');
    expect(mediaErr.getAttribute('data-error-kind')).toBe('outside_allowed_roots');
    expect(mediaErr.getAttribute('data-error-code')).toBe(FILE_OUTSIDE_ALLOWED_ROOTS_CODE);
    expect(mediaErr.textContent).toContain(FILE_OUTSIDE_ALLOWED_ROOTS_MESSAGE);
    expect(mediaErr.textContent).not.toContain('无法预览该媒体文件');

    // Text file 403 FILE_OUTSIDE_ALLOWED_ROOTS (top-level code format) shows the exact same message.
    vi.spyOn(api, 'readFile').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ code: FILE_OUTSIDE_ALLOWED_ROOTS_CODE, error: 'Forbidden root' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    rerender(
      <FileReadOnlyViewer
        file={{ name: 'notes.md', path: '/etc/external/notes.md', projectName: 'wb-1' }}
      />,
    );
    await waitFor(() => {
      const textErr = screen.getByTestId('file-viewer-error');
      expect(textErr.getAttribute('data-error-kind')).toBe('outside_allowed_roots');
      expect(textErr.textContent).toContain(FILE_OUTSIDE_ALLOWED_ROOTS_MESSAGE);
    });

    // Truly corrupted image triggers <img> onError -> distinct `corrupted_media` classification!
    vi.spyOn(api, 'readFileBlob').mockResolvedValueOnce(
      new Response(makePngHeader(120, 80), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      }),
    );
    rerender(
      <FileReadOnlyViewer
        file={{ name: 'broken.png', path: '/Users/dev/workbench/broken.png', projectName: 'wb-1' }}
      />,
    );
    const img = await screen.findByRole('img', { name: 'broken.png' });
    fireEvent.error(img);
    const corruptErr = await screen.findByTestId('file-viewer-error');
    expect(corruptErr.getAttribute('data-error-kind')).toBe('corrupted_media');
    expect(corruptErr.textContent).toContain('图片文件已损坏');
    expect(corruptErr.textContent).not.toContain(FILE_OUTSIDE_ALLOWED_ROOTS_MESSAGE);
  });

  it('inspects raster dimensions pre-decode, blocks decompression bombs, and releases Canvas GPU memory in finally', async () => {
    expect(inspectImageBinaryDimensions(makePngHeader(1920, 1080))).toEqual({
      width: 1920,
      height: 1080,
      format: 'png',
    });
    expect(inspectImageBinaryDimensions(makeJpegSof0Header(4032, 3024))).toEqual({
      width: 4032,
      height: 3024,
      format: 'jpeg',
    });
    expect(inspectImageBinaryDimensions(makeGifHeader(640, 480))).toEqual({
      width: 640,
      height: 480,
      format: 'gif',
    });

    // Decompression bomb: 24-byte PNG claiming 8000 x 6000 (48 MP > 32 MP cap) is blocked pre-decode!
    const hugePixelsPng = makePngHeader(8000, 6000);
    const limitResult = validateImagePreviewLimits(hugePixelsPng);
    expect(limitResult.ok).toBe(false);
    if (!limitResult.ok) {
      expect(limitResult.reason).toBe('pixels_too_large');
    }

    vi.spyOn(api, 'readFileBlob').mockResolvedValueOnce(
      new Response(hugePixelsPng, { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );
    render(
      <FileReadOnlyViewer
        file={{ name: 'bomb.png', path: '/Users/dev/workbench/bomb.png', projectName: 'wb-1' }}
      />,
    );

    const errBox = await screen.findByTestId('file-viewer-error');
    expect(errBox.getAttribute('data-error-kind')).toBe('image_too_large');
    expect(errBox.textContent).toContain('8000 × 6000');
    expect(screen.getByTestId('file-viewer-error-download-btn')).toBeTruthy();
    expect(URL.createObjectURL).not.toHaveBeenCalled();

    // Large-but-allowed image downscales on temporary Canvas and ALWAYS collapses canvas to 0x0 + closes ImageBitmap.
    let bitmapClosed = false;
    let clearRectCalled = false;
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: vi.fn(),
        clearRect: () => {
          clearRectCalled = true;
        },
      }),
      toBlob: (cb: (b: Blob | null) => void) => cb(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })),
    } as unknown as HTMLCanvasElement;

    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({
        width: 4000,
        height: 3000,
        close: () => {
          bitmapClosed = true;
        },
      })),
    );

    const downscaled = await createBoundedImagePreviewBlob(
      new Blob([makePngHeader(4000, 3000)], { type: 'image/png' }),
      { width: 4000, height: 3000, format: 'png' },
      { createCanvas: () => fakeCanvas },
    );

    expect(downscaled.downscaled).toBe(true);
    expect(bitmapClosed).toBe(true);
    expect(clearRectCalled).toBe(true);
    expect(fakeCanvas.width).toBe(0);
    expect(fakeCanvas.height).toBe(0);

    // Direct releaseCanvasGpuMemory helper resets non-zero dimensions cleanly.
    fakeCanvas.width = 512;
    fakeCanvas.height = 512;
    releaseCanvasGpuMemory(fakeCanvas);
    expect(fakeCanvas.width).toBe(0);
    expect(fakeCanvas.height).toBe(0);
  });

  it('aborts chunked 206 media reads and chunked text reads when mtime or size drifts mid-read', async () => {
    const fullPng = makePngHeader(640, 480);
    const part1 = fullPng.slice(0, 12);
    const part2 = fullPng.slice(12);

    // 1. Consistent chunks succeed and stitch into a valid image preview.
    let callIdx = 0;
    vi.spyOn(api, 'readFileBlob').mockImplementation(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Response(part1, {
          status: 206,
          headers: {
            'Content-Type': 'image/png',
            'Content-Range': `bytes 0-11/${fullPng.byteLength}`,
            'X-File-Mtime-Ms': '1700000001000',
          },
        });
      }
      return new Response(part2, {
        status: 206,
        headers: {
          'Content-Type': 'image/png',
          'Content-Range': `bytes 12-23/${fullPng.byteLength}`,
          'X-File-Mtime-Ms': '1700000001000',
        },
      });
    });

    const { rerender } = render(
      <FileReadOnlyViewer
        file={{ name: 'chunked-ok.png', path: '/Users/dev/workbench/chunked-ok.png', projectName: 'wb-1' }}
      />,
    );
    expect(await screen.findByRole('img', { name: 'chunked-ok.png' })).toBeTruthy();

    // 2. Drifted mtime on chunk 2 aborts cleanly to prevent torn dirty reads!
    let dirtyCall = 0;
    vi.spyOn(api, 'readFileBlob').mockImplementation(async () => {
      dirtyCall += 1;
      if (dirtyCall === 1) {
        return new Response(part1, {
          status: 206,
          headers: {
            'Content-Type': 'image/png',
            'Content-Range': `bytes 0-11/${fullPng.byteLength}`,
            'X-File-Mtime-Ms': '1700000001000',
          },
        });
      }
      return new Response(part2, {
        status: 206,
        headers: {
          'Content-Type': 'image/png',
          'Content-Range': `bytes 12-23/${fullPng.byteLength}`,
          'X-File-Mtime-Ms': '1700000009999',
        },
      });
    });

    rerender(
      <FileReadOnlyViewer
        file={{ name: 'chunked-dirty.png', path: '/Users/dev/workbench/chunked-dirty.png', projectName: 'wb-1' }}
      />,
    );
    const tornErr = await screen.findByTestId('file-viewer-error');
    expect(tornErr.getAttribute('data-error-kind')).toBe('file_changed');
    expect(tornErr.getAttribute('data-error-code')).toBe(FILE_CHANGED_DURING_READ_CODE);
    expect(tornErr.textContent).toContain(FILE_CHANGED_DURING_READ_MESSAGE);

    // 3. Chunked text read guard catches size drift mid-read.
    const dirtyTextRes = await readChunkedTextWithGuard({
      fetchChunk: async (offset) =>
        offset === 0
          ? { content: 'hello ', fileRev: '1000-12', nextOffset: 6, eof: false }
          : { content: 'changed!', fileRev: '1000-14', nextOffset: 14, eof: true },
    });
    expect(dirtyTextRes.ok).toBe(false);
    if (!dirtyTextRes.ok) {
      expect(dirtyTextRes.error.kind).toBe('file_changed');
      expect(dirtyTextRes.error.code).toBe(FILE_CHANGED_DURING_READ_CODE);
    }
  });

  it('ignores JSON envelope Content-Length when validating text fileRev while still catching explicit X-File-Size drift', async () => {
    const jsonBody = JSON.stringify({
      content: 'hello',
      path: '/Users/dev/workbench/demo.ts',
      fileRev: '1700000000000-5',
    });
    // Express `res.json` sends JSON body byte length (>> 5) in Content-Length alongside application/json.
    vi.spyOn(api, 'readFile').mockResolvedValueOnce(
      new Response(jsonBody, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(jsonBody.length),
        },
      }),
    );

    const { rerender } = render(
      <FileReadOnlyViewer
        file={{ name: 'demo.ts', path: '/Users/dev/workbench/demo.ts', projectName: 'wb-1' }}
      />,
    );

    const codeBody = await screen.findByTestId('file-viewer-code-body');
    expect(codeBody.textContent).toContain('hello');
    expect(screen.queryByTestId('file-viewer-error')).toBeNull();

    // Compressed Content-Encoding must also never treat compressed wire Content-Length as raw file size.
    const gzipMeta = extractFileSnapshotMeta({
      'Content-Type': 'text/plain',
      'Content-Encoding': 'gzip',
      'Content-Length': '42',
    });
    expect(gzipMeta.size).toBeNull();

    // Genuine X-File-Size drift against body fileRev MUST still abort with FILE_CHANGED_DURING_READ.
    vi.spyOn(api, 'readFile').mockResolvedValueOnce(
      new Response(jsonBody, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(jsonBody.length),
          'X-File-Size': '99',
        },
      }),
    );

    rerender(
      <FileReadOnlyViewer
        file={{ name: 'drifted.ts', path: '/Users/dev/workbench/drifted.ts', projectName: 'wb-1' }}
      />,
    );
    const driftErr = await screen.findByTestId('file-viewer-error');
    expect(driftErr.getAttribute('data-error-kind')).toBe('file_changed');
    expect(driftErr.getAttribute('data-error-code')).toBe(FILE_CHANGED_DURING_READ_CODE);
  });
});
