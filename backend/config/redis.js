const logger = require('../utils/logger');
const { CircuitBreaker } = require('../utils/circuit-breaker');
const { getConfig } = require('./third-party-api-config');

let redisClient = null;
let inMemoryCache = null;
let useInMemory = true;
let redisConfigured = false;
let initializationPromise = null;

const config = getConfig('redis');
const cbConfig = config?.circuitBreaker || {};
const circuitBreaker = new CircuitBreaker({
  serviceName: 'Redis',
  ...cbConfig,
});

const CONNECTION_TIMEOUT_MS = Math.max(
  1000,
  Number.parseInt(process.env.REDIS_CONNECT_TIMEOUT || '5000', 10) || 5000
);

class InMemoryCache {
  constructor() {
    this.cache = new Map();
    this.timers = new Map();
  }

  async get(key) {
    return this.cache.get(key) ?? null;
  }

  async set(key, value, ttl = 3600) {
    const seconds = Number.isFinite(Number(ttl)) ? Math.max(0, Number(ttl)) : 3600;
    if (this.timers.has(key)) clearTimeout(this.timers.get(key));

    if (seconds === 0) {
      await this.delete(key);
      return;
    }

    this.cache.set(key, value);
    const timer = setTimeout(() => {
      this.cache.delete(key);
      this.timers.delete(key);
    }, seconds * 1000);

    // Expiration timers must not keep a test process or worker alive.
    if (typeof timer.unref === 'function') timer.unref();
    this.timers.set(key, timer);
  }

  async delete(key) {
    this.cache.delete(key);
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    this.timers.delete(key);
  }

  async deletePattern(pattern) {
    // Convert Redis-style * wildcards to a safely escaped regular expression.
    const escaped = String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`^${escaped.replace(/\*/g, '.*')}$`);
    const keys = Array.from(this.cache.keys()).filter((key) => regex.test(key));
    await Promise.all(keys.map((key) => this.delete(key)));
    return keys.length;
  }

  async clear() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.cache.clear();
    this.timers.clear();
  }
}

inMemoryCache = new InMemoryCache();

function switchToMemoryFallback(reason) {
  useInMemory = true;
  if (reason) {
    logger.warn('[Redis] In-memory fallback enabled', {
      reason: reason.message || String(reason),
      configured: redisConfigured,
    });
  }
}

async function destroyClient(client) {
  if (!client) return;
  try {
    // node-redis v6 exposes destroy(); it closes the socket without reconnecting.
    if (typeof client.destroy === 'function') {
      client.destroy();
    } else if (client.isOpen && typeof client.quit === 'function') {
      await client.quit();
    }
  } catch (error) {
    logger.debug('[Redis] Client cleanup failed', { error: error.message });
  }
}

async function initializeRedis() {
  if (redisClient?.isReady) {
    useInMemory = false;
    return redisClient;
  }
  if (initializationPromise) return initializationPromise;

  initializationPromise = (async () => {
    const redisUrl = (process.env.REDIS_URL || '').trim();
    const nodeEnv = process.env.NODE_ENV || 'development';
    redisConfigured = Boolean(redisUrl);

    if (!redisUrl) {
      if (nodeEnv === 'production') {
        const error = new Error('[Redis] REDIS_URL is required in production.');
        logger.error(error.message);
        throw error;
      }
      switchToMemoryFallback();
      logger.info('[Redis] REDIS_URL absent; using in-memory cache.');
      return null;
    }

    let candidate = null;
    let timeoutHandle = null;

    try {
      const redis = require('redis');
      logger.info('[Redis] Connecting to configured Redis endpoint.');

      candidate = redis.createClient({
        url: redisUrl,
        socket: {
          connectTimeout: CONNECTION_TIMEOUT_MS,
          // Do not keep retrying an invalid/unreachable DNS endpoint in CI or at startup.
          reconnectStrategy: false,
        },
        disableOfflineQueue: true,
      });

      candidate.on('error', (error) => {
        // The listener prevents node-redis EventEmitter errors from becoming unhandled.
        logger.warn('[Redis] Client error', {
          error: error.message,
          code: error.code,
          syscall: error.syscall,
        });
        if (redisClient === candidate && !candidate.isReady) {
          switchToMemoryFallback(error);
        }
      });

      candidate.on('ready', () => {
        if (redisClient === candidate) {
          useInMemory = false;
          logger.info('[Redis] Connection ready.');
        }
      });

      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error(`Redis connection timeout after ${CONNECTION_TIMEOUT_MS}ms`)),
          CONNECTION_TIMEOUT_MS + 1000
        );
        if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();
      });

      await Promise.race([candidate.connect(), timeoutPromise]);
      if (timeoutHandle) clearTimeout(timeoutHandle);

      redisClient = candidate;
      useInMemory = false;
      logger.info('[Redis] Initialized successfully.');
      return redisClient;
    } catch (error) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      await destroyClient(candidate);
      if (redisClient === candidate) redisClient = null;

      switchToMemoryFallback(error);
      if (nodeEnv === 'production') {
        logger.error('[Redis] Connection failed in production; startup cannot continue.', {
          error: error.message,
          code: error.code,
        });
        throw new Error(`[Redis] Unable to connect to configured Redis: ${error.message}`);
      }

      logger.warn('[Redis] Connection unavailable; continuing with in-memory cache outside production.', {
        error: error.message,
        code: error.code,
      });
      return null;
    }
  })();

  try {
    return await initializationPromise;
  } finally {
    initializationPromise = null;
  }
}

