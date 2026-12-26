import { Worker } from 'bullmq';
import { newRedis } from './redis.js';
import { config } from './config.js';
import { dispatch, expireOffer, sweep } from './dispatch.js';
import { pruneOffline } from './locations.js';

export function startWorker() {
  const worker = new Worker('dispatch',
    (job) => (job.name === 'expire' ? expireOffer(job.data.offerId) : dispatch(job.data.orderId)),
    { connection: newRedis(), concurrency: 10 });
  worker.on('failed', (job, err) => console.error('job failed', job?.name, err.message));
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await pruneOffline(); await sweep(); } catch (e) { console.error('sweep', e.message); }
    busy = false;
  }, config.sweepMs);
  return async () => { clearInterval(timer); await worker.close(); };
}
