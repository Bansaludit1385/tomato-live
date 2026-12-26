import Redis from 'ioredis';
import { config } from './config.js';

export const newRedis = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });
export const redis = newRedis();
