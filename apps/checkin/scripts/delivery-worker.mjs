import { setTimeout as delay } from 'node:timers/promises';
import { loadEnvironment, validateEnvironment } from '../src/lib/runtime-config.mjs';
import { EventStore } from '../src/lib/events.mjs';
import { deliverOne } from '../src/lib/delivery.mjs';

process.umask(0o077);
let store;
const abort = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => abort.abort());
try {
  const config = validateEnvironment(loadEnvironment());
  if (!config.integration) throw new Error('Delivery is not configured.');
  store = new EventStore(config.dataDir);
  while (!abort.signal.aborted) {
    const sent = await deliverOne(store, config.integration, { signal: abort.signal });
    if (!sent) await delay(1000, undefined, { signal: abort.signal });
  }
} catch (error) {
  if (!abort.signal.aborted) {
    console.error('Check-in delivery worker stopped. Check configuration and storage permissions.');
    process.exitCode = 1;
  }
} finally { store?.close(); }
