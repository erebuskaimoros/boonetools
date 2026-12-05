import { closePool } from './db/pool.js';
import { createVoteLiveWorker } from './shared/vote-live-worker.js';

const worker = createVoteLiveWorker({
  log: (message) => {
    const timestamp = new Date().toISOString().slice(11, 19);
    console.log(`[${timestamp}] [vote-live-worker] ${message}`);
  }
});

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[vote-live-worker] Received ${signal}, shutting down...`);
  try {
    await worker.stop();
  } finally {
    await closePool().catch(() => {});
    process.exit(0);
  }
}

process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});

worker.start().catch((error) => {
  console.error(`[vote-live-worker] Fatal startup error: ${error?.message || error}`);
  process.exit(1);
});
