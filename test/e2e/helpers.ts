import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import Redis from 'ioredis';
import { AppModule } from '../../src/app.module';
import { configureHttp } from '../../src/shared/http/bootstrap';
import { DATA_SOURCE, REDIS } from '../../src/shared/infrastructure/tokens';
import { mintToken } from '../../scripts/token-factory';

export async function bootApi(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = configureHttp(moduleRef.createNestApplication({ bufferLogs: true }));
  await app.init();
  return app;
}

/** Conexión de administración SOLO para pruebas (limpiar y verificar). La app nunca la usa. */
let adminDs: DataSource | null = null;
export async function adminDb(): Promise<DataSource> {
  if (!adminDs) {
    adminDs = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: process.env.DB_NAME,
      username: process.env.TEST_ADMIN_DB_USER,
      password: process.env.TEST_ADMIN_DB_PASSWORD,
      extra: { max: 2 },
    }).initialize();
  }
  return adminDs;
}
afterAll(async () => {
  await adminDs?.destroy();
  adminDs = null;
});

/** Deja la base y Redis (base 1) limpias. TRUNCATE no dispara el trigger de audit_log. */
export async function resetState(app: INestApplication): Promise<void> {
  const ds = await adminDb();
  await ds.query(`TRUNCATE payment_confirmation, webhook_event, payment, payment_link_dispatch, payment_link_status_history,
    payment_link, customer, idempotency_key, outbox_event, audit_log CASCADE`);
  await app.get<Redis>(REDIS).flushdb();
}

/** Consultas de verificación con la conexión de administración (no con la de la app). */
export const db = (_app?: INestApplication) => ({
  query: async (sql: string, params?: unknown[]) => (await adminDb()).query(sql, params),
});
export const appDb = (app: INestApplication) => app.get<DataSource>(DATA_SOURCE);

export const auth = (roles: string[], merchantId = 'm-42', extra: Record<string, unknown> = {}) =>
  `Bearer ${mintToken({ merchantId, roles, ...extra })}`;

export const newKey = () => randomUUID();

export const paymentBody = (over: Record<string, unknown> = {}) => ({
  merchantId: 'm-42',
  amount: 15000,
  currency: 'MXN',
  reference: `ord-${randomUUID().slice(0, 8)}`,
  cardToken: 'tok_approve',
  ...over,
});

export async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`Condición no cumplida en ${timeoutMs} ms. Último valor: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
