import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { checkReadiness, loadEnvironment } from '../src/lib/runtime-config.mjs';

const mode = process.argv[2];
try {
  if (!['dev', 'start'].includes(mode)) throw new Error('Use npm run dev or npm start.');
  const env = loadEnvironment();
  env.NODE_ENV = process.env.NODE_ENV || (mode === 'dev' ? 'development' : 'production');
  await checkReadiness(env);
  console.log('Configuration and JPEG decoder ready.');
  const require = createRequire(import.meta.url);
  const args = mode === 'dev'
    ? [resolve(dirname(require.resolve('astro/package.json')), require('astro/package.json').bin.astro), 'dev', '--host', '127.0.0.1', ...process.argv.slice(3)]
    : ['dist/server/entry.mjs'];
  const child = spawn(process.execPath, args, { env, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', () => { console.error('Could not start the app. Check the installation and build.'); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
