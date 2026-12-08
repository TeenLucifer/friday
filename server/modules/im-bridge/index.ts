import {
  buildFeishuSystemInfoCard,
  buildFeishuWelcomeCard,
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
  type FeishuChatSummary,
  type FeishuCreateChatInput,
  type FeishuCreatedChat,
  type FeishuInboundEvent,
  type FeishuTransport,
  type FeishuTransportStatusUpdate,
  type LarkCliAuthProbe,
} from '@/modules/im-bridge/feishu.transport.js';
import { createImBridgeRouter } from '@/modules/im-bridge/im-bridge.routes.js';
import {
  createImBridgeService,
  formatCompactNodeLabel,
  type CreateBindingServiceInput,
  type FeishuBridgeConnectionState,
  type FeishuBridgeConnectionStatus,
  type FeishuBridgePublicConfig,
  type FeishuBridgeRuntime,
  type FeishuBridgeStatusResponse,
  type FeishuConnectionTestInput,
  type ImBridgeService,
  type ImBridgeServiceDependencies,
  type SyncAllProjectsResult,
  type SyncChannelInput,
  type SyncChannelResult,
} from '@/modules/im-bridge/im-bridge.service.js';

export {
  buildFeishuSystemInfoCard,
  buildFeishuWelcomeCard,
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
  CreateBindingServiceInput,
  FeishuBotInfo,
  FeishuBridgeConnectionState,
  FeishuBridgeConnectionStatus,
  FeishuBridgePublicConfig,
  FeishuBridgeRuntime,
  FeishuBridgeStatusResponse,
  FeishuCardHeaderTemplate,
  FeishuChatSummary,
  FeishuConnectionTestInput,
  FeishuCreateChatInput,
  FeishuCreatedChat,
  FeishuInboundEvent,
  FeishuInboundMention,
  FeishuInteractiveCard,
  FeishuTransport,
  FeishuTransportStatusUpdate,
  ImBridgeService,
  ImBridgeServiceDependencies,
  LarkCliAuthProbe,
  SyncAllProjectsResult,
  SyncChannelInput,
  SyncChannelResult,
};

/**
 * Composition root factory used by `server/index.ts` to mount `/api/im/feishu`,
 * auto-start the Feishu bridge when enabled, and gracefully shut it down on exit.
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
