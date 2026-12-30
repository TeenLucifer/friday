import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { api, ApiRequestError, readApiErrorMessage, readApiJson } from '@/shared/api';
import { isLocalNode } from '@/shared/nodeRouting';
import type {
  FeishuBridgeConfigPatch,
  FeishuBridgeConnectionState,
  FeishuBridgeStatusResponse,
  FeishuBridgeTestPayload,
  FeishuBridgeTestResponse,
} from '@/shared/types';

export type FeishuBridgeConfigUpdatePatch = FeishuBridgeConfigPatch & {
  /** Optional explicit override to bypass same-App-ID duplicate binding conflict rejection (409). */
  force?: boolean;
};

export type ImBridgeContextValue = {
  status: FeishuBridgeStatusResponse | null;
  isLoading: boolean;
  error: string | null;
  refreshStatus: () => Promise<FeishuBridgeStatusResponse | null>;
  getNodeStatus: (nodeId?: string) => Promise<FeishuBridgeStatusResponse | null>;
  updateConfig: (
    patch: FeishuBridgeConfigUpdatePatch,
    nodeId?: string,
  ) => Promise<FeishuBridgeStatusResponse | null>;
  testConnection: (payload?: FeishuBridgeTestPayload, nodeId?: string) => Promise<FeishuBridgeTestResponse>;
  resetOwner: (nodeId?: string) => Promise<FeishuBridgeStatusResponse | null>;
};

const ImBridgeContext = createContext<ImBridgeContextValue | null>(null);

function extractErrorMessage(payload: unknown, fallback: string): string {
  return readApiErrorMessage(payload) || fallback;
}

function normalizeStatusPayload(
  payload: Partial<FeishuBridgeStatusResponse> | null | undefined,
  previous?: FeishuBridgeStatusResponse | null,
): FeishuBridgeStatusResponse | null {
  if (!payload?.config) return null;
  const fallbackState: FeishuBridgeConnectionState = payload.config.enabled ? 'connecting' : 'disabled';
  const runtime = payload.runtime ?? previous?.runtime ?? { status: fallbackState, state: fallbackState };
  const resolvedStatus: FeishuBridgeConnectionState = runtime.status ?? runtime.state ?? fallbackState;
  const resolvedState: FeishuBridgeConnectionState =
    runtime.state ?? (resolvedStatus === 'reconnecting' ? 'connecting' : resolvedStatus);
  return {
    ok: true,
    config: payload.config,
    coordinator: payload.coordinator !== undefined ? payload.coordinator : (previous?.coordinator ?? null),
    runtime: {
      ...runtime,
      status: resolvedStatus,
      state: resolvedState,
    },
  };
}

