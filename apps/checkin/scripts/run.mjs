import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { checkReadiness, loadEnvironment } from '../src/lib/runtime-config.mjs';
import { EventStore } from '../src/lib/events.mjs';

const mode = process.argv[2];
process.umask(0o077);
try {
  if (!['dev', 'start'].includes(mode)) throw new Error('Use npm run dev or npm start.');
  const env = loadEnvironment();
  env.NODE_ENV = process.env.NODE_ENV || (mode === 'dev' ? 'development' : 'production');
  const config = await checkReadiness(env);
  const store = new EventStore(config.dataDir);
  store.close();
  console.log(`Configuration, storage and JPEG decoder ready. OpenClaw delivery ${config.integration ? 'enabled' : 'disabled'}.`);
  const require = createRequire(import.meta.url);
  const args = mode === 'dev'
    ? [resolve(dirname(require.resolve('astro/package.json')), require('astro/package.json').bin.astro), 'dev', '--host', '127.0.0.1', ...process.argv.slice(3)]
    : ['dist/server/entry.mjs'];
  const children = [spawn(process.execPath, args, { env, stdio: 'inherit' })];
  if (config.integration) children.push(spawn(process.execPath, ['scripts/delivery-worker.mjs'], { env, stdio: 'inherit' }));
  let stopping = false;
  let forced;
  function stop(code = 0, signal = 'SIGTERM') {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    children.forEach(child => { if (child.exitCode === null) child.kill(signal); });
    forced = setTimeout(() => children.forEach(child => { if (child.exitCode === null) child.kill('SIGKILL'); }), 10000);
    forced.unref();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0, signal));
  for (const child of children) {
    child.on('error', () => { console.error('Could not start check-in processes.'); stop(1); });
    child.on('exit', (code) => { if (!stopping) stop(code ?? 1); });
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
