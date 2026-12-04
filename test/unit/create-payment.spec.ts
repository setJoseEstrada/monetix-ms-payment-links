import { CreatePaymentUseCase } from '../../src/payments/application/create-payment.use-case';
import { ProcessReversalsUseCase } from '../../src/payments/application/process-reversals.use-case';
import { CancelPaymentUseCase } from '../../src/payments/application/cancel-payment.use-case';
import { PaymentStatus } from '../../src/payments/domain/payment';
import { SimulatedAcquirer } from '../../src/payments/infrastructure/acquirer/simulated-acquirer';
import { clock, ids, InMemoryUnitOfWork, MapCache, merchants, principal } from './fakes';

function setup(timeoutMs = 50) {
  const uow = new InMemoryUnitOfWork();
  const cache = new MapCache();
  const acquirer = new SimulatedAcquirer({ acquirerTimeoutMs: timeoutMs } as any, { acquirerApiKey: 'k' } as any);
  const useCase = new CreatePaymentUseCase(uow, acquirer, cache, merchants, clock, ids);
  return { uow, cache, acquirer, useCase };
}

const body = (over: Record<string, unknown> = {}) => ({
  merchantId: 'm-42', amount: 15000, currency: 'MXN', reference: 'ord-1', cardToken: 'tok_approve', ...over,
});

describe('CreatePaymentUseCase', () => {
  it('aprueba, guarda el evento en el outbox y responde 201', async () => {
    const { useCase, uow } = setup();
    const res = await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00001', body: body() });
    expect(res.status).toBe(201);
    expect((res.body as any).status).toBe('APPROVED');
    expect((res.body as any).responseCode).toBe('00'); // ISO 8583 campo 39
    expect((res.body as any).authorizationCode).toMatch(/^[0-9A-F]{6}$/); // ISO 8583 campo 38
    expect(uow.db.outbox).toHaveLength(1);
    expect(uow.db.outbox[0].payload.status).toBe('APPROVED');
  });

  it('misma llave y mismo cuerpo: misma respuesta y UN solo cargo', async () => {
    const { useCase, acquirer } = setup();
    const a = await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00002', body: body() });
    const b = await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00002', body: body() });
    expect(b).toEqual(a);
    expect(acquirer.calls.charge).toBe(1);
  });

  it('misma llave con otro cuerpo: 422', async () => {
    const { useCase } = setup();
    await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00003', body: body() });
    await expect(useCase.execute({ ctx: principal(), idempotencyKey: 'key-00003', body: body({ amount: 1 }) })).rejects.toThrow(
      'La llave ya se usó con otro cuerpo',
    );
  });

  it('Redis reiniciado entre intentos (C1): PostgreSQL evita el doble cargo', async () => {
    const { useCase, cache, acquirer } = setup();
    const a = await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00004', body: body() });
    cache.store.clear(); // Redis perdió todo
    const b = await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00004', body: body() });
    expect(b).toEqual(a);
    expect(acquirer.calls.charge).toBe(1);
  });

  it('Redis caído: el cobro funciona igual', async () => {
    const { useCase, cache } = setup();
    cache.broken = true;
    const res = await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00005', body: body() });
    expect(res.status).toBe(201);
  });

  it('rechazo del banco: DECLINED con razón y se publica', async () => {
    const { useCase, uow } = setup();
    const res = await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00006', body: body({ cardToken: 'tok_decline' }) });
    expect((res.body as any).status).toBe('DECLINED');
    expect((res.body as any).declineReason).toBe('insufficient_funds');
    expect((res.body as any).responseCode).toBe('51'); // ISO 8583: fondos insuficientes
    expect(uow.db.outbox[0].payload.status).toBe('DECLINED');
  });

  it('timeout: 202 PENDING_REVERSAL, sin evento todavía y sin reintentar el cargo', async () => {
    const { useCase, uow, acquirer } = setup();
    const res = await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00007', body: body({ cardToken: 'tok_timeout' }) });
    expect(res.status).toBe(202);
    expect((res.body as any).status).toBe('PENDING_REVERSAL');
    expect(uow.db.outbox).toHaveLength(0);
    expect(acquirer.calls.charge).toBe(1);
  });

  it('error 500 del adquirente también es "resultado desconocido" -> PENDING_REVERSAL', async () => {
    const { useCase } = setup();
    const res = await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00008', body: body({ cardToken: 'tok_error' }) });
    expect((res.body as any).status).toBe('PENDING_REVERSAL');
  });

  it('merchantId del cuerpo distinto al del token: rechazado antes de cobrar', async () => {
    const { useCase, acquirer } = setup();
    await expect(useCase.execute({ ctx: principal(), idempotencyKey: 'key-00009', body: body({ merchantId: 'm-77' }) })).rejects.toThrow(
      /no corresponde al token/,
    );
    expect(acquirer.calls.charge).toBe(0);
  });

  it('comercio suspendido no puede cobrar', async () => {
    const { useCase } = setup();
    await expect(
      useCase.execute({ ctx: principal(['api_client'], 'm-99'), idempotencyKey: 'key-00010', body: body({ merchantId: 'm-99' }) }),
    ).rejects.toThrow(/inactivo/);
  });

  it('registra quién creó el cobro en la bitácora', async () => {
    const { useCase, uow } = setup();
    await useCase.execute({ ctx: principal(), idempotencyKey: 'key-00011', body: body() });
    expect(uow.db.audit[0]).toMatchObject({ action: 'payment.created', actorId: 'test', merchantId: 'm-42' });
  });
});

