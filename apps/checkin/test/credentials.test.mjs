import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { configureCredentials } from '../scripts/credentials.mjs';
import { loadEnvironment, validateEnvironment, checkReadiness } from '../src/lib/runtime-config.mjs';
import { createSession, readSession, validToken } from '../src/lib/security.mjs';

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'checkin-credentials-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, '.env');
}

test('setup creates private credentials once and preserves them on rerun', t => {
  const path = temporary(t);
  const result = configureCredentials({ path, env: {} });
  assert.match(result.token, /^[a-f0-9]{64}$/);
  const contents = readFileSync(path, 'utf8');
  assert.ok(!contents.includes(result.token));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const config = validateEnvironment(loadEnvironment({ configPath: path, env: {} }));
  assert.equal(config.origin, 'http://localhost:4321');
  assert.equal(validToken(result.token, config), true);
  assert.deepEqual(configureCredentials({ path, env: {} }), { token: undefined, changed: false });
  assert.equal(readFileSync(path, 'utf8'), contents);
});

test('setup fills empty credentials, preserves unrelated settings and allows explicit production origin', t => {
  const path = temporary(t);
  writeFileSync(path, '# Keep this comment\nOTHER_SETTING=preserved\nCHECKIN_TOKEN_SHA256=\nCHECKIN_SESSION_SECRET=\n');
  configureCredentials({ path, env: {}, origin: 'https://checkin.example.com' });
  const text = readFileSync(path, 'utf8');
  assert.match(text, /OTHER_SETTING=preserved/);
  assert.match(text, /# Keep this comment/);
  assert.equal(validateEnvironment(loadEnvironment({ configPath: path, env: { NODE_ENV: 'production' } })).origin, 'https://checkin.example.com');
});

test('malformed, conflicting, and externally managed rotation credentials fail without leaking secrets', t => {
  const path = temporary(t);
  const original = configureCredentials({ path, env: {} });
  const text = readFileSync(path, 'utf8');
  assert.throws(() => loadEnvironment({ configPath: path, env: { CHECKIN_TOKEN_SHA256: 'private-value' } }), error => error.message.includes('conflicts') && !error.message.includes('private-value'));
  const env = loadEnvironment({ configPath: path, env: {} });
  assert.throws(() => configureCredentials({ path, env, rotate: true }), /environment variable/);
  assert.equal(readFileSync(path, 'utf8'), text);
  writeFileSync(path, 'CHECKIN_TOKEN_SHA256=private-invalid-value\n');
  assert.throws(() => configureCredentials({ path, env: {} }), error => error.message.includes('malformed') && !error.message.includes('private-invalid-value'));
  assert.ok(original.token);
});

test('explicit rotation changes only token configuration and invalidates existing sessions', t => {
  const path = temporary(t);
  const initial = configureCredentials({ path, env: {} });
  const before = validateEnvironment(loadEnvironment({ configPath: path, env: {} }));
  const request = new Request(before.origin, { headers: { Cookie: `checkin_session=${createSession(before)}` } });
  const rotated = configureCredentials({ path, env: {}, rotate: true });
  const after = validateEnvironment(loadEnvironment({ configPath: path, env: {} }));
  assert.equal(after.secret, before.secret);
  assert.notEqual(rotated.token, initial.token);
  assert.equal(validToken(initial.token, after), false);
  assert.equal(validToken(rotated.token, after), true);
  assert.equal(readSession(request, after), null);
});

test('doctor validates readiness without printing configured secrets; startup fails before listening when unconfigured', async t => {
  const path = temporary(t);
  const created = configureCredentials({ path, env: {} });
  const env = loadEnvironment({ configPath: path, env: {} });
  await checkReadiness(env);
  const command = spawnSync(process.execPath, ['scripts/credentials.mjs', 'doctor', '--config', path], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  assert.equal(command.status, 0);
  for (const secret of [created.token, env.CHECKIN_TOKEN_SHA256, env.CHECKIN_SESSION_SECRET]) assert.ok(!command.stdout.includes(secret) && !command.stderr.includes(secret));
  const failed = spawnSync(process.execPath, ['scripts/run.mjs', 'start'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { PATH: process.env.PATH, CHECKIN_CONFIG_FILE: `${path}.absent` },
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /npm run setup/);
  const dev = spawnSync(process.execPath, ['scripts/run.mjs', 'dev', '--help'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH, CHECKIN_CONFIG_FILE: path, ASTRO_TELEMETRY_DISABLED: '1' },
  });
  assert.equal(dev.status, 0, 'Development startup must resolve the installed Astro CLI correctly.');
});
