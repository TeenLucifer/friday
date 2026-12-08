import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { FeishuBridgeStatusResponse, FeishuBridgeTestResponse } from '@/shared/types';

const feishuMocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  updateConfig: vi.fn(),
  testConnection: vi.fn(),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const actualApi = actual.api as Record<string, unknown>;
  const actualIm = actualApi.im as { feishu: Record<string, unknown> };
  return {
    ...actual,
    api: {
      ...actualApi,
      im: {
        feishu: {
          ...actualIm.feishu,
          getStatus: (...args: unknown[]) => feishuMocks.getStatus(...args),
          updateConfig: (...args: unknown[]) => feishuMocks.updateConfig(...args),
          testConnection: (...args: unknown[]) => feishuMocks.testConnection(...args),
        },
      },
    },
  };
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const INITIAL_STATUS: FeishuBridgeStatusResponse = {
  ok: true,
  config: {
    enabled: false,
    mode: 'sdk',
    appId: 'cli_initial',
    hasAppSecret: true,
    ownerOpenId: 'ou_owner',
    ownerName: '黄皮耗子',
    defaultSyncMode: 'important',
    p2pTargetChannelId: 'group',
  },
  runtime: { state: 'disabled' },
  bindings: [
    {
      id: 1,
      fridayChannelId: 'group',
      fridayChannelTitle: '总工作群',
      platform: 'feishu',
      externalChatId: 'oc_1',
      externalChatName: '测试群',
      syncMode: 'all',
      enabled: true,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    },
  ],
};

beforeEach(() => {
  feishuMocks.getStatus.mockReset();
  feishuMocks.updateConfig.mockReset();
  feishuMocks.testConnection.mockReset();
  feishuMocks.getStatus.mockResolvedValue(jsonResponse(INITIAL_STATUS));
});

afterEach(() => {
  cleanup();
});

const { ImBridgeProvider, useImBridge } = await import('@/modules/im-bridge/ImBridgeContext');

test('ImBridgeContext.updateConfig returns merged status (never null under React 18 batching) and testConnection returns failure object on HTTP error', async () => {
  const box: { ctx: ReturnType<typeof useImBridge> | null } = { ctx: null };

  function Probe({ onValue }: { onValue: (val: ReturnType<typeof useImBridge>) => void }) {
    const val = useImBridge();
    useEffect(() => {
      onValue(val);
    });
    return null;
  }

  render(
    <ImBridgeProvider>
      <Probe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </ImBridgeProvider>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.status?.config.appId, 'cli_initial');
    assert.equal(box.ctx?.status?.bindings.length, 1);
  });

  // 1. updateConfig must synchronously compute and return the merged status object (preserving existing bindings).
  feishuMocks.updateConfig.mockResolvedValueOnce(
    jsonResponse({
      ok: true,
      config: {
        ...INITIAL_STATUS.config,
        enabled: true,
        appId: 'cli_updated',
      },
      runtime: { state: 'connected' },
    }),
  );

  const updatedBox: { value: FeishuBridgeStatusResponse | null } = { value: null };
  await act(async () => {
    updatedBox.value = await box.ctx!.updateConfig({ enabled: true, appId: 'cli_updated' });
  });

  const updatedResult = updatedBox.value;
  assert.ok(updatedResult !== null, 'updateConfig must not return null under React 18 batching');
  assert.equal(updatedResult.config.enabled, true);
  assert.equal(updatedResult.config.appId, 'cli_updated');
  assert.equal(updatedResult.runtime.state, 'connected');
  assert.equal(updatedResult.bindings.length, 1);

  // 2. testConnection must catch ApiRequestError thrown by readApiJson on non-2xx HTTP responses and return { ok: false, reachable: false, error }.
  feishuMocks.testConnection.mockResolvedValueOnce(
    jsonResponse({ ok: false, error: '飞书凭证校验失败' }, 502),
  );

  const testBox: { value: FeishuBridgeTestResponse | null } = { value: null };
  await act(async () => {
    testBox.value = await box.ctx!.testConnection({ appId: 'cli_bad' });
  });

  assert.deepEqual(testBox.value, {
    ok: false,
    reachable: false,
    error: '飞书凭证校验失败',
  });
});
