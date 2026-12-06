import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { getConfig } from './security.mjs';
import { integrationConfig } from './integration-config.mjs';

export const credentialKeys = ['CHECKIN_TOKEN_SHA256', 'CHECKIN_SESSION_SECRET'];
export const defaultConfigPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');

export function readSettings(path) {
  try {
    const text = readFileSync(path, 'utf8');
    return { text, values: parseEnv(text) };
  } catch (error) {
    if (error.code === 'ENOENT') return { text: '', values: {} };
    throw new Error('Cannot read the configuration file. Check its path and permissions.');
  }
}

export function loadEnvironment({ env = process.env, configPath = env.CHECKIN_CONFIG_FILE || defaultConfigPath, allowFile = true } = {}) {
  const file = allowFile ? readSettings(resolve(configPath)) : { values: {} };
  for (const key of credentialKeys) {
    if (Object.hasOwn(env, key) && file.values[key] && env[key] !== file.values[key]) {
      throw new Error(`${key} conflicts between the environment and configuration file. Remove the obsolete source and restart.`);
    }
  }
  return { ...file.values, ...env };
}

export function validateEnvironment(env) {
  if (!/^[a-f\d]{64}$/i.test(env.CHECKIN_TOKEN_SHA256 || '')) {
    throw new Error('CHECKIN_TOKEN_SHA256 is missing or invalid. Run npm run setup.');
  }
  if (Buffer.byteLength(env.CHECKIN_SESSION_SECRET || '') < 32) {
    throw new Error('CHECKIN_SESSION_SECRET is missing or invalid. Run npm run setup.');
  }
  let config;
  try { config = getConfig(env); }
  catch { throw new Error('CHECKIN_ORIGIN must be an HTTPS origin, or HTTP loopback for local development.'); }
  return { ...config, ...integrationConfig(env) };
}

export async function checkReadiness(env) {
  if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('Use Node 24: run nvm use 24.');
  const config = validateEnvironment(env);
  try {
    const { default: sharp } = await import('sharp');
    const bytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000000' } }).jpeg().toBuffer();
    await sharp(bytes).raw().toBuffer();
  } catch { throw new Error('The JPEG decoder is unavailable. Run npm ci in the check-in app directory.'); }
  return config;
}
