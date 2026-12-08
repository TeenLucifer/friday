import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { api, ApiRequestError, readApiErrorMessage, readApiJson } from '@/shared/api';
import type {
  FeishuBridgeConfigPatch,
  FeishuBridgeStatusResponse,
  FeishuBridgeTestPayload,
  FeishuBridgeTestResponse,
  FeishuChatSummary,
  FeishuCreateBindingPayload,
  FeishuSyncAllProjectsResponse,
  FeishuSyncChannelPayload,
  FeishuSyncChannelResponse,
  FeishuUpdateBindingPayload,
  ImChannelBinding,
  ImSyncMode,
} from '@/shared/types';

export type ImBridgeContextValue = {
  status: FeishuBridgeStatusResponse | null;
  isLoading: boolean;
  error: string | null;
  bindingsByChannelId: Map<string, ImChannelBinding>;
  refreshStatus: () => Promise<FeishuBridgeStatusResponse | null>;
  updateConfig: (patch: FeishuBridgeConfigPatch) => Promise<FeishuBridgeStatusResponse | null>;
  testConnection: (payload?: FeishuBridgeTestPayload) => Promise<FeishuBridgeTestResponse>;
  listChats: () => Promise<FeishuChatSummary[]>;
  createBinding: (payload: FeishuCreateBindingPayload) => Promise<ImChannelBinding>;
  updateBinding: (id: number | string, patch: FeishuUpdateBindingPayload) => Promise<ImChannelBinding>;
  deleteBinding: (id: number | string) => Promise<void>;
  syncChannel: (payload: FeishuSyncChannelPayload) => Promise<FeishuSyncChannelResponse>;
  syncAllProjects: (payload?: { syncMode?: ImSyncMode }) => Promise<FeishuSyncAllProjectsResponse>;
};

const ImBridgeContext = createContext<ImBridgeContextValue | null>(null);

function extractErrorMessage(payload: unknown, fallback: string): string {
  return readApiErrorMessage(payload) || fallback;
}

function upsertBindingList(list: ImChannelBinding[], next: ImChannelBinding): ImChannelBinding[] {
  const idx = list.findIndex(
    (item) => String(item.id) === String(next.id) || item.fridayChannelId === next.fridayChannelId,
  );
  if (idx === -1) {
    return [next, ...list];
  }
  const copy = [...list];
  copy[idx] = next;
  return copy;
}

