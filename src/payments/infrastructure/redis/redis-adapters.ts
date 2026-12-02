import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { DATA_SOURCE, REDIS } from '../../../shared/infrastructure/tokens';
import { IdempotencyCache, MerchantDirectory, MerchantInfo, StoredResponse } from '../../application/ports';

const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
const MERCHANT_TTL_SECONDS = 300;

/**
 * Atajo de idempotencia en Redis. Toda falla de Redis se traga y se registra:
 * el flujo sigue contra PostgreSQL, que es la garantía real (respuesta C1 del README).
 */
@Injectable()
export class RedisIdempotencyCache implements IdempotencyCache {
  private readonly logger = new Logger(RedisIdempotencyCache.name);
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  private key(merchantId: string, key: string) {
    return `idem:${merchantId}:${key}`; // el comercio va en la llave: dos comercios pueden usar la misma idempotency key
  }

  async get(merchantId: string, key: string) {
    try {
      const raw = await this.redis.get(this.key(merchantId, key));
      return raw ? (JSON.parse(raw) as { requestHash: string; response: StoredResponse }) : null;
    } catch (e) {
      this.logger.warn(`Cache de idempotencia no disponible: ${(e as Error).message}`);
      return null;
    }
  }

  async set(merchantId: string, key: string, value: { requestHash: string; response: StoredResponse }) {
    try {
      await this.redis.set(this.key(merchantId, key), JSON.stringify(value), 'EX', IDEMPOTENCY_TTL_SECONDS);
    } catch (e) {
      this.logger.warn(`No se pudo guardar en cache: ${(e as Error).message}`);
    }
  }
}

/**
 * Cache-aside para los datos del comercio (cambian poco y se leen en cada cobro).
 * Patrón Decorator/Proxy: misma interfaz que leer de la base, con un atajo delante.
 */
@Injectable()
export class CachedMerchantDirectory implements MerchantDirectory {
  private readonly logger = new Logger(CachedMerchantDirectory.name);
  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(DATA_SOURCE) private readonly ds: DataSource,
  ) {}

  async get(merchantId: string): Promise<MerchantInfo | null> {
    const cacheKey = `merchant:${merchantId}`;
    try {
      const hit = await this.redis.get(cacheKey);
      if (hit) return JSON.parse(hit) as MerchantInfo;
    } catch (e) {
      this.logger.warn(`Cache de comercios no disponible: ${(e as Error).message}`);
    }

    const rows = await this.ds.query(
      `SELECT m.merchant_id, m.trade_name, m.fee_bps, m.status, mp.provider_id
         FROM merchant m JOIN merchant_provider mp ON mp.merchant_id = m.merchant_id AND mp.is_default
        WHERE m.merchant_id = $1`,
      [merchantId],
    );
    if (!rows[0]) return null;
    const r = rows[0];
    const info: MerchantInfo = { id: r.merchant_id, name: r.trade_name, feeBps: r.fee_bps, status: r.status, defaultProviderId: Number(r.provider_id) };
    try {
      await this.redis.set(cacheKey, JSON.stringify(info), 'EX', MERCHANT_TTL_SECONDS);
    } catch {
      /* sin cache también funciona */
    }
    return info;
  }
}
