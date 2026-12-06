import { loadEnvironment, validateEnvironment } from '../src/lib/runtime-config.mjs';
import { EventStore, publicStatus, UUID } from '../src/lib/events.mjs';

process.umask(0o077);
const [command, id] = process.argv.slice(2);
let store;
try {
  if (!['status', 'retry'].includes(command) || !UUID.test(id || '') || process.argv.length !== 4) {
    throw new Error('Use: npm run events -- status|retry EVENT_ID');
  }
  const config = validateEnvironment(loadEnvironment());
  store = new EventStore(config.dataDir);
  if (!store.get(id)) throw new Error('Event not found.');
  if (command === 'retry') {
    if (!config.integration) throw new Error('Configure OpenClaw delivery before retrying.');
    if (!store.requeue(id)) throw new Error('Event is being delivered; retry after its lease expires.');
  }
  console.log(JSON.stringify(publicStatus(store.get(id)), null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { store?.close(); }