/** Provides global Feishu IM bridge status, channel bindings, and sync actions across Settings and GroupChat. */
export function ImBridgeProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<FeishuBridgeStatusResponse | null>(null);
  const statusRef = useRef<FeishuBridgeStatusResponse | null>(status);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const refreshStatus = useCallback(async (): Promise<FeishuBridgeStatusResponse | null> => {
    const feishuApi = api.im?.feishu;
    if (!feishuApi || typeof feishuApi.getStatus !== 'function') {
      return null;
    }
    setIsLoading(true);
    try {
      const response = await feishuApi.getStatus();
      const payload = await readApiJson<FeishuBridgeStatusResponse>(response);
      if (!payload?.config) {
        const message = extractErrorMessage(payload, '获取飞书桥接状态失败');
        setError(message);
        return null;
      }
      const normalized: FeishuBridgeStatusResponse = {
        ok: true,
        config: payload.config,
        runtime: payload.runtime,
        bindings: Array.isArray(payload.bindings) ? payload.bindings : [],
      };
      statusRef.current = normalized;
      setStatus(normalized);
      setError(null);
      return normalized;
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取飞书桥接状态失败');
      return null;
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const updateConfig = useCallback(
    async (patch: FeishuBridgeConfigPatch): Promise<FeishuBridgeStatusResponse | null> => {
      const response = await api.im.feishu.updateConfig(patch);
      const payload = await readApiJson<{
        ok?: boolean;
        config?: FeishuBridgeStatusResponse['config'];
        runtime?: FeishuBridgeStatusResponse['runtime'];
        bindings?: ImChannelBinding[];
        error?: string;
      }>(response);
      if (!payload?.config) {
        const message = extractErrorMessage(payload, '保存飞书配置失败');
        setError(message);
        throw new Error(message);
      }
      const nextConfig = payload.config;
      const currentStatus = statusRef.current;
      const merged: FeishuBridgeStatusResponse = {
        ok: true,
        config: nextConfig,
        runtime: payload.runtime ?? currentStatus?.runtime ?? { state: nextConfig.enabled ? 'connecting' : 'disabled' },
        bindings: Array.isArray(payload.bindings) ? payload.bindings : (currentStatus?.bindings ?? []),
      };
      statusRef.current = merged;
      setStatus((prev) => ({
        ok: true,
        config: nextConfig,
        runtime: payload.runtime ?? prev?.runtime ?? { state: nextConfig.enabled ? 'connecting' : 'disabled' },
        bindings: Array.isArray(payload.bindings) ? payload.bindings : (prev?.bindings ?? []),
      }));
      setError(null);
      return merged;
    },
    [],
  );

  const testConnection = useCallback(
    async (payload?: FeishuBridgeTestPayload): Promise<FeishuBridgeTestResponse> => {
      try {
        const response = await api.im.feishu.testConnection(payload);
        const data = await readApiJson<FeishuBridgeTestResponse>(response);
        return data ?? { ok: false, reachable: false, error: '连接测试返回为空' };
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

  const listChats = useCallback(async (): Promise<FeishuChatSummary[]> => {
    const response = await api.im.feishu.listChats();
    const payload = await readApiJson<{ ok?: boolean; chats?: FeishuChatSummary[]; error?: string }>(response);
    return Array.isArray(payload?.chats) ? payload.chats : [];
  }, []);

  const createBinding = useCallback(async (payload: FeishuCreateBindingPayload): Promise<ImChannelBinding> => {
    const response = await api.im.feishu.createBinding(payload);
    const data = await readApiJson<{ ok?: boolean; binding?: ImChannelBinding; error?: string }>(response);
    if (!data?.binding) {
      throw new Error(extractErrorMessage(data, '绑定飞书群失败'));
    }
    const created = data.binding;
    setStatus((prev) =>
      prev
        ? { ...prev, bindings: upsertBindingList(prev.bindings, created) }
        : prev,
    );
    return created;
  }, []);

  const updateBinding = useCallback(
    async (id: number | string, patch: FeishuUpdateBindingPayload): Promise<ImChannelBinding> => {
      const response = await api.im.feishu.updateBinding(id, patch);
      const data = await readApiJson<{ ok?: boolean; binding?: ImChannelBinding; error?: string }>(response);
      if (!data?.binding) {
        throw new Error(extractErrorMessage(data, '更新绑定配置失败'));
      }
      const updated = data.binding;
      setStatus((prev) =>
        prev
          ? { ...prev, bindings: upsertBindingList(prev.bindings, updated) }
          : prev,
      );
      return updated;
    },
    [],
  );

  const deleteBinding = useCallback(async (id: number | string): Promise<void> => {
    const response = await api.im.feishu.deleteBinding(id);
    await readApiJson<{ ok?: boolean; error?: string }>(response);
    setStatus((prev) =>
      prev
        ? { ...prev, bindings: prev.bindings.filter((item) => String(item.id) !== String(id)) }
        : prev,
    );
  }, []);

  const syncChannel = useCallback(async (payload: FeishuSyncChannelPayload): Promise<FeishuSyncChannelResponse> => {
    const response = await api.im.feishu.syncChannel(payload);
    const data = await readApiJson<FeishuSyncChannelResponse & { error?: string }>(response);
    if (!data?.binding) {
      throw new Error(extractErrorMessage(data, '一键同步到飞书失败'));
    }
    setStatus((prev) =>
      prev
        ? { ...prev, bindings: upsertBindingList(prev.bindings, data.binding) }
        : prev,
    );
    return data;
  }, []);

  const syncAllProjects = useCallback(
    async (payload?: { syncMode?: ImSyncMode }): Promise<FeishuSyncAllProjectsResponse> => {
      const response = await api.im.feishu.syncAllProjects(payload);
      const data = await readApiJson<FeishuSyncAllProjectsResponse & { error?: string }>(response);
      if (!data) {
        throw new Error(extractErrorMessage(data, '批量同步项目群失败'));
      }
      const syncedList = Array.isArray(data.synced) ? data.synced : [];
      if (syncedList.length > 0) {
        setStatus((prev) => {
          if (!prev) return prev;
          let nextBindings = prev.bindings;
          for (const item of syncedList) {
            nextBindings = upsertBindingList(nextBindings, item);
          }
          return { ...prev, bindings: nextBindings };
        });
      }
      void refreshStatus();
      return {
        ok: Boolean(data.ok),
        synced: syncedList,
        errors: Array.isArray(data.errors) ? data.errors : [],
      };
    },
    [refreshStatus],
  );

  const bindingsByChannelId = useMemo(() => {
    const map = new Map<string, ImChannelBinding>();
    for (const binding of status?.bindings ?? []) {
      map.set(binding.fridayChannelId, binding);
    }
    return map;
  }, [status?.bindings]);

  const value = useMemo<ImBridgeContextValue>(
    () => ({
      status,
      isLoading,
      error,
      bindingsByChannelId,
      refreshStatus,
      updateConfig,
      testConnection,
      listChats,
      createBinding,
      updateBinding,
      deleteBinding,
      syncChannel,
      syncAllProjects,
    }),
    [
      bindingsByChannelId,
      createBinding,
      deleteBinding,
      error,
      isLoading,
      listChats,
      refreshStatus,
      status,
      syncAllProjects,
      syncChannel,
      testConnection,
      updateBinding,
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
