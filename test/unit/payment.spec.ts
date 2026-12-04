import { Payment, PaymentStatus } from '../../src/payments/domain/payment';
import { PaymentLink, PaymentLinkStatus } from '../../src/payments/domain/payment-link';
import { Money } from '../../src/shared/domain/money';

const now = new Date('2026-12-01T12:00:00Z');
const newPayment = () =>
  Payment.createPending({ id: 'p1', merchantId: 'm-42', paymentLinkId: null, providerId: 1, amount: Money.of(1000, 'MXN'), reference: 'r1', feeBps: 350, now });

describe('Máquina de estados del cobro', () => {
  it('PENDING -> APPROVED -> CANCELLED', () => {
    const p = newPayment();
    p.approve('acq_1');
    expect(p.status).toBe(PaymentStatus.APPROVED);
    p.cancel();
    expect(p.status).toBe(PaymentStatus.CANCELLED);
  });

  it('timeout: PENDING -> PENDING_REVERSAL -> REVERSED', () => {
    const p = newPayment();
    p.markOutcomeUnknown('timeout');
    expect(p.status).toBe(PaymentStatus.PENDING_REVERSAL);
    p.reversed();
    expect(p.status).toBe(PaymentStatus.REVERSED);
  });

  it('se rinde después de N reversos fallidos -> REVERSAL_FAILED', () => {
    const p = newPayment();
    p.markOutcomeUnknown('timeout');
    expect(p.reversalAttemptFailed('e', 3)).toBe('RETRY');
    expect(p.reversalAttemptFailed('e', 3)).toBe('RETRY');
    expect(p.reversalAttemptFailed('e', 3)).toBe('GAVE_UP');
    expect(p.status).toBe(PaymentStatus.REVERSAL_FAILED);
  });

  it.each([
    ['cancelar un DECLINED', (p: Payment) => (p.decline('x'), p.cancel())],
    ['aprobar dos veces', (p: Payment) => (p.approve('a'), p.approve('b'))],
    ['reversar un APPROVED', (p: Payment) => (p.approve('a'), p.reversed())],
    ['cancelar un PENDING_REVERSAL', (p: Payment) => (p.markOutcomeUnknown('t'), p.cancel())],
  ])('prohíbe %s', (_, act) => {
    expect(() => act(newPayment())).toThrow(/No se puede pasar|Se esperaba/);
  });

  it('publica APPROVED, DECLINED, REVERSED y CANCELLED; no PENDING_REVERSAL', () => {
    const p = newPayment();
    p.markOutcomeUnknown('t');
    expect(p.shouldPublish).toBe(false);
    p.reversed();
    expect(p.shouldPublish).toBe(true);
  });
});

describe('Ciclo del payment link', () => {
  const link = () =>
    PaymentLink.create({
      id: 'l1', merchantId: 'm-42', providerId: 1, token: 't', url: 'u', customerId: null, additionalInfo: {}, amount: Money.of(5000, 'MXN'), description: 'Pedido',
      expiresAt: new Date(now.getTime() + 60_000), createdBy: 'u1', now,
    });

  it('se puede pagar si está ACTIVE y el monto coincide', () => {
    expect(() => link().assertPayable(Money.of(5000, 'MXN'), now)).not.toThrow();
  });

  it('rechaza monto o moneda distintos', () => {
    expect(() => link().assertPayable(Money.of(4999, 'MXN'), now)).toThrow(/no coinciden/);
    expect(() => link().assertPayable(Money.of(5000, 'USD'), now)).toThrow(/no coinciden/);
  });

  it('vencido se reporta EXPIRED aunque el job no haya corrido, y no se puede pagar', () => {
    const later = new Date(now.getTime() + 61_000);
    expect(link().statusAt(later)).toBe(PaymentLinkStatus.EXPIRED);
    expect(() => link().assertPayable(Money.of(5000, 'MXN'), later)).toThrow(/EXPIRED/);
  });

  it('cancelado no se paga ni se cancela otra vez', () => {
    const l = link();
    l.cancel(now);
    expect(() => l.assertPayable(Money.of(5000, 'MXN'), now)).toThrow(/CANCELLED/);
    expect(() => l.cancel(now)).toThrow();
  });

  it('no permite crear un link ya vencido', () => {
    expect(() =>
      PaymentLink.create({ id: 'l2', merchantId: 'm-42', providerId: 1, token: 't', url: 'u', customerId: null, additionalInfo: {}, amount: Money.of(1, 'MXN'), description: 'x', expiresAt: now, createdBy: 'u', now }),
    ).toThrow();
  });
});
