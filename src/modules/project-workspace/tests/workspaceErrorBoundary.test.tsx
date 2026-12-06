import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import WorkspaceErrorBoundary, { isChunkLoadError } from '@/modules/project-workspace/WorkspaceErrorBoundary';

afterEach(() => {
  cleanup();
});

function Thrower({ error }: { error: Error }): never {
  throw error;
}

test('isChunkLoadError identifies stale dynamic import errors and ignores normal errors', () => {
  expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:3001/assets/ImagePreview-old.js'))).toBe(true);
  expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
  expect(isChunkLoadError(new Error('Loading chunk 42 failed'))).toBe(true);
  const named = new Error('stale');
  named.name = 'ChunkLoadError';
  expect(isChunkLoadError(named)).toBe(true);

  expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
  expect(isChunkLoadError(null)).toBe(false);
});

test('WorkspaceErrorBoundary shows Chinese refresh prompt instead of chat-interface error for stale chunk failures', () => {
  const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const onReload = vi.fn();

  try {
    render(
      <WorkspaceErrorBoundary showDetails onReload={onReload}>
        <Thrower error={new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:3001/assets/ImagePreview-DtVAz_pN.js')} />
      </WorkspaceErrorBoundary>,
    );

    expect(screen.getByText('前端版本已更新，请刷新页面')).toBeTruthy();
    expect(screen.queryByText(/loading the chat interface/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '立即刷新' }));
    expect(onReload).toHaveBeenCalledOnce();
  } finally {
    consoleSpy.mockRestore();
  }
});

test('WorkspaceErrorBoundary preserves standard fallback for regular runtime errors', () => {
  const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  try {
    render(
      <WorkspaceErrorBoundary showDetails>
        <Thrower error={new Error('Regular crash')} />
      </WorkspaceErrorBoundary>,
    );

    expect(screen.getByRole('button', { name: 'Try Again' })).toBeTruthy();
    expect(screen.queryByText('前端版本已更新，请刷新页面')).toBeNull();
  } finally {
    consoleSpy.mockRestore();
  }
});
