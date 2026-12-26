import { Queue } from 'bullmq';
import { newRedis } from './redis.js';

export const queue = new Queue('dispatch', {
  connection: newRedis(),
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: { type: 'fixed', delay: 500 } },
});
export const enqueueDispatch = (orderId) => queue.add('dispatch', { orderId });
export const enqueueExpiry = (offerId, delay) => queue.add('expire', { offerId }, { delay });
