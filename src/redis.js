// Shared Redis client for rate limiting and click buffering.
// Fails fast (50 ms commandTimeout, no offline queue) so a dead or slow Redis
// never hangs HTTP requests; callers catch errors and degrade gracefully.
const Redis = require('ioredis');

const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  commandTimeout: 50,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  connectTimeout: 1000,
  retryStrategy: (times) => Math.min(times * 200, 2000),
});

let lastLog = 0;
function logRedisError(where, e) {
  const now = Date.now();
  if (now - lastLog > 10_000) {
    lastLog = now;
    console.error(`[redis:${where}] ${e.message}`);
  }
}

redis.on('error', (e) => logRedisError('connection', e));

module.exports = { redis, logRedisError };
