import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { mintToken } from '../../scripts/token-factory';
import { auth, bootApi, newKey, paymentBody, resetState } from './helpers';

/**
 * Seguridad de punta a punta: autenticación (401), permisos por rol (403),
 * aislamiento por comercio (403/404), validación de entrada (400) y rate limit (429).
 */
describe('Seguridad de los endpoints (e2e)', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  beforeAll(async () => {
    app = await bootApi();
    http = request(app.getHttpServer());
  });
  beforeEach(() => resetState(app));
  afterAll(() => app.close());

  const createLink = (role: string, merchant = 'm-42') =>
    http.post('/v1/payment-links').set('Authorization', auth([role], merchant)).send({ amount: 5000, currency: 'MXN', description: 'Pedido 1', expiresInMinutes: 60 });

  describe('401: autenticación', () => {
    it('sin token', () => http.get('/v1/payment-links').expect(401));
    it('token expirado', () =>
      http.get('/v1/payment-links').set('Authorization', `Bearer ${mintToken({ merchantId: 'm-42', roles: ['gerente'], expiresIn: -120 })}`).expect(401));
    it('token para otra API (aud)', () =>
      http.get('/v1/payment-links').set('Authorization', `Bearer ${mintToken({ merchantId: 'm-42', roles: ['gerente'], audience: 'otra' })}`).expect(401));
    it('token basura', () => http.get('/v1/payment-links').set('Authorization', 'Bearer abc.def.ghi').expect(401));
    it('/health es público', () => http.get('/health').expect(200));
  });

  describe('403: roles', () => {
    it('colaborador puede ver links pero NO generarlos', async () => {
      await http.get('/v1/payment-links').set('Authorization', auth(['colaborador'])).expect(200);
      const res = await createLink('colaborador').expect(403);
      expect(res.body.message).toContain('links:create');
    });

    it('gerente genera links; el auditor lo ve en la bitácora', async () => {
      await createLink('gerente').expect(201);
      const audit = await http.get('/v1/audit-logs').set('Authorization', auth(['auditor'])).expect(200);
      expect(audit.body.items[0]).toMatchObject({ action: 'payment_link.created', actorRoles: ['gerente'] });
    });

    it('auditor es solo lectura: NO genera ni cancela links, NO crea cobros', async () => {
      await createLink('auditor').expect(403);
      const link = (await createLink('gerente')).body;
      await http.get(`/v1/payment-links/${link.id}`).set('Authorization', auth(['auditor'])).expect(200);
      await http.post(`/v1/payment-links/${link.id}/cancel`).set('Authorization', auth(['auditor'])).expect(403);
      await http.post('/v1/payments').set('Authorization', auth(['auditor'])).set('Idempotency-Key', newKey()).send(paymentBody()).expect(403);
    });

    it('colaborador no lee la bitácora', () => http.get('/v1/audit-logs').set('Authorization', auth(['colaborador'])).expect(403));

    it('gerente puede cancelar', async () => {
      const link = (await createLink('gerente')).body;
      const res = await http.post(`/v1/payment-links/${link.id}/cancel`).set('Authorization', auth(['gerente'])).expect(200);
      expect(res.body.status).toBe('CANCELLED');
    });
  });

  describe('Aislamiento por comercio', () => {
    it('un comercio no ve links de otro: 404 (no revela que existen)', async () => {
      const link = (await createLink('gerente', 'm-42')).body;
      await http.get(`/v1/payment-links/${link.id}`).set('Authorization', auth(['gerente'], 'm-77')).expect(404);
      await http.post(`/v1/payment-links/${link.id}/cancel`).set('Authorization', auth(['gerente'], 'm-77')).expect(404);
    });

    it('el listado solo trae los del comercio del token', async () => {
      await createLink('gerente', 'm-42');
      await createLink('gerente', 'm-77');
      const res = await http.get('/v1/payment-links').set('Authorization', auth(['colaborador'], 'm-77')).expect(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items.every((l: any) => l.merchantId === 'm-77')).toBe(true);
    });

    it('no se puede cobrar a nombre de otro comercio (merchantId del cuerpo ≠ token)', async () => {
      const res = await http.post('/v1/payments').set('Authorization', auth(['api_client'], 'm-42')).set('Idempotency-Key', newKey())
        .send(paymentBody({ merchantId: 'm-77' })).expect(403);
      expect(res.body.error).toBe('MERCHANT_MISMATCH');
    });

    it('no se puede ver ni cancelar el cobro de otro comercio', async () => {
      const p = (await http.post('/v1/payments').set('Authorization', auth(['api_client'])).set('Idempotency-Key', newKey()).send(paymentBody())).body;
      await http.get(`/v1/payments/${p.id}`).set('Authorization', auth(['gerente'], 'm-77')).expect(404);
      await http.post(`/v1/payments/${p.id}/cancel`).set('Authorization', auth(['gerente'], 'm-77')).expect(404);
    });

    it('la misma Idempotency-Key en dos comercios son cobros distintos', async () => {
      const key = newKey();
      const a = await http.post('/v1/payments').set('Authorization', auth(['api_client'], 'm-42')).set('Idempotency-Key', key).send(paymentBody()).expect(201);
      const b = await http.post('/v1/payments').set('Authorization', auth(['api_client'], 'm-77')).set('Idempotency-Key', key)
        .send(paymentBody({ merchantId: 'm-77' })).expect(201);
      expect(a.body.id).not.toBe(b.body.id);
    });
  });

  describe('400: validación de entrada', () => {
    const post = (body: object, key: string | null = newKey()) => {
      const r = http.post('/v1/payments').set('Authorization', auth(['api_client']));
      return (key ? r.set('Idempotency-Key', key) : r).send(body);
    };
    it('rechaza pan y cvv aunque vengan junto a un cuerpo válido', async () => {
      const res = await post(paymentBody({ pan: '4111111111111111', cvv: '123' })).expect(400);
      expect(JSON.stringify(res.body)).not.toContain('4111111111111111');
    });
    it('rechaza un cardToken que parece PAN', () => post(paymentBody({ cardToken: '4111111111111111' })).expect(400));
    it('rechaza montos con decimales o negativos', async () => {
      await post(paymentBody({ amount: 150.5 })).expect(400);
      await post(paymentBody({ amount: -1 })).expect(400);
    });
    it('exige Idempotency-Key', () => post(paymentBody(), null).expect(400));
    it('rechaza un id que no es UUID', () => http.get('/v1/payments/1%20OR%201=1').set('Authorization', auth(['gerente'])).expect(400));
    it('rechaza cuerpos de más de 10 kb', () =>
      post({ ...paymentBody(), reference: 'x'.repeat(20_000) }).expect(413));
    it('responde con cabeceras de seguridad (helmet) y sin X-Powered-By', async () => {
      const res = await http.get('/health');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });
  });
});

describe('429: rate limit por comercio (e2e)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    process.env.RATE_LIMIT_PER_MIN = '5';
    app = await bootApi();
    await resetState(app);
  });
  afterAll(async () => {
    process.env.RATE_LIMIT_PER_MIN = '1000';
    await app.close();
  });

  it('a partir de la petición 6 en el minuto responde 429 con Retry-After; otro comercio no se ve afectado', async () => {
    const http = request(app.getHttpServer());
    const msInMinute = Date.now() % 60_000; // evita que la prueba cruce el cambio de ventana
    if (msInMinute > 50_000) await new Promise((r) => setTimeout(r, 60_000 - msInMinute + 100));
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await http.get('/v1/payment-links').set('Authorization', auth(['colaborador'], 'm-42'))).status);
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(statuses.slice(5)).toEqual([429, 429]);
    const limited = await http.get('/v1/payment-links').set('Authorization', auth(['colaborador'], 'm-42'));
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    await http.get('/v1/payment-links').set('Authorization', auth(['colaborador'], 'm-77')).expect(200);
  });
});