async function get(key) {
  if (useInMemory || !redisClient?.isReady) return inMemoryCache.get(key);

  try {
    return await circuitBreaker.execute(async () => {
      const value = await redisClient.get(key);
      if (value === null) return null;
      try { return JSON.parse(value); } catch { return value; }
    });
  } catch (error) {
    switchToMemoryFallback(error);
    return inMemoryCache.get(key);
  }
}

async function set(key, value, ttl = 3600) {
  if (useInMemory || !redisClient?.isReady) return inMemoryCache.set(key, value, ttl);

  try {
    await circuitBreaker.execute(async () => {
      const serialized = typeof value === 'string' ? value : JSON.stringify(value);
      const seconds = Math.max(1, Math.floor(Number(ttl) || 3600));
      await redisClient.setEx(key, seconds, serialized);
    });
  } catch (error) {
    switchToMemoryFallback(error);
    await inMemoryCache.set(key, value, ttl);
  }
}

async function deleteKey(key) {
  if (useInMemory || !redisClient?.isReady) return inMemoryCache.delete(key);

  try {
    await circuitBreaker.execute(() => redisClient.del(key));
  } catch (error) {
    switchToMemoryFallback(error);
    await inMemoryCache.delete(key);
  }
}

async function deletePattern(pattern) {
  if (useInMemory || !redisClient?.isReady) return inMemoryCache.deletePattern(pattern);

  try {
    return await circuitBreaker.execute(async () => {
      const keys = await redisClient.keys(pattern);
      if (keys.length) await redisClient.del(keys);
      return keys.length;
    });
  } catch (error) {
    switchToMemoryFallback(error);
    return inMemoryCache.deletePattern(pattern);
  }
}

async function clear() {
  if (useInMemory || !redisClient?.isReady) return inMemoryCache.clear();

  try {
    await circuitBreaker.execute(() => redisClient.flushDb());
  } catch (error) {
    switchToMemoryFallback(error);
    await inMemoryCache.clear();
  }
}

async function disconnect() {
  const client = redisClient;
  redisClient = null;
  initializationPromise = null;
  useInMemory = true;

  await destroyClient(client);
  if (inMemoryCache) await inMemoryCache.clear();
  circuitBreaker.reset();
  logger.info('[Redis] Disconnected; in-memory fallback is active.');
}

async function healthCheck() {
  if (useInMemory || !redisClient?.isReady) {
    if (redisConfigured) {
      return {
        status: 'degraded',
        mode: 'in-memory-fallback',
        message: 'Redis is configured but unavailable; in-memory cache is active.',
      };
    }
    return {
      status: 'ok',
      mode: 'in-memory-fallback',
      message: 'In-memory cache active; Redis is not configured.',
    };
  }

  try {
    await redisClient.ping();
    return { status: 'ok', mode: 'redis', message: 'Redis cache active.' };
  } catch (error) {
    switchToMemoryFallback(error);
    return {
      status: 'degraded',
      mode: 'in-memory-fallback',
      message: `Redis unavailable: ${error.message}`,
    };
  }
}

module.exports = {
  initializeRedis,
  get,
  set,
  deleteKey,
  deletePattern,
  clear,
  disconnect,
  healthCheck,
  circuitBreaker,
  get isRedisConfigured() {
    return redisConfigured;
  },
};
      
