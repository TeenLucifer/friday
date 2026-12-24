import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import TOML from '@iarna/toml';

type Fields = Record<string, unknown>;
const CODEX_KEYS = ['model', 'model_provider', 'openai_base_url', 'model_reasoning_effort'];
const CLAUDE_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS',
];
const PROFILE_KEYS = ['oauthAccount', 'primaryApiKey'];
const AGY_KEYS = ['gateway', 'models', 'modelProvider', 'customModelsConfig', 'model'];

/** Native storage backend recorded for AGY OAuth credentials. */
export type AgyStorageBackend = 'keyring' | 'file';

/** Private material retained by the vault, never sent as account metadata. */
export type NativeProfile = {
  kind: 'official' | 'api';
  identity: string;
  auth: Fields;
  agyStorage?: { slot: string; encoded: boolean; backend?: AgyStorageBackend };
  settings: Fields;
  profile?: Fields;
  baseUrl?: string;
  model?: string;
};

function object(value: unknown): Fields {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_CONFIG');
  return value as Fields;
}

function json(raw: string | null): Fields {
  return raw === null ? {} : object(JSON.parse(raw.replace(/^\uFEFF/, '')));
}

function text(...args: unknown[]) {
  return (args.find(x => typeof x === 'string' && x.trim()) as string | undefined)?.trim() ?? '';
}

