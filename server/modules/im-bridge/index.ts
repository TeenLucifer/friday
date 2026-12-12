import {
  buildOutboundFeishuCards,
  MAX_FEISHU_CARD_MARKDOWN_CHARS,
  parseFeishuMessagePayload,
  resolveFeishuCardHeaderTemplate,
  sanitizeInboundFeishuText,
  splitMarkdownForFeishuCards,
  type FeishuCardHeaderTemplate,
  type FeishuInboundMention,
  type FeishuInteractiveCard,
} from '@/modules/im-bridge/feishu.cards.js';
import {
  createFeishuTransport,
  FeishuLarkCliTransport,
  FeishuSdkTransport,
  normalizeLarkCliInboundEvent,
  normalizeSdkInboundEvent,
  probeLarkCliAuthStatus,
  type FeishuBotInfo,
  type FeishuInboundEvent,
  type FeishuTransport,
  type FeishuTransportStatusUpdate,
  type LarkCliAuthProbe,
} from '@/modules/im-bridge/feishu.transport.js';
import { createImBridgeRouter } from '@/modules/im-bridge/im-bridge.routes.js';
import {
  createImBridgeService,
  formatCompactNodeLabel,
  type FeishuBridgeConnectionState,
  type FeishuBridgeConnectionStatus,
  type FeishuBridgeCoordinatorInfo,
  type FeishuBridgePublicConfig,
  type FeishuBridgeRuntime,
  type FeishuBridgeStatusResponse,
  type FeishuConfigUpdateInput,
  type FeishuConnectionTestInput,
  type ImBridgeService,
  type ImBridgeServiceDependencies,
} from '@/modules/im-bridge/im-bridge.service.js';

export {
  buildOutboundFeishuCards,
  createFeishuTransport,
  createImBridgeRouter,
  createImBridgeService,
  FeishuLarkCliTransport,
  FeishuSdkTransport,
  formatCompactNodeLabel,
  MAX_FEISHU_CARD_MARKDOWN_CHARS,
  normalizeLarkCliInboundEvent,
  normalizeSdkInboundEvent,
  parseFeishuMessagePayload,
  probeLarkCliAuthStatus,
  resolveFeishuCardHeaderTemplate,
  sanitizeInboundFeishuText,
  splitMarkdownForFeishuCards,
};

export type {
  FeishuBotInfo,
  FeishuBridgeConnectionState,
  FeishuBridgeConnectionStatus,
  FeishuBridgeCoordinatorInfo,
  FeishuBridgePublicConfig,
  FeishuBridgeRuntime,
  FeishuBridgeStatusResponse,
  FeishuCardHeaderTemplate,
  FeishuConfigUpdateInput,
  FeishuConnectionTestInput,
  FeishuInboundEvent,
  FeishuInboundMention,
  FeishuInteractiveCard,
  FeishuTransport,
  FeishuTransportStatusUpdate,
  ImBridgeService,
  ImBridgeServiceDependencies,
  LarkCliAuthProbe,
};

/**
 * Composition root factory used by `server/index.ts` to mount `/api/im/feishu`,
 * auto-start the Feishu coordinator-1v1 bridge when enabled, and gracefully shut it down on exit.
 */
export function createImBridgeModule(deps: ImBridgeServiceDependencies) {
  const service = createImBridgeService(deps);
  const router = createImBridgeRouter(service);

  return {
    service,
    router,
    startIfEnabled: () => service.startIfEnabled(),
    stop: () => service.stop(),
  };
}
