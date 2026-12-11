/**
 * Cross-end protocol constants and canonical identifiers shared between
 * FRIDAY backend (`server/`) and frontend (`src/`).
 *
 * Keep this file dependency-free so both Node (`server/tsconfig.json`) and
 * browser bundles (`vite` / `tsconfig.json`) can import it via `@shared/protocol`.
 */

export const COORDINATOR_TASK_ID = '_friday';
export const COORDINATOR_DEFAULT_NAME = '星期五';
export const COORDINATOR_ROLE_NAME = '总控';

export const RESERVED_POKEMON_IDS = {
  /** Arceus (#493) — reserved exclusively for the singleton Coordinator agent. */
  COORDINATOR: 493,
  /** Pikachu (#25) — reserved exclusively for the human User avatar. */
  USER: 25,
} as const;

export type ReservedPokemonRole = keyof typeof RESERVED_POKEMON_IDS;

/** Maximum in-memory replay buffer size (bytes) kept per managed PTY session. */
export const PTY_BUFFER_LIMIT_BYTES = 512 * 1024;

/** Default HTTP/WebSocket port for the FRIDAY backend server. */
export const DEFAULT_SERVER_PORT = 3001;

export const MAIN_GROUP_CHANNEL_ID = 'group';
export {
  OWNER_NODE_OFFLINE_CODE,
  USER_GLOBAL_ID,
} from './sync-contract.js';

export const CHANNEL_PREFIXES = {
  PROJECT: 'project:',
  DM: 'dm:',
  SESSION_DM: 'session:',
  AGENT_DM: 'agent:',
  MAIN_GROUP: MAIN_GROUP_CHANNEL_ID,
} as const;

export type ChannelPrefixKey = keyof typeof CHANNEL_PREFIXES;
