import {
  AgentProviderSwitchError,
  type AgentRecord,
  type SwitchAgentProviderInput,
  type SwitchAgentProviderResult,
} from '@/modules/agents/types';
import { normalizeRemoteAgentRecord } from '@/modules/agents/utils/agentTemplatesApi';
import { api } from '@/shared/api';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';

/**
 * Shared client helper for `POST /api/agents/:id/switch-provider` used by both
 * `AgentsContext` and standalone `AgentSwitchProviderModal` renders.
 * Preserves HTTP status and structured error codes (e.g. `409 AGENT_BUSY_CONFIRM_REQUIRED`).
 */
export async function submitSwitchAgentProvider(
  agentId: string,
  input: SwitchAgentProviderInput,
  nodeId?: string,
  selfPeerId?: string,
): Promise<SwitchAgentProviderResult> {
  const targetNode = normalizePeerId(nodeId, selfPeerId);
  const response = await api.agents.switchProvider(
    agentId,
    input as Parameters<typeof api.agents.switchProvider>[1],
    isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
  );
  const rawBody = await response.text().catch(() => '');
  let parsed: Record<string, unknown> = {};
  if (rawBody) {
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }
  if (!response.ok) {
    const errorObj = parsed.error && typeof parsed.error === 'object'
      ? (parsed.error as Record<string, unknown>)
      : null;
    const code = typeof errorObj?.code === 'string'
      ? errorObj.code
      : typeof parsed.code === 'string'
        ? parsed.code
        : undefined;
    const message = (
      (typeof errorObj?.message === 'string' && errorObj.message)
      || (typeof parsed.message === 'string' && parsed.message)
      || (typeof parsed.error === 'string' && parsed.error)
      || `HTTP ${response.status}`
    );
    const busy = Boolean(parsed.busy || errorObj?.busy || code === 'AGENT_BUSY_CONFIRM_REQUIRED');
    throw new AgentProviderSwitchError(message, {
      status: response.status,
      code,
      busy,
    });
  }

  const rawAgent = (parsed.agent ?? parsed) as AgentRecord;
  const updated = normalizeRemoteAgentRecord(rawAgent, targetNode);
  return {
    ok: parsed.ok === undefined ? true : Boolean(parsed.ok),
    agent: updated,
    switchResult: parsed.switchResult as SwitchAgentProviderResult['switchResult'],
  };
}
