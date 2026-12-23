import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import Redis, { type RedisOptions } from 'ioredis';
import { setTimeout as wait } from 'timers/promises';
import { INTERACTIVE_ONLY } from '../../common/interactive-only';
import { IntegrationErrorReporter } from '../error-log/integration-error-reporter';

export const PUBLIC_INTAKE_REDIS_CLIENT = Symbol('PUBLIC_INTAKE_REDIS_CLIENT');

/** K-EK-15: sunucu günlüğünde ve hata kayıtlarında aranan sabit kod. */
const PUBLIC_INTAKE_REDIS_DOWN = 'PUBLIC_INTAKE_REDIS_DOWN';
const REDIS_DOWN_MESSAGE =
  'Redis kullanılamıyor. Müvekkiller bilgi formunu açamaz ve gönderemez. Redis servisini denetleyin; servis düzelince form kendiliğinden açılır.';

const KEY_PREFIX = 'hukuk:client-intake:rate-limit:v1';
const HASH_KEY = /^[a-f0-9]{64}$/;

const CONSUME_SCRIPT = `
local function hit(key, windowMs)
  local count = redis.call('INCR', key)
  if count == 1 then
    redis.call('PEXPIRE', key, windowMs)
  end
  return count, redis.call('PTTL', key)
end

local ipCount, ipTtl = hit(KEYS[1], ARGV[1])
local tokenCount, tokenTtl = hit(KEYS[2], ARGV[1])
local allowed = 0
if ipCount <= tonumber(ARGV[2]) and tokenCount <= tonumber(ARGV[3]) then
  allowed = 1
end
return { allowed, ipCount, tokenCount, math.max(ipTtl, tokenTtl) }
`;

export interface PublicIntakeRateLimitResult {
  allowed: boolean;
  ipCount: number;
  tokenCount: number;
  retryAfterMs: number;
}

export interface PublicIntakeRateLimitInput {
  ipHash: string;
  tokenHash: string;
  windowMs: number;
  ipMax: number;
  tokenMax: number;
}

/**
 * Repo topolojisi: staging REDIS_URL verir; production compose aynı ağdaki `redis`
 * servisini zorunlu dependency yapar; local compose Redis'i localhost:6379'da yayımlar.
 */
export function resolvePublicIntakeRedisUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PUBLIC_INTAKE_REDIS_URL || env.REDIS_URL;
  const url = explicit || (env.NODE_ENV === 'production' ? 'redis://redis:6379' : 'redis://127.0.0.1:6379');
  if (!/^rediss?:\/\//.test(url)) {
    throw new Error('PUBLIC_INTAKE_REDIS_URL must use redis:// or rediss://');
  }
  return url;
}

export function createPublicIntakeRedisClient(
  retryStrategy: RedisOptions['retryStrategy'] = (attempt) => Math.min(attempt * 100, 1_000),
): Redis {
  const client = new Redis(resolvePublicIntakeRedisUrl(), {
    lazyConnect: true,
    connectTimeout: 1_000,
    maxRetriesPerRequest: 1,
    // Bağlantıyı kabul edip yanıt vermeyen Redis form isteğini askıda bırakmaz; istek 503 ile kapanır.
    commandTimeout: 3_000,
    retryStrategy,
  });
  // Komut hatası guard tarafından fail-closed HTTP sonucuna çevrilir; EventEmitter
  // `error` event'inin process'i düşürmesi engellenir, credential/URL loglanmaz.
  client.on('error', () => undefined);
  return client;
}

/**
 * K-EK-15: Redis formun ihtiyacını karşılıyor mu? Formun sınır işlemi, bir saniyede kendiliğinden silinen rastgele
 * anahtarlarla bir kez çalışır; bağlanabilmek yetmez (dolu bellek ya da salt okunur kopya da formu kapatır).
 * Tek deneme yapılır ve bağlantı kapanır; Redis yokken sürekli yeniden bağlanma döngüsü başlamaz.
 */
