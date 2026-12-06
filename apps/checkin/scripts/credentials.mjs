import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkReadiness, defaultConfigPath, loadEnvironment, readSettings, validateEnvironment } from '../src/lib/runtime-config.mjs';

function setValue(text, key, value) {
  const expression = new RegExp(`^(?:export\\s+)?${key}\\s*=.*$`, 'gm');
  return expression.test(text) ? text.replace(expression, `${key}=${value}`) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${key}=${value}\n`;
}

export function configureCredentials({ path = defaultConfigPath, origin, rotate = false, env = process.env } = {}) {
  path = resolve(path);
  if (existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) throw new Error('The configuration path must be a regular file.');
  const lock = `${path}.lock`;
  let lockFD;
  try { lockFD = openSync(lock, 'wx', 0o600); }
  catch { throw new Error('Cannot lock configuration. Check the directory permissions and that no other setup is running.'); }
  let temporary;
  try {
    const { text, values } = readSettings(path);
    const effective = loadEnvironment({ env, configPath: path });
    for (const key of ['CHECKIN_TOKEN_SHA256', 'CHECKIN_SESSION_SECRET']) {
      if (effective[key] && (key.endsWith('SHA256') ? !/^[a-f\d]{64}$/i.test(effective[key]) : Buffer.byteLength(effective[key]) < 32)) {
        throw new Error(`${key} is malformed. Correct its configuration before continuing.`);
      }
    }
    if (rotate && Object.hasOwn(env, 'CHECKIN_TOKEN_SHA256')) throw new Error('The token is managed by an environment variable. Rotate it in that environment manager instead.');
    let output = text;
    const chosenOrigin = origin ?? effective.CHECKIN_ORIGIN ?? 'http://localhost:4321';
    if (origin && effective.CHECKIN_ORIGIN && Object.hasOwn(env, 'CHECKIN_ORIGIN') && origin !== env.CHECKIN_ORIGIN) throw new Error('CHECKIN_ORIGIN is managed by the environment. Update it there first.');
    let token;
    if (rotate || !effective.CHECKIN_TOKEN_SHA256) {
      token = randomBytes(32).toString('hex');
      effective.CHECKIN_TOKEN_SHA256 = createHash('sha256').update(token).digest('hex');
      output = setValue(output, 'CHECKIN_TOKEN_SHA256', effective.CHECKIN_TOKEN_SHA256);
    }
    if (!effective.CHECKIN_SESSION_SECRET) {
      effective.CHECKIN_SESSION_SECRET = randomBytes(32).toString('hex');
      output = setValue(output, 'CHECKIN_SESSION_SECRET', effective.CHECKIN_SESSION_SECRET);
    }
    effective.CHECKIN_ORIGIN = chosenOrigin;
    validateEnvironment({ ...effective, NODE_ENV: env.NODE_ENV || 'development' });
    if (origin || !effective.CHECKIN_ORIGIN || !values.CHECKIN_ORIGIN && !Object.hasOwn(env, 'CHECKIN_ORIGIN')) output = setValue(output, 'CHECKIN_ORIGIN', chosenOrigin);
    if (output !== text) {
      temporary = resolve(dirname(path), `.checkin-config-${randomBytes(12).toString('hex')}`);
      writeFileSync(temporary, output, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path);
      temporary = undefined;
    }
    if (existsSync(path)) chmodSync(path, 0o600);
    return { token, changed: output !== text };
  } finally {
    if (temporary) { try { unlinkSync(temporary); } catch {} }
    closeSync(lockFD);
    unlinkSync(lock);
  }
}

export async function main(args = process.argv.slice(2)) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { config: { type: 'string' }, origin: { type: 'string' } } });
    const command = positionals[0];
    if (positionals.length !== 1 || !['setup', 'doctor', 'rotate'].includes(command) || (command !== 'setup' && values.origin)) throw new Error('Use setup [--origin URL] [--config PATH], doctor [--config PATH], or rotate [--config PATH].');
    if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('Use Node 24: run nvm use 24.');
    const path = values.config || process.env.CHECKIN_CONFIG_FILE || defaultConfigPath;
    if (command === 'doctor') {
      const env = loadEnvironment({ configPath: path });
      const config = await checkReadiness({ ...env, NODE_ENV: env.NODE_ENV || 'development' });
      console.log(`Ready: Node 24, configuration and JPEG decoder. Origin: ${config.origin}`);
      console.log('Production requires HTTPS. Camera and location permission are granted in your browser.');
    } else {
      const result = configureCredentials({ path, origin: values.origin, rotate: command === 'rotate' });
      console.log(result.changed ? 'Private configuration saved.' : 'Existing credentials preserved. No changes made.');
      if (result.token) console.log(`Login token (save privately; shown once):\n${result.token}`);
      else console.log('Use your existing login token. If lost, run npm run token:rotate.');
      if (result.changed) console.log('Restart the running app to load changes. Owner token rotation invalidates owner sessions.');
    }
    return 0;
  } catch (error) {
    // Only our categorical configuration errors are printed; never dump exception objects or env.
    console.error(error instanceof Error && !('code' in error) ? error.message : 'Setup failed. Check arguments, configuration path and permissions.');
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
