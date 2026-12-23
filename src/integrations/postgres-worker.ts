import { parentPort } from 'node:worker_threads';
import { PGlite } from '@electric-sql/pglite';

// Only the owning thread can reach this in-memory PostgreSQL wire endpoint.
const db = await PGlite.create();
parentPort!.on('message', async (bytes: Uint8Array | null) => {
  if (!bytes) {
    await db.close();
    parentPort!.close();
    return;
  }
  const response = await db.execProtocolRaw(bytes);
  parentPort!.postMessage(response);
});
parentPort!.postMessage('ready');
