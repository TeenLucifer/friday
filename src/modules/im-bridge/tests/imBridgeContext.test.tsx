import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { createApi } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { FeishuBridgeStatusResponse, FeishuBridgeTestResponse } from '@/shared/types';

const feishuMocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  updateConfig: vi.fn(),
  testConnection: vi.fn(),
  resetOwner: vi.fn(),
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
          resetOwner: (...args: unknown[]) => feishuMocks.resetOwner(...args),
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
    platform: 'feishu',
    enabled: false,
    mode: 'sdk',
    appId: 'cli_initial',
    hasAppSecret: true,
    appSecretMasked: '****1234',
    ownerOpenId: 'ou_owner',
    ownerName: '黄皮耗子',
    p2pChatId: 'oc_p2p_1',
    updatedAt: '2026-12-12T00:00:00.000Z',
  },
  coordinator: {
    agentId: 'friday-high',
    name: '阿尔宙斯',
    avatarPokemonId: 493,
    dmChannelId: 'dm:agent:node-mac:friday-high__user:global',
  },
  runtime: {
    status: 'disabled',
    mode: 'sdk',
    botName: null,
    botOpenId: null,
    connectedAt: null,
    lastError: null,
    lastEventAt: null,
  },
};

beforeEach(() => {
  setCurrentSelfPeerId('node-mac');
  feishuMocks.getStatus.mockReset();
  feishuMocks.updateConfig.mockReset();
  feishuMocks.testConnection.mockReset();
  feishuMocks.resetOwner.mockReset();
  feishuMocks.getStatus.mockResolvedValue(jsonResponse(INITIAL_STATUS));
});

afterEach(() => {
  setCurrentSelfPeerId('');
  cleanup();
});

const { ImBridgeProvider, useImBridge } = await import('@/modules/im-bridge/ImBridgeContext');

