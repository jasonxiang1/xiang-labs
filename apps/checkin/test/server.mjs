import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export async function startBuiltServer(extraEnv = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'checkin-server-'));
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://localhost:${port}`;
  const token = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, ['scripts/run.mjs', 'start'], {
    cwd: new URL('../', import.meta.url), stdio: 'ignore',
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), NODE_ENV: 'development',
      ASTRO_NODE_LOGGING: 'disabled', CHECKIN_ORIGIN: origin,
      CHECKIN_CONFIG_FILE: join(directory, '.env'),
      CHECKIN_DATA_DIR: join(directory, 'data'),
      CHECKIN_OPENCLAW_HOOK_URL: '', CHECKIN_OPENCLAW_HOOK_TOKEN: '',
      CHECKIN_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
      CHECKIN_SESSION_SECRET: randomBytes(32).toString('hex'),
      ...extraEnv,
    },
  });
  const exited = once(child, 'exit');
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
    await rm(directory, { recursive: true, force: true });
  };
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(origin)).ok) return { origin, token, close }; } catch {}
    if (child.exitCode !== null) break;
    await delay(50);
  }
  await close();
  throw new Error('The built server failed to start. Run npm run build and npm run doctor.');
}