function jwtPayload(token: unknown): Fields {
  try {
    const part = text(token).split('.')[1];
    return object(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')));
  } catch { return {}; }
}

function pick(obj: Fields, keys: string[]) {
  return Object.fromEntries(keys.filter(k => Object.hasOwn(obj, k)).map(k => [k, obj[k]]));
}

function merge(obj: Fields, keys: string[], fields: Fields) {
  for (const key of keys) delete obj[key];
  Object.assign(obj, pick(fields, keys));
}

function encode(raw: string | null, obj: Fields) {
  if (isDeepStrictEqual(json(raw), obj)) return raw;
  const nl = raw?.includes('\r\n') ? '\r\n' : '\n';
  const indent = raw?.match(/\n([ \t]+)"/)?.[1] ?? '  ';
  return (raw?.startsWith('\uFEFF') ? '\uFEFF' : '') + JSON.stringify(obj, null, indent).replaceAll('\n', nl) + nl;
}

function official(user: string, workspace: string, auth: Fields, settings: Fields, profile?: Fields): NativeProfile {
  if (!user) throw new Error('UNKNOWN_IDENTITY');
  return { kind: 'official', identity: JSON.stringify([user, workspace]), auth, settings, profile };
}

function api(baseUrl: string, model: string, key: string, auth: Fields, settings: Fields): NativeProfile {
  const endpoint = new URL(baseUrl);
  if (endpoint.username || endpoint.password || endpoint.hash || endpoint.search
    || !['http:', 'https:'].includes(endpoint.protocol) || (key.length >= 6 && (baseUrl.includes(key) || model.includes(key)))) {
    throw new Error('EXTERNAL_CONFIG');
  }
  const identity = createHash('sha256').update(JSON.stringify([baseUrl, key, model, object(settings.gateway).wireProtocol])).digest('hex');
  return { kind: 'api', identity, baseUrl, model, auth, settings };
}

function parsedToml(raw: string | null): Fields {
  return TOML.parse(raw ?? '');
}

// Patch only plain top-level routing fields. Reparse and compare the entire
// document so multiline strings, quoted keys or profiles cannot be mis-edited.
function patchCodex(raw: string | null, target: Fields) {
  const expected = parsedToml(raw);
  if (isDeepStrictEqual(pick(expected, CODEX_KEYS), target)) return raw;
  merge(expected, CODEX_KEYS, target);
  const nl = raw?.includes('\r\n') ? '\r\n' : '\n';
  let atRoot = true;
  const rest = (raw ?? '').split(nl).filter(line => {
    if (/^\s*\[/.test(line)) atRoot = false;
    return !atRoot || !CODEX_KEYS.includes(line.match(/^\s*(\w+)\s*=/)?.[1] ?? '');
  });
  const fields = Object.entries(pick(target, CODEX_KEYS)).map(([k, v]) => {
    if (typeof v !== 'string') throw new Error('INVALID_CONFIG');
    return k + ' = ' + JSON.stringify(v);
  });
  const output = [...fields, ...rest].join(nl);
  if (!isDeepStrictEqual(parsedToml(output), expected)) throw new Error('INVALID_CONFIG');
  return output || null;
}

/** Inspect Codex's configured backend before opening the native authentication slot. */
export function codexBackend(raw: string | null) {
  const cfg = parsedToml(raw);
  const backend = cfg.cli_auth_credentials_store ?? 'file';
  if (backend !== 'keyring' && backend !== 'file' && backend !== 'auto') throw new Error('UNSUPPORTED_STORE');
  return backend;
}

/** Snapshot just the owned fields in the three CLI files; never read the history directory. */
export function readProfile(provider: string, config: string | null, credentials: string | null, account: string | null): NativeProfile | null {
  const data = json(credentials);
  if (provider === 'codex') {
    const cfg = parsedToml(config);
    if (cfg.model_provider && cfg.model_provider !== 'openai') throw new Error('CUSTOM_CODEX_PROVIDER');
    if (cfg.profile || cfg.chatgpt_base_url) throw new Error('EXTERNAL_CONFIG');
    const settings = pick(cfg, CODEX_KEYS);
    const key = text(data.OPENAI_API_KEY);
    if (key && data.tokens) throw new Error('EXTERNAL_CONFIG');
    if (key) return api(text(settings.openai_base_url, 'https://api.openai.com/v1'), text(settings.model), key, data, settings);
    const tokens = object(data.tokens);
    if (!text(tokens.access_token, tokens.refresh_token)) {
      if (Object.keys(data).length) throw new Error('UNKNOWN_IDENTITY');
      return null;
    }
    const claims = jwtPayload(tokens.id_token);
    const info = object(claims['https://api.openai.com/auth']);
    const workspace = text(tokens.account_id, info.chatgpt_account_id);
    return official(text(info.chatgpt_user_id, claims.sub, claims.email, tokens.email, workspace), workspace, data, settings);
  }
  const cfg = json(config);
  if (provider === 'claude') {
    const env = object(cfg.env);
    if (cfg.apiKeyHelper || env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY) {
      throw new Error('EXTERNAL_CONFIG');
    }
    const settings = pick(env, CLAUDE_KEYS);
    const key = text(env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY);
    if (key && (data.claudeAiOauth || data.oauth || json(account).oauthAccount || json(account).primaryApiKey || env.CLAUDE_CODE_OAUTH_TOKEN)) {
      throw new Error('EXTERNAL_CONFIG');
    }
    if (key) return api(text(env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com'), text(env.ANTHROPIC_MODEL), key, {}, settings);
    if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_BASE_URL) throw new Error('EXTERNAL_CONFIG');
    const oauth = object(data.claudeAiOauth ?? data.oauth);
    const profile = pick(json(account), PROFILE_KEYS);
    if (!text(oauth.accessToken, oauth.access_token, oauth.refreshToken)) {
      if (profile.oauthAccount || profile.primaryApiKey || Object.keys(oauth).length) throw new Error('UNKNOWN_IDENTITY');
      return null;
    }
    const info = object(profile.oauthAccount);
    const user = text(info.accountUuid, info.emailAddress, oauth.accountUuid, oauth.email);
    const tenant = text(info.organizationUuid, oauth.organizationUuid);
    if ((oauth.accountUuid && info.accountUuid && oauth.accountUuid !== info.accountUuid)
      || (oauth.organizationUuid && info.organizationUuid && oauth.organizationUuid !== info.organizationUuid)) {
      throw new Error('ACCOUNT_CHANGED');
    }
    return official(user, tenant, pick(data, ['claudeAiOauth', 'oauth']), settings, profile);
  }
  const settings = pick(cfg, AGY_KEYS);
  const gateway = object(cfg.gateway);
  if (gateway.enabled === true) {
    if (!['openai', 'genai'].includes(text(gateway.wireProtocol))) throw new Error('EXTERNAL_CONFIG');
    if (!text(gateway.apiKey) || !text(gateway.url)) throw new Error('EXTERNAL_CONFIG');
    return api(text(gateway.url), text(object(cfg.models).defaultModelId, cfg.model), text(gateway.apiKey), {}, settings);
  }
  if (cfg.modelProvider === 'gemini') throw new Error('EXTERNAL_CONFIG');
  if (!Object.keys(data).length) return null;
  const token = object(data.token);
  const claims = jwtPayload(data.id_token ?? token.id_token);
  if (!text(token.access_token, token.refresh_token, data.access_token, data.refresh_token, data.accessToken, data.refreshToken)) throw new Error('UNKNOWN_IDENTITY');
  // Current AGY unified sessions can omit id_token. Subject IDs stay case-sensitive.
  const email = text(data.id_token_email, claims.email, data.email, token.email).trim().toLowerCase();
  return official(email || text(claims.sub), text(data.project_id, data.projectId), data, settings);
}

/** Write an account's managed fields over the latest CLI configuration. */
export function renderProfile(provider: string, target: NativeProfile, config: string | null, credentials: string | null, account: string | null) {
  if (provider === 'codex') {
    return { config: patchCodex(config, target.settings), credentials: JSON.stringify(target.auth) + '\n', account };
  }
  const cfg = json(config);
  if (provider === 'claude') {
    const env = object(cfg.env);
    merge(env, CLAUDE_KEYS, target.settings);
    if (Object.keys(env).length) cfg.env = env;
    else delete cfg.env;
    const profile = json(account);
    merge(profile, PROFILE_KEYS, target.profile ?? {});
    const data = json(credentials);
    merge(data, ['claudeAiOauth','oauth'], target.auth);
    return { config: encode(config, cfg), credentials: Object.keys(data).length ? encode(credentials, data) : null, account: encode(account, profile) };
  }
  merge(cfg, AGY_KEYS, target.settings);
  return { config: encode(config, cfg), credentials: target.kind === 'api' ? null : JSON.stringify(target.auth), account };
}

/** Build a native API profile. No proxy, remote login or quota request is performed. */
export function apiProfile(provider: string, endpoint: string, model: string, key: string, protocol?: string) {
  if (!key || key.length > 8192 || /[\s\p{C}]/u.test(key) || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,149}$/.test(model)) {
    throw new Error('INVALID_INPUT');
  }
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash || !url.hostname || endpoint.length > 1024 ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) {
    throw new Error('INVALID_INPUT');
  }
  const baseUrl = url.href.replace(/\/+$/, '');
  if (provider === 'codex') {
    // The built-in provider retains the CLI's native history group.
    return api(baseUrl, model, key, { OPENAI_API_KEY: key, auth_mode: 'apikey' }, { model, openai_base_url: baseUrl });
  }
  if (provider === 'claude') {
    const settings = {
      ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    };
    return api(baseUrl, model, key, {}, settings);
  }
  const wireProtocol = protocol ?? 'openai';
  if (!['openai','genai','anthropic'].includes(wireProtocol)) throw new Error('INVALID_INPUT');
  return api(baseUrl, model, key, {}, {
    gateway: { enabled: true, url: baseUrl, apiKey: key, wireProtocol },
    models: { defaultModelId: model, list: [{ modelId: model, maxTokens: 128000, maxOutputTokens: 8192 }] },
  });
}
