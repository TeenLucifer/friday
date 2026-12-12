// authRoutes: used by the server entrypoint to mount public authentication endpoints.
export { authRoutes } from './auth.module.js';
export { createAuthRouter } from './auth.routes.js';
export { createAuthService } from './auth.service.js';

// authenticateToken: used by the server entrypoint to protect authenticated API modules.
export {
  authenticateNodeWebSocket,
  authenticateToken,
  authenticateTokenOrLocalDispatch,
  generateToken,
  getOrCreateLocalDispatchToken,
  getOrCreateNodeToken,
  isLoopbackAddress,
  verifyNodeToken,
  type AuthenticatedRequest,
} from './auth.middleware.js';
export {
  ensurePerAgentClaudeMcpConfigFile,
  extractMcpActorTokenFromHeaders,
  FRIDAY_ACTOR_TOKEN_ENV,
  FRIDAY_ACTOR_TOKEN_HEADER,
  isMcpActorTokenString,
  MCP_ACTOR_TOKEN_PREFIX,
  mintMcpActorToken,
  redactMcpActorTokens,
  removePerAgentClaudeMcpConfigFile,
  resolvePerAgentClaudeMcpConfigPath,
  verifyMcpActorToken,
  type McpActorIdentity,
} from './mcp-actor-token.js';
// authenticateWebSocket: used by WebSocket setup to verify connection tokens.
export { authenticateWebSocket } from './auth.middleware.js';
// validateApiKey: used by the server entrypoint for optional API-wide key validation.
export { validateApiKey } from './auth.middleware.js';
// Origin, Host, CORS, MCP and SSE trust-boundary helpers shared across server modules.
export {
  authenticateGroupChatRequest,
  authenticateMcpRequest,
  createLocalEndpointAuthMiddleware,
  createStrictCorsOptionsDelegate,
  hasUntrustedForwardedFor,
  isAllowedLocalAutoAuthRequest,
  isAllowedOrigin,
  isAllowedTokenLoginRequest,
  isLoopbackHostHeader,
  isLoopbackHostname,
  isPrivateOrLanAddress,
  isPrivateOrLanHostname,
  normalizeHostHeader,
  parseAllowedOriginsEnv,
} from './origin-policy.js';