/** Provides Feishu 1v1 coordinator IM bridge status and multi-node config actions across Settings. */
export function ImBridgeProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<FeishuBridgeStatusResponse | null>(null);
  const statusRef = useRef<FeishuBridgeStatusResponse | null>(status);
  const localVersionRef = useRef(0);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const getNodeStatus = useCallback(async (nodeId?: string): Promise<FeishuBridgeStatusResponse | null> => {
    const feishuApi = api.im?.feishu;
    if (!feishuApi || typeof feishuApi.getStatus !== 'function') {
      return null;
    }
    const targetIsLocal = !nodeId || isLocalNode(nodeId);
    const requestVersion = targetIsLocal ? ++localVersionRef.current : 0;
    if (targetIsLocal) {
      setIsLoading(true);
    }
    try {
      const response = targetIsLocal ? await feishuApi.getStatus() : await feishuApi.getStatus(nodeId);
      const payload = await readApiJson<FeishuBridgeStatusResponse>(response);
      const normalized = normalizeStatusPayload(payload);
      if (!normalized) {
        const message = extractErrorMessage(payload, '获取飞书桥接状态失败');
        if (targetIsLocal && requestVersion === localVersionRef.current) {
          setError(message);
        }
        throw new Error(message);
      }
      if (targetIsLocal) {
        if (requestVersion !== localVersionRef.current) {
          return statusRef.current ?? normalized;
        }
        statusRef.current = normalized;
        setStatus(normalized);
        setError(null);
      }
      return normalized;
    } catch (err) {
      const message = err instanceof Error ? err.message : '获取飞书桥接状态失败';
      if (targetIsLocal && requestVersion === localVersionRef.current) {
        setError(message);
      }
      throw new Error(message);
    } finally {
      if (targetIsLocal && requestVersion === localVersionRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  const refreshStatus = useCallback(async (): Promise<FeishuBridgeStatusResponse | null> => {
    try {
      return await getNodeStatus();
    } catch {
      return null;
    }
  }, [getNodeStatus]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const updateConfig = useCallback(
    async (
      patch: FeishuBridgeConfigUpdatePatch,
      nodeId?: string,
    ): Promise<FeishuBridgeStatusResponse | null> => {
      const targetIsLocal = !nodeId || isLocalNode(nodeId);
      const writeVersion = targetIsLocal ? ++localVersionRef.current : 0;
      const response = targetIsLocal
        ? await api.im.feishu.updateConfig(patch)
        : await api.im.feishu.updateConfig(patch, nodeId);
      const payload = await readApiJson<Partial<FeishuBridgeStatusResponse> & { error?: string }>(response);
      const normalized = normalizeStatusPayload(payload, targetIsLocal ? statusRef.current : null);
      if (!normalized) {
        const message = extractErrorMessage(payload, '保存飞书配置失败');
        if (targetIsLocal && writeVersion === localVersionRef.current) {
          setError(message);
        }
        throw new Error(message);
      }
      if (targetIsLocal && writeVersion === localVersionRef.current) {
        statusRef.current = normalized;
        setStatus(normalized);
        setError(null);
      }
      return normalized;
    },
    [],
  );

  const testConnection = useCallback(
    async (payload?: FeishuBridgeTestPayload, nodeId?: string): Promise<FeishuBridgeTestResponse> => {
      try {
        const targetIsLocal = !nodeId || isLocalNode(nodeId);
        const response = targetIsLocal
          ? await api.im.feishu.testConnection(payload)
          : await api.im.feishu.testConnection(payload, nodeId);
        const data = await readApiJson<FeishuBridgeTestResponse>(response);
        if (!data) {
          return { ok: false, reachable: false, error: '连接测试返回为空' };
        }
        const ok = Boolean(data.ok && data.reachable !== false);
        return {
          ...data,
          ok,
          reachable: ok,
        };
      } catch (err) {
        const message = err instanceof ApiRequestError
          ? (err.message || extractErrorMessage(err.details, '连接测试失败'))
          : (err instanceof Error && err.message ? err.message : '连接测试失败');
        return {
          ok: false,
          reachable: false,
          error: message,
        };
      }
    },
    [],
  );

  const resetOwner = useCallback(
    async (nodeId?: string): Promise<FeishuBridgeStatusResponse | null> => {
      const targetIsLocal = !nodeId || isLocalNode(nodeId);
      const writeVersion = targetIsLocal ? ++localVersionRef.current : 0;
      const response = targetIsLocal
        ? await api.im.feishu.resetOwner()
        : await api.im.feishu.resetOwner(nodeId);
      const payload = await readApiJson<Partial<FeishuBridgeStatusResponse> & { error?: string }>(response);
      const normalized = normalizeStatusPayload(payload, targetIsLocal ? statusRef.current : null);
      if (!normalized) {
        const message = extractErrorMessage(payload, '重置主人绑定失败');
        if (targetIsLocal && writeVersion === localVersionRef.current) {
          setError(message);
        }
        throw new Error(message);
      }
      if (targetIsLocal && writeVersion === localVersionRef.current) {
        statusRef.current = normalized;
        setStatus(normalized);
        setError(null);
      }
      return normalized;
    },
    [],
  );

  const value = useMemo<ImBridgeContextValue>(
    () => ({
      status,
      isLoading,
      error,
      refreshStatus,
      getNodeStatus,
      updateConfig,
      testConnection,
      resetOwner,
    }),
    [
      error,
      getNodeStatus,
      isLoading,
      refreshStatus,
      resetOwner,
      status,
      testConnection,
      updateConfig,
    ],
  );

  return <ImBridgeContext.Provider value={value}>{children}</ImBridgeContext.Provider>;
}

/** Consumes the Feishu IM bridge context; throws if mounted outside `<ImBridgeProvider>`. */
export function useImBridge(): ImBridgeContextValue {
  const ctx = useContext(ImBridgeContext);
  if (!ctx) {
    throw new Error('useImBridge must be used within an ImBridgeProvider');
  }
  return ctx;
}

/** Optional variant so isolated component tests without `<ImBridgeProvider>` degrade gracefully. */
export function useImBridgeOptional(): ImBridgeContextValue | null {
  return useContext(ImBridgeContext);
}
