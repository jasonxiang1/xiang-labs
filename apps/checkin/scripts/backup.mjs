import { DatabaseSync, backup } from 'node:sqlite';
import { chmodSync, closeSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { loadEnvironment } from '../src/lib/runtime-config.mjs';

// Open read-only and use SQLite's online backup API so committed WAL records are
// included. Do not instantiate EventStore here: backup must precede migration.
export async function backupDatabase(directory, output) {
  const path = output || join(directory, 'backups', `attendance-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.sqlite`);
  const source = new DatabaseSync(join(directory, 'events.sqlite'), { readOnly: true, timeout: 5000 });
  let created = false;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'wx', 0o600));
    created = true;
    await backup(source, path);
    chmodSync(path, 0o600);
    return path;
  } catch (error) {
    if (created) { try { unlinkSync(path); } catch {} }
    throw error;
  } finally { source.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  try {
    const { values } = parseArgs({ options: { output: { type: 'string' } } });
    const env = loadEnvironment();
    const path = await backupDatabase(resolve(env.CHECKIN_DATA_DIR || '.data'), values.output && resolve(values.output));
    console.log(`Consistent attendance backup saved: ${path}`);
  } catch { console.error('Backup failed. Check the data path, existing output file and storage permissions. No migration was run.'); process.exitCode = 1; }
}
