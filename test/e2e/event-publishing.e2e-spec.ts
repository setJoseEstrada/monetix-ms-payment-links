import { INestApplication } from '@nestjs/common';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import Redis from 'ioredis';
import { Kafka, logLevel } from 'kafkajs';
import request from 'supertest';
import { BackgroundJobs } from '../../src/payments/infrastructure/jobs/background-jobs';
import { REDIS } from '../../src/shared/infrastructure/tokens';
import { auth, bootApi, db, eventually, newKey, paymentBody, resetState } from './helpers';

/**
 * Lado PRODUCTOR con Kafka real: cobro -> outbox -> relay -> payment.status-changed.
 * Lo que pase después (settlement, conciliación, antifraude) es de cada consumidor;
 * aquí se verifica que lo publicado cumpla el contrato v2.
 */
describe('Publicación de payment.status-changed v2 (e2e)', () => {
  let api: INestApplication;
  const kafka = new Kafka({ clientId: 'e2e', logLevel: logLevel.NOTHING, brokers: process.env.KAFKA_BROKERS!.split(',') });
  const consumer = kafka.consumer({ groupId: `e2e-producer-${randomUUID()}` });
  const received: Array<{ payload: any; headers: Record<string, string>; key: string }> = [];
  const validate = (() => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    return ajv.compile(JSON.parse(readFileSync('contracts/payment-status-changed.v2.schema.json', 'utf8')));
  })();

  beforeAll(async () => {
    api = await bootApi();
    await resetState(api);
    await consumer.connect();
    await consumer.subscribe({ topic: 'payment.status-changed', fromBeginning: false });
    const joined = new Promise<void>((r) => consumer.on(consumer.events.GROUP_JOIN, () => r()));
    await consumer.run({
      eachMessage: async ({ message }) => {
        received.push({
          payload: JSON.parse(message.value!.toString()),
          key: message.key!.toString(),
          headers: Object.fromEntries(Object.entries(message.headers ?? {}).map(([k, v]) => [k, String(v)])),
        });
      },
    });
    await joined;
  });

  afterAll(async () => {
    await db().query(`UPDATE merchant SET fee_bps = 350 WHERE merchant_id = 'm-42'`);
    await consumer.disconnect();
    await api.close();
  });

  const eventFor = (paymentId: string, status: string) =>
    eventually(async () => received.find((m) => m.payload.paymentId === paymentId && m.payload.status === status), Boolean);

  it('el evento cumple el esquema v2, lleva feeBps y continúa la traza HTTP en el header traceparent', async () => {
    const traceId = randomUUID().replace(/-/g, '');
    const res = await request(api.getHttpServer())
      .post('/v1/payments')
      .set('Authorization', auth(['api_client']))
      .set('Idempotency-Key', newKey())
      .set('traceparent', `00-${traceId}-00f067aa0ba902b7-01`)
      .send(paymentBody())
      .expect(201);
    await api.get(BackgroundJobs).relayOutbox();

    const msg = (await eventFor(res.body.id, 'APPROVED'))!;
    expect(validate(msg.payload)).toBe(true);
    expect(msg.payload).toMatchObject({ schemaVersion: 2, feeBps: 350, merchantId: 'm-42' });
    expect(msg.key).toBe(res.body.id);
    expect(msg.headers['schema-version']).toBe('2');
    expect(msg.headers.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    expect(msg.headers.traceparent).not.toContain('00f067aa0ba902b7'); // span propio, no el del cliente
  });

  it('la comisión queda CONGELADA: si el comercio cambia de tarifa, la cancelación viaja con la original', async () => {
    const res = await request(api.getHttpServer())
      .post('/v1/payments').set('Authorization', auth(['api_client'])).set('Idempotency-Key', newKey()).send(paymentBody()).expect(201);

    await db().query(`UPDATE merchant SET fee_bps = 999 WHERE merchant_id = 'm-42'`);
    await api.get<Redis>(REDIS).flushdb(); // sin caché del comercio: la tarifa nueva es visible

    await request(api.getHttpServer()).post(`/v1/payments/${res.body.id}/cancel`).set('Authorization', auth(['gerente'])).expect(200);
    await api.get(BackgroundJobs).relayOutbox();

    const cancelled = (await eventFor(res.body.id, 'CANCELLED'))!;
    expect(cancelled.payload.feeBps).toBe(350);
    const [row] = await db().query(`SELECT fee_bps FROM payment WHERE payment_id = $1`, [res.body.id]);
    expect(row.fee_bps).toBe(350);
  });

  it('un cobro NUEVO después del cambio de tarifa sí usa la tarifa nueva', async () => {
    const res = await request(api.getHttpServer())
      .post('/v1/payments').set('Authorization', auth(['api_client'])).set('Idempotency-Key', newKey()).send(paymentBody()).expect(201);
    await api.get(BackgroundJobs).relayOutbox();
    expect((await eventFor(res.body.id, 'APPROVED'))!.payload.feeBps).toBe(999);
  });

  it('Kafka no disponible para el relay: los eventos se quedan en el outbox (no se pierden)', async () => {
    await request(api.getHttpServer())
      .post('/v1/payments').set('Authorization', auth(['api_client'])).set('Idempotency-Key', newKey()).send(paymentBody({ amount: 1000 })).expect(201);
    const jobs = api.get(BackgroundJobs) as any;
    const original = jobs.publisher;
    jobs.publisher = { publish: async () => { throw new Error('broker caído'); } };
    await expect(jobs.relayOutbox()).rejects.toThrow('broker caído');
    const [{ pending }] = await db().query(`SELECT count(*)::int AS pending FROM outbox_event WHERE published_at IS NULL`);
    expect(pending).toBe(1);
    jobs.publisher = original;
    expect(await jobs.relayOutbox()).toBe(1);
  });
});