export async function isPublicIntakeRedisReady(): Promise<boolean> {
  const redis = createPublicIntakeRedisClient(() => null);
  const key = () => `${KEY_PREFIX}:check:${randomUUID()}`;
  try {
    await redis.eval(CONSUME_SCRIPT, 2, key(), key(), 1_000, 1, 1);
    return true;
  } catch {
    return false;
  } finally {
    redis.disconnect();
  }
}

/** Redis Lua ile IP + token penceresini tek atomik adımda tüketir. */
@Injectable()
export class PublicIntakeRateLimitStore implements OnModuleDestroy {
  private readonly logger = new Logger(PublicIntakeRateLimitStore.name);
  private readonly stopped = new AbortController();

  constructor(
    @Inject(PUBLIC_INTAKE_REDIS_CLIENT) private readonly redis: Redis,
    @Optional() private readonly errorReporter?: IntegrationErrorReporter,
  ) {}

  /**
   * K-EK-15: Redis durunca, bir müvekkil 503 almadan uyarı üretir; her kesintide bir kez. `main.ts` başlatır,
   * testler ve betikler Redis'e bağlanmaz.
   */
  async watch(everyMs = 30_000): Promise<void> {
    const { signal } = this.stopped;
    let ready = true;
    while (!signal.aborted) {
      const now = await isPublicIntakeRedisReady();
      if (now !== ready && !signal.aborted) await this.report(now);
      ready = now;
      await wait(everyMs, undefined, { signal }).catch(() => undefined);
    }
  }

  private async report(ready: boolean): Promise<void> {
    if (ready) {
      this.logger.log('PUBLIC_INTAKE_REDIS_UP: Redis yeniden kullanılabiliyor; müvekkil bilgi formu açık.');
      return;
    }
    this.logger.warn(`${PUBLIC_INTAKE_REDIS_DOWN}: ${REDIS_DOWN_MESSAGE}`);
    // Yalnız etkileşimli kipte zamanlanmış iş veritabanına yazmaz; uyarı sunucu günlüğünde kalır.
    if (INTERACTIVE_ONLY) return;
    await this.errorReporter?.report({
      source: 'API',
      operation: 'publicIntake.redis',
      level: 'WARN',
      error: { message: REDIS_DOWN_MESSAGE },
      metadata: { safeErrorCode: PUBLIC_INTAKE_REDIS_DOWN },
    });
  }

  async consume(input: PublicIntakeRateLimitInput): Promise<PublicIntakeRateLimitResult> {
    this.assertInput(input);
    const raw = (await this.redis.eval(
      CONSUME_SCRIPT,
      2,
      `${KEY_PREFIX}:ip:${input.ipHash}`,
      `${KEY_PREFIX}:token:${input.tokenHash}`,
      input.windowMs,
      input.ipMax,
      input.tokenMax,
    )) as unknown;

    if (!Array.isArray(raw) || raw.length !== 4) {
      throw new Error('PUBLIC_INTAKE_RATE_LIMIT_INVALID_REDIS_RESULT');
    }
    const [allowed, ipCount, tokenCount, retryAfterMs] = raw.map(Number);
    if (![allowed, ipCount, tokenCount, retryAfterMs].every(Number.isFinite)) {
      throw new Error('PUBLIC_INTAKE_RATE_LIMIT_INVALID_REDIS_RESULT');
    }
    return {
      allowed: allowed === 1,
      ipCount,
      tokenCount,
      retryAfterMs: Math.max(0, retryAfterMs),
    };
  }

  onModuleDestroy(): void {
    this.stopped.abort();
    this.redis.disconnect(false);
  }

  private assertInput(input: PublicIntakeRateLimitInput): void {
    if (!HASH_KEY.test(input.ipHash) || !HASH_KEY.test(input.tokenHash)) {
      throw new Error('PUBLIC_INTAKE_RATE_LIMIT_KEY_MUST_BE_SHA256');
    }
    for (const value of [input.windowMs, input.ipMax, input.tokenMax]) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error('PUBLIC_INTAKE_RATE_LIMIT_CONFIG_INVALID');
      }
    }
  }
}