describe('Reverso y cancelación', () => {
  function reversalsFor(s: ReturnType<typeof setup>, maxAttempts = 3) {
    const pending = () =>
      [...s.uow.db.payments.values()].filter((p) => p.status === PaymentStatus.PENDING_REVERSAL);
    const store: any = { claimReversals: async () => pending() };
    return new ProcessReversalsUseCase(store, s.uow, s.acquirer, clock, maxAttempts);
  }

  it('timeout con cargo tardío: el reverso deshace el cargo en el banco y publica REVERSED', async () => {
    const s = setup();
    const res = await s.useCase.execute({ ctx: principal(), idempotencyKey: 'rev-00001', body: body({ cardToken: 'tok_timeout_late_approve' }) });
    const id = (res.body as any).id;
    expect(s.acquirer.captured.has(id)).toBe(true); // el banco sí cobró

    const run = await reversalsFor(s).runOnce();
    expect(run.reversed).toBe(1);
    expect(s.acquirer.captured.has(id)).toBe(false);
    expect(s.uow.db.payments.get(id)!.status).toBe(PaymentStatus.REVERSED);
    expect(s.uow.db.outbox.at(-1)!.payload.status).toBe('REVERSED');
  });

  it('reverso que falla se reintenta y después de N intentos queda REVERSAL_FAILED', async () => {
    const s = setup();
    const res = await s.useCase.execute({ ctx: principal(), idempotencyKey: 'rev-00002', body: body({ cardToken: 'tok_timeout' }) });
    s.acquirer.failNextReversals(10);
    const worker = reversalsFor(s, 3);
    expect((await worker.runOnce()).retried).toBe(1);
    expect((await worker.runOnce()).retried).toBe(1);
    expect((await worker.runOnce()).gaveUp).toBe(1);
    expect(s.uow.db.payments.get((res.body as any).id)!.status).toBe(PaymentStatus.REVERSAL_FAILED);
  });

  it('cancelación de un APPROVED: void en el banco, CANCELLED y evento; repetirla no hace nada nuevo', async () => {
    const s = setup();
    const res = await s.useCase.execute({ ctx: principal(), idempotencyKey: 'can-00001', body: body() });
    const cancel = new CancelPaymentUseCase(s.uow, s.acquirer, clock);
    const id = (res.body as any).id;
    expect((await cancel.execute(principal(['gerente']), id)).status).toBe('CANCELLED');
    const events = s.uow.db.outbox.length;
    expect((await cancel.execute(principal(['gerente']), id)).status).toBe('CANCELLED');
    expect(s.uow.db.outbox.length).toBe(events);
    expect(s.acquirer.calls.void).toBe(1);
  });

  it('no se cancela un DECLINED ni un cobro de otro comercio', async () => {
    const s = setup();
    const res = await s.useCase.execute({ ctx: principal(), idempotencyKey: 'can-00002', body: body({ cardToken: 'tok_decline' }) });
    const cancel = new CancelPaymentUseCase(s.uow, s.acquirer, clock);
    await expect(cancel.execute(principal(['gerente']), (res.body as any).id)).rejects.toThrow(/Solo se cancela/);
    await expect(cancel.execute(principal(['gerente'], 'm-77'), (res.body as any).id)).rejects.toThrow(/no encontrado/);
  });

  it('si el banco no confirma el void, el cobro sigue APPROVED (se puede reintentar)', async () => {
    const s = setup();
    const res = await s.useCase.execute({ ctx: principal(), idempotencyKey: 'can-00003', body: body() });
    s.acquirer.failNextVoids(1);
    const cancel = new CancelPaymentUseCase(s.uow, s.acquirer, clock);
    await expect(cancel.execute(principal(['gerente']), (res.body as any).id)).rejects.toThrow(/no confirmó/);
    expect(s.uow.db.payments.get((res.body as any).id)!.status).toBe(PaymentStatus.APPROVED);
  });
});