test('createApi.im.feishu routes local vs remote proxy URLs and removes all deprecated group-binding methods', async () => {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const fakeFetch = vi.fn(async (url: string, options?: { method?: string; body?: unknown }) => {
    calls.push({ url, method: options?.method ?? 'GET', body: options?.body });
    return jsonResponse({ ok: true });
  });

  const testApi = createApi(fakeFetch);
  const feishu = testApi.im.feishu as Record<string, unknown>;

  // Deprecated group-binding endpoints must be completely removed.
  for (const deprecated of [
    'listChats',
    'createBinding',
    'updateBinding',
    'deleteBinding',
    'syncChannel',
    'syncAllProjects',
  ]) {
    assert.equal(deprecated in feishu, false, `Expected ${deprecated} to be removed`);
  }

  // Local calls (omitted nodeId or matching selfPeerId) hit direct `/api/im/feishu/*`.
  await testApi.im.feishu.getStatus();
  await testApi.im.feishu.updateConfig({ enabled: true }, 'node-mac');
  await testApi.im.feishu.testConnection({ mode: 'sdk', appId: 'cli_a' });
  await testApi.im.feishu.resetOwner('node-mac');

  // Remote direct peer calls hit `/api/nodes/:peerId/proxy/api/im/feishu/*`.
  await testApi.im.feishu.getStatus('node-win');
  await testApi.im.feishu.updateConfig({ enabled: true }, 'node-win');
  await testApi.im.feishu.testConnection({ mode: 'sdk', appId: 'cli_w' }, 'node-win');
  await testApi.im.feishu.resetOwner('node-win');

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url}`),
    [
      'GET /api/im/feishu/status',
      'PUT /api/im/feishu/config',
      'POST /api/im/feishu/test',
      'POST /api/im/feishu/reset-owner',
      'GET /api/nodes/node-win/proxy/api/im/feishu/status',
      'PUT /api/nodes/node-win/proxy/api/im/feishu/config',
      'POST /api/nodes/node-win/proxy/api/im/feishu/test',
      'POST /api/nodes/node-win/proxy/api/im/feishu/reset-owner',
    ],
  );
});

test('ImBridgeContext handles local updateConfig, resetOwner, remote node isolation, and testConnection errors', async () => {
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
    assert.equal(box.ctx?.status?.coordinator?.name, '阿尔宙斯');
  });

  // 1. Local updateConfig synchronously returns normalized status and updates context.
  feishuMocks.updateConfig.mockResolvedValueOnce(
    jsonResponse({
      ok: true,
      config: { ...INITIAL_STATUS.config, enabled: true, appId: 'cli_updated' },
      coordinator: INITIAL_STATUS.coordinator,
      runtime: { status: 'connected', mode: 'sdk', botName: '阿尔宙斯 Bot' },
    }),
  );

  const updatedBox: { value: FeishuBridgeStatusResponse | null } = { value: null };
  await act(async () => {
    updatedBox.value = await box.ctx!.updateConfig({ enabled: true, appId: 'cli_updated' });
  });

  assert.ok(updatedBox.value !== null);
  assert.equal(updatedBox.value.config.enabled, true);
  assert.equal(updatedBox.value.config.appId, 'cli_updated');
  assert.equal(updatedBox.value.runtime.status, 'connected');
  assert.equal(updatedBox.value.coordinator?.name, '阿尔宙斯');

  // 2. Remote updateConfig forwards nodeId and does NOT overwrite local status in context.
  feishuMocks.updateConfig.mockResolvedValueOnce(
    jsonResponse({
      ok: true,
      config: { ...INITIAL_STATUS.config, enabled: true, appId: 'cli_remote_win' },
      coordinator: { agentId: 'friday-win', name: '固拉多', avatarPokemonId: 383 },
      runtime: { status: 'connected', mode: 'sdk', botName: '固拉多 Bot' },
    }),
  );

  const remoteBox: { value: FeishuBridgeStatusResponse | null } = { value: null };
  await act(async () => {
    remoteBox.value = await box.ctx!.updateConfig({ enabled: true }, 'node-win');
  });

  assert.deepEqual(feishuMocks.updateConfig.mock.calls.at(-1), [{ enabled: true }, 'node-win']);
  assert.equal(remoteBox.value?.config.appId, 'cli_remote_win');
  assert.equal(box.ctx?.status?.config.appId, 'cli_updated');

  // 3. Local resetOwner clears owner fields while preserving credentials.
  feishuMocks.resetOwner.mockResolvedValueOnce(
    jsonResponse({
      ok: true,
      config: {
        ...INITIAL_STATUS.config,
        enabled: true,
        appId: 'cli_updated',
        ownerOpenId: '',
        ownerName: '',
        p2pChatId: null,
      },
      coordinator: INITIAL_STATUS.coordinator,
      runtime: { status: 'connected', mode: 'sdk', botName: '阿尔宙斯 Bot' },
    }),
  );

  await act(async () => {
    const resetRes = await box.ctx!.resetOwner();
    assert.equal(resetRes?.config.ownerOpenId, '');
    assert.equal(resetRes?.config.hasAppSecret, true);
  });
  assert.equal(box.ctx?.status?.config.ownerOpenId, '');

  // 4. testConnection catches ApiRequestError on non-2xx HTTP responses.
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

  // 5. P1-3: reconnecting status preserves backend state without clobbering it.
  feishuMocks.getStatus.mockResolvedValueOnce(
    jsonResponse({
      ...INITIAL_STATUS,
      config: { ...INITIAL_STATUS.config, enabled: true },
      runtime: { status: 'reconnecting', state: 'connecting', mode: 'sdk', botName: '阿尔宙斯 Bot' },
    }),
  );
  await act(async () => {
    const refreshed = await box.ctx!.getNodeStatus();
    assert.equal(refreshed?.runtime.status, 'reconnecting');
    assert.equal(refreshed?.runtime.state, 'connecting');
  });
});
