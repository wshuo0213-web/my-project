import fs from 'node:fs';
import path from 'node:path';

/**
 * Load KEY=VALUE pairs from a .env file without pulling in a dependency.
 * Existing process environment variables take precedence.
 */
export function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value === '') continue;
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function numberFromEnv(env, name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    console.warn(`[config] ${name}=${raw} is not a number; using ${fallback}`);
    return fallback;
  }
  const clamped = Math.min(max, Math.max(min, parsed));
  if (clamped !== parsed) {
    console.warn(`[config] ${name}=${raw} out of range; using ${clamped}`);
  }
  return clamped;
}

function booleanFromEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

export function loadConfig({ env = process.env, overrides = {}, rootDir = process.cwd() } = {}) {
  const provider = String(env.AI_PROVIDER || 'auto').trim().toLowerCase();
  if (!['auto', 'openai', 'mock'].includes(provider)) {
    throw new Error('AI_PROVIDER must be one of: auto, openai, mock');
  }

  const config = {
    port: numberFromEnv(env, 'PORT', 3000, { min: 0, max: 65535 }),
    host: env.HOST || '127.0.0.1',
    rootDir,
    publicDir: path.resolve(rootDir, 'public'),
    dataDir: path.resolve(rootDir, env.DATA_DIR || 'data'),

    aiProvider: provider,
    aiApiKey: (env.AI_API_KEY || '').trim(),
    aiBaseUrl: (env.AI_BASE_URL || 'https://api.openai.com/v1').trim().replace(/\/+$/, ''),
    aiChatPath: (() => {
      const raw = (env.AI_CHAT_PATH || '/chat/completions').trim();
      return raw.startsWith('/') ? raw : `/${raw}`;
    })(),
    aiModel: env.AI_MODEL || 'gpt-4o-mini',
    aiLabel: (env.AI_PROVIDER_LABEL || '').trim(),
    aiMaxTokens: numberFromEnv(env, 'AI_MAX_TOKENS', 320, { min: 32, max: 4096 }),
    aiTemperature: numberFromEnv(env, 'AI_TEMPERATURE', 0.8, { min: 0, max: 2 }),

    streamCharsPerSec: numberFromEnv(env, 'STREAM_CHARS_PER_SEC', 24, { min: 1, max: 5000 }),
    idleTimeoutMs: numberFromEnv(env, 'IDLE_TIMEOUT_MS', 20000, { min: 100, max: 3600000 }),
    idleMaxNudges: numberFromEnv(env, 'IDLE_MAX_NUDGES', 1, { min: 0, max: 20 }),
    maxUserChars: numberFromEnv(env, 'MAX_USER_CHARS', 2000, { min: 1, max: 20000 }),
    heartbeatMs: numberFromEnv(env, 'HEARTBEAT_MS', 30000, { min: 1000, max: 300000 }),
    logEvents: booleanFromEnv(env, 'LOG_EVENTS', true),
  };

  return { ...config, ...overrides };
}
