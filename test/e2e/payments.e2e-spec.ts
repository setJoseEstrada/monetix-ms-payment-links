import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { MAINTENANCE, MaintenanceStore } from '../../src/payments/application/ports';
import { ProcessReversalsUseCase } from '../../src/payments/application/process-reversals.use-case';
import { SimulatedAcquirer } from '../../src/payments/infrastructure/acquirer/simulated-acquirer';
import { auth, bootApi, db, newKey, paymentBody, resetState } from './helpers';

/** Cobros contra PostgreSQL y Redis reales: idempotencia con concurrencia, timeouts, reversos y cancelación. */
describe('POST /v1/payments (e2e)', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let acquirer: SimulatedAcquirer;
  const client = auth(['api_client']);
  const gerente = auth(['gerente']);

  beforeAll(async () => {
    app = await bootApi();
    http = request(app.getHttpServer());
    acquirer = app.get(SimulatedAcquirer);
  });
  beforeEach(async () => {
    await resetState(app);
    acquirer.calls.charge = 0;
    acquirer.calls.reverse = 0;
    acquirer.failNextReversals(0);
  });
  afterAll(() => app.close());

  const pay = (body: object, key = newKey(), token = client) =>
    http.post('/v1/payments').set('Authorization', token).set('Idempotency-Key', key).send(body);

  describe('Idempotencia', () => {
    it('misma llave y mismo cuerpo: misma respuesta, un solo cargo, una sola fila', async () => {
      const key = newKey();
      const body = paymentBody();
      const a = await pay(body, key).expect(201);
      const b = await pay(body, key).expect(201);
      expect(b.body).toEqual(a.body);
      expect(acquirer.calls.charge).toBe(1);
      const [{ count }] = await db(app).query(`SELECT count(*)::int AS count FROM payment`);
      expect(count).toBe(1);
    });

    it('misma llave con otro cuerpo: 422 IDEMPOTENCY_KEY_REUSED', async () => {
      const key = newKey();
      await pay(paymentBody({ reference: 'A-1' }), key).expect(201);
      const res = await pay(paymentBody({ reference: 'A-2' }), key).expect(422);
      expect(res.body.error).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('Redis vaciado entre intentos: PostgreSQL responde el original sin volver a cobrar (C1)', async () => {
      const key = newKey();
      const body = paymentBody();
      const a = await pay(body, key).expect(201);
      await app.get<any>(require('../../src/shared/infrastructure/tokens').REDIS).flushdb();
      const b = await pay(body, key).expect(201);
      expect(b.body.id).toBe(a.body.id);
      expect(acquirer.calls.charge).toBe(1);
    });

    it('20 peticiones SIMULTÁNEAS con la misma llave: un solo cargo; el resto 201 (replay) o 409 (en proceso)', async () => {
      const key = newKey();
      const body = paymentBody();
      const results = await Promise.all(Array.from({ length: 20 }, () => pay(body, key)));
      const statuses = results.map((r) => r.status);
      expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
      expect(acquirer.calls.charge).toBe(1);
      const ids = new Set(results.filter((r) => r.status === 201).map((r) => r.body.id));
      expect(ids.size).toBe(1);
      const [{ count }] = await db(app).query(`SELECT count(*)::int AS count FROM payment`);
      expect(count).toBe(1);
    });
  });

  describe('Timeout del adquirente y reverso', () => {
    const reversals = () => app.get(ProcessReversalsUseCase);

    it('timeout: 202 PENDING_REVERSAL; el worker reversa y queda REVERSED con evento en outbox', async () => {
      const res = await pay(paymentBody({ cardToken: 'tok_timeout' })).expect(202);
      expect(res.body.status).toBe('PENDING_REVERSAL');
      expect(acquirer.calls.charge).toBe(1);

      expect(await reversals().runOnce()).toMatchObject({ claimed: 1, reversed: 1 });
      const p = await http.get(`/v1/payments/${res.body.id}`).set('Authorization', client).expect(200);
      expect(p.body.status).toBe('REVERSED');
      const events = await db(app).query(`SELECT payload->>'status' AS s FROM outbox_event WHERE aggregate_id = $1`, [res.body.id]);
      expect(events.map((e: any) => e.s)).toEqual(['REVERSED']);
    });

    it('el banco sí cobró aunque hubo timeout: el reverso deshace el cargo', async () => {
      const res = await pay(paymentBody({ cardToken: 'tok_timeout_late_approve' })).expect(202);
      expect(acquirer.captured.has(res.body.id)).toBe(true);
      await reversals().runOnce();
      expect(acquirer.captured.has(res.body.id)).toBe(false);
    });

    it('reintentar el cobro con la misma llave tras un timeout NO vuelve a cobrar', async () => {
      const key = newKey();
      const body = paymentBody({ cardToken: 'tok_timeout' });
      await pay(body, key).expect(202);
      await pay(body, key).expect(202);
      expect(acquirer.calls.charge).toBe(1);
    });

    it('reverso fallido: backoff (no se reintenta de inmediato) y REVERSAL_FAILED al agotar intentos', async () => {
      const res = await pay(paymentBody({ cardToken: 'tok_timeout' })).expect(202);
      acquirer.failNextReversals(10);
      expect(await reversals().runOnce()).toMatchObject({ retried: 1 });
      expect(await reversals().runOnce()).toMatchObject({ claimed: 0 }); // está en backoff

      for (let i = 0; i < 2; i++) {
        await db(app).query(`UPDATE payment SET next_reversal_at = now() WHERE payment_id = $1`, [res.body.id]); // "adelantar el reloj"
        await reversals().runOnce();
      }
      const [row] = await db(app).query(`SELECT status, reversal_attempts FROM payment WHERE payment_id = $1`, [res.body.id]);
      expect(row).toEqual({ status: 'REVERSAL_FAILED', reversal_attempts: 3 });
    });

    it('dos workers a la vez (SKIP LOCKED): cada reverso se procesa una sola vez', async () => {
      await Promise.all(Array.from({ length: 6 }, () => pay(paymentBody({ cardToken: 'tok_timeout' }))));
      acquirer.calls.reverse = 0;
      const [a, b] = await Promise.all([reversals().runOnce(3), reversals().runOnce(3)]);
      expect(a.reversed + b.reversed).toBe(6);
      expect(acquirer.calls.reverse).toBe(6);
    });

    it('cobro PENDING abandonado (el proceso murió) pasa a PENDING_REVERSAL y la llave deja de estar "en proceso"', async () => {
      const key = newKey();
      const body = paymentBody();
      await pay(body, key).expect(201);
      // Simulamos que el proceso murió entre cobrar y guardar:
      await db(app).query(`UPDATE payment SET status = 'PENDING', created_at = now() - interval '10 minutes'`);
      await db(app).query(`UPDATE idempotency_key SET state = 'IN_PROGRESS', response_status = NULL, response_body = NULL`);
      await app.get<any>(require('../../src/shared/infrastructure/tokens').REDIS).flushdb();
      await pay(body, key).expect(409);

      expect(await app.get<MaintenanceStore>(MAINTENANCE).sweepStalePending(60_000)).toBe(1);
      const replay = await pay(body, key).expect(202);
      expect(replay.body.status).toBe('PENDING_REVERSAL');
    });
  });

  describe('Cancelación (void)', () => {
    it('gerente cancela un APPROVED: CANCELLED, evento y bitácora; repetir es idempotente', async () => {
      const p = (await pay(paymentBody()).expect(201)).body;
      const first = await http.post(`/v1/payments/${p.id}/cancel`).set('Authorization', gerente).expect(200);
      expect(first.body.status).toBe('CANCELLED');
      await http.post(`/v1/payments/${p.id}/cancel`).set('Authorization', gerente).expect(200);
      const events = await db(app).query(`SELECT payload->>'status' AS s FROM outbox_event WHERE aggregate_id = $1 ORDER BY created_at`, [p.id]);
      expect(events.map((e: any) => e.s)).toEqual(['APPROVED', 'CANCELLED']);
      const audit = await db(app).query(`SELECT action FROM audit_log WHERE resource_id = $1 ORDER BY audit_log_id`, [p.id]);
      expect(audit.map((a: any) => a.action)).toEqual(['payment.created', 'payment.cancelled']);
    });

    it('no se cancela un DECLINED (409) ni lo hace un api_client (403)', async () => {
      const declined = (await pay(paymentBody({ cardToken: 'tok_decline' })).expect(201)).body;
      await http.post(`/v1/payments/${declined.id}/cancel`).set('Authorization', gerente).expect(409);
      const approved = (await pay(paymentBody()).expect(201)).body;
      await http.post(`/v1/payments/${approved.id}/cancel`).set('Authorization', client).expect(403);
    });
  });

  it('la base no guarda cardToken, PAN ni CVV en ninguna columna', async () => {
    await pay(paymentBody({ cardToken: 'tok_should_not_be_stored' })).expect(201);
    const dump = JSON.stringify(await db(app).query(`SELECT p.*, k.* FROM payment p JOIN idempotency_key k ON k.payment_id = p.payment_id`));
    expect(dump).not.toContain('tok_should_not_be_stored');
  });
});
