import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { MAINTENANCE, MaintenanceStore } from '../../src/payments/application/ports';
import { ProcessReversalsUseCase } from '../../src/payments/application/process-reversals.use-case';
import { auth, bootApi, db, newKey, paymentBody, resetState } from './helpers';

/** Ciclo de vida del link: ACTIVE -> PAID | EXPIRED | CANCELLED, con las carreras que importan. */
describe('Payment links (e2e)', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  const gerente = auth(['gerente']);
  const client = auth(['api_client']);

  beforeAll(async () => {
    app = await bootApi();
    http = request(app.getHttpServer());
  });
  beforeEach(() => resetState(app));
  afterAll(() => app.close());

  const newLink = async (amount = 5000) =>
    (await http.post('/v1/payment-links').set('Authorization', gerente).send({ amount, currency: 'MXN', description: 'Pedido', expiresInMinutes: 60 }).expect(201)).body;
  const payLink = (linkId: string, over: Record<string, unknown> = {}) =>
    http.post('/v1/payments').set('Authorization', client).set('Idempotency-Key', newKey()).send(paymentBody({ amount: 5000, paymentLinkId: linkId, ...over }));
  const getLink = (id: string) => http.get(`/v1/payment-links/${id}`).set('Authorization', auth(['colaborador'])).expect(200);

  it('ACTIVE -> PAID al aprobarse el cobro', async () => {
    const link = await newLink();
    expect(link.status).toBe('ACTIVE');
    const p = (await payLink(link.id).expect(201)).body;
    const after = (await getLink(link.id)).body;
    expect(after).toMatchObject({ status: 'PAID', paidPaymentId: p.id });
  });

  it('un link PAID no se vuelve a pagar (409)', async () => {
    const link = await newLink();
    await payLink(link.id).expect(201);
    const res = await payLink(link.id).expect(409);
    expect(res.body.error).toBe('LINK_NOT_PAYABLE');
  });

  it('dos clientes pagan el MISMO link al mismo tiempo: solo uno cobra', async () => {
    const link = await newLink();
    const results = await Promise.all(Array.from({ length: 5 }, () => payLink(link.id)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    const [{ count }] = await db(app).query(`SELECT count(*)::int AS count FROM payment WHERE payment_link_id = $1`, [link.id]);
    expect(count).toBe(1);
  });

  it('un cobro rechazado deja el link ACTIVE para reintentar con otra tarjeta', async () => {
    const link = await newLink();
    await payLink(link.id, { cardToken: 'tok_decline' }).expect(201);
    expect((await getLink(link.id)).body.status).toBe('ACTIVE');
    await payLink(link.id).expect(201);
    expect((await getLink(link.id)).body.status).toBe('PAID');
  });

  it('timeout en el cobro de un link: bloqueado mientras se reversa; después vuelve a poder pagarse', async () => {
    const link = await newLink();
    await payLink(link.id, { cardToken: 'tok_timeout' }).expect(202);
    await payLink(link.id).expect(409); // hay un cobro vivo (PENDING_REVERSAL)
    await app.get(ProcessReversalsUseCase).runOnce();
    await payLink(link.id).expect(201);
  });

  it('monto distinto al del link: 422', async () => {
    const link = await newLink();
    const res = await payLink(link.id, { amount: 4999 }).expect(422);
    expect(res.body.error).toBe('AMOUNT_MISMATCH');
  });

  it('link vencido: se reporta EXPIRED, no se paga, y el job lo marca en BD', async () => {
    const link = await newLink();
    await db(app).query(`UPDATE payment_link SET expire_date = now() - interval '1 second' WHERE payment_link_id = $1`, [link.id]);
    expect((await getLink(link.id)).body.status).toBe('EXPIRED');
    await payLink(link.id).expect(409);
    expect(await app.get<MaintenanceStore>(MAINTENANCE).expireLinks()).toBe(1);
    const [row] = await db(app).query(`SELECT status_code AS status FROM payment_link WHERE payment_link_id = $1`, [link.id]);
    expect(row.status).toBe('EXPIRED');
  });

  it('el job de expiración NO expira un link con cobro en curso (carrera a las 23:59:59)', async () => {
    const link = await newLink();
    await payLink(link.id, { cardToken: 'tok_timeout' }).expect(202);
    await db(app).query(`UPDATE payment_link SET expire_date = now() - interval '1 second' WHERE payment_link_id = $1`, [link.id]);
    expect(await app.get<MaintenanceStore>(MAINTENANCE).expireLinks()).toBe(0);
  });

  it('cancelar: ACTIVE -> CANCELLED, idempotente, y ya no se puede pagar', async () => {
    const link = await newLink();
    await http.post(`/v1/payment-links/${link.id}/cancel`).set('Authorization', gerente).expect(200);
    await http.post(`/v1/payment-links/${link.id}/cancel`).set('Authorization', gerente).expect(200);
    await payLink(link.id).expect(409);
  });

  it('no se cancela un link ya pagado (409)', async () => {
    const link = await newLink();
    await payLink(link.id).expect(201);
    await http.post(`/v1/payment-links/${link.id}/cancel`).set('Authorization', gerente).expect(409);
  });

  it('un comercio no puede pagar con el link de otro', async () => {
    const link = await newLink();
    await http.post('/v1/payments').set('Authorization', auth(['api_client'], 'm-77')).set('Idempotency-Key', newKey())
      .send(paymentBody({ merchantId: 'm-77', amount: 5000, paymentLinkId: link.id })).expect(404);
  });

  it('listado con filtro por estado', async () => {
    const a = await newLink();
    await newLink();
    await payLink(a.id).expect(201);
    const res = await http.get('/v1/payment-links?status=PAID').set('Authorization', auth(['colaborador'])).expect(200);
    expect(res.body.items.map((l: any) => l.id)).toEqual([a.id]);
  });

  describe('Tablas del modelo (historial, confirmación, envíos, cliente)', () => {
    const history = async (id: string) =>
      (await http.get(`/v1/payment-links/${id}/history`).set('Authorization', auth(['colaborador'])).expect(200)).body.items.map(
        (h: any) => `${h.from ?? 'NULL'}->${h.to}`,
      );

    it('payment_link_status_history registra cada transición con quién la hizo', async () => {
      const link = await newLink();
      await payLink(link.id).expect(201);
      expect(await history(link.id)).toEqual(['NULL->ACTIVE', 'ACTIVE->PAID']);
      const res = await http.get(`/v1/payment-links/${link.id}/history`).set('Authorization', auth(['colaborador'])).expect(200);
      expect(res.body.items[0].changedBy).toBe('gerente@m-42');
      expect(res.body.items[1].changedBy).toBe('api_client@m-42');
    });

    it('cancelación y expiración también quedan en el historial (la expiración la firma el job)', async () => {
      const a = await newLink();
      await http.post(`/v1/payment-links/${a.id}/cancel`).set('Authorization', gerente).expect(200);
      expect(await history(a.id)).toEqual(['NULL->ACTIVE', 'ACTIVE->CANCELLED']);

      const b = await newLink();
      await db(app).query(`UPDATE payment_link SET expire_date = now() - interval '1 second' WHERE payment_link_id = $1`, [b.id]);
      await app.get<MaintenanceStore>(MAINTENANCE).expireLinks();
      const rows = await db(app).query(`SELECT changed_by, to_status_code FROM payment_link_status_history WHERE payment_link_id = $1 ORDER BY history_id`, [b.id]);
      expect(rows.at(-1)).toEqual({ changed_by: 'system:expire-links', to_status_code: 'EXPIRED' });
    });

    it('el historial es solo de inserción: UPDATE y DELETE fallan', async () => {
      const link = await newLink();
      await expect(db(app).query(`UPDATE payment_link_status_history SET reason = 'x' WHERE payment_link_id = $1`, [link.id])).rejects.toThrow(/solo de inserción/);
      await expect(db(app).query(`DELETE FROM payment_link_status_history WHERE payment_link_id = $1`, [link.id])).rejects.toThrow(/solo de inserción/);
    });

    it('payment_confirmation: CONFIRMED al pagar; REVERSED al cancelar el cobro', async () => {
      const link = await newLink();
      const p = (await payLink(link.id).expect(201)).body;
      const confirmation = async () =>
        (await db(app).query(`SELECT status_code, payment_method_type_code, provider_payment_reference, authorization_code, amount_minor FROM payment_confirmation WHERE payment_id = $1`, [p.id]))[0];
      expect(await confirmation()).toMatchObject({ status_code: 'CONFIRMED', payment_method_type_code: 'CARD', amount_minor: '5000' });
      expect((await confirmation()).provider_payment_reference).toMatch(/^acq_/);
      expect((await confirmation()).authorization_code).toBe(p.authorizationCode); // ISO 8583 campo 38

      await http.post(`/v1/payments/${p.id}/cancel`).set('Authorization', gerente).expect(200);
      expect((await confirmation()).status_code).toBe('REVERSED');
    });

    it('un cobro rechazado o con timeout NO genera confirmación', async () => {
      const link = await newLink();
      await payLink(link.id, { cardToken: 'tok_decline' }).expect(201);
      await payLink(link.id, { cardToken: 'tok_timeout' }).expect(202);
      const [{ n }] = await db(app).query(`SELECT count(*)::int AS n FROM payment_confirmation WHERE payment_link_id = $1`, [link.id]);
      expect(n).toBe(0);
    });

    it('cliente y envío por canal: crea customer y payment_link_dispatch PENDING', async () => {
      const res = await http.post('/v1/payment-links').set('Authorization', gerente).send({
        amount: 1200, currency: 'MXN', description: 'Pedido 77', expiresInMinutes: 30,
        additionalInfo: { orderId: 'A-77' },
        customer: { email: 'cliente@example.com', telephone: '+525512345678' },
        dispatch: { channel: 'WHATSAPP', recipient: '+525512345678' },
      }).expect(201);
      expect(res.body.url).toMatch(/^https:\/\/pay\.monetix\.local\/l\/[A-Za-z0-9_-]{32}$/);
      expect(res.body.additionalInfo).toEqual({ orderId: 'A-77' });
      const [d] = await db(app).query(`SELECT channel_type_code, status FROM payment_link_dispatch WHERE payment_link_id = $1`, [res.body.id]);
      expect(d).toEqual({ channel_type_code: 'WHATSAPP', status: 'PENDING' });
      const [c] = await db(app).query(`SELECT c.email FROM customer c JOIN payment_link l ON l.customer_id = c.customer_id WHERE l.payment_link_id = $1`, [res.body.id]);
      expect(c.email).toBe('cliente@example.com');
    });

    it('rechaza canal desconocido, email inválido y teléfono fuera de E.164', async () => {
      const base = { amount: 1200, currency: 'MXN', description: 'x', expiresInMinutes: 30 };
      await http.post('/v1/payment-links').set('Authorization', gerente).send({ ...base, dispatch: { channel: 'FAX', recipient: '123' } }).expect(400);
      await http.post('/v1/payment-links').set('Authorization', gerente).send({ ...base, customer: { email: 'no-es-email' } }).expect(400);
      await http.post('/v1/payment-links').set('Authorization', gerente).send({ ...base, customer: { telephone: '5512345678' } }).expect(400);
    });

    it('el historial de un link de otro comercio responde 404', async () => {
      const link = await newLink();
      await http.get(`/v1/payment-links/${link.id}/history`).set('Authorization', auth(['gerente'], 'm-77')).expect(404);
    });

    it('dos links del mismo comercio nunca comparten token', async () => {
      const [a, b] = await Promise.all([newLink(), newLink()]);
      expect(a.url).not.toBe(b.url);
    });
  });
});
