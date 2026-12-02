import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'fs';
import { Money } from '../../src/shared/domain/money';
import { Payment } from '../../src/payments/domain/payment';
import { buildStatusChangedEvent } from '../../src/payments/application/status-event';
import { parseTraceparent } from '../../src/shared/observability/trace-context';

/**
 * Prueba de contrato del PRODUCTOR: lo que publica la API cumple el esquema
 * contracts/payment-status-changed.v2.schema.json, el mismo que validan los consumidores
 * (monetix-worker-settlement). Cambiar el evento sin cambiar el esquema rompe esta prueba.
 */
const schema = JSON.parse(readFileSync('contracts/payment-status-changed.v2.schema.json', 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(schema);

const approved = () => {
  const p = Payment.createPending({
    id: '11111111-1111-4111-8111-111111111111', merchantId: 'm-42', paymentLinkId: null, providerId: 1,
    amount: Money.of(15000, 'MXN'), reference: 'r-1', feeBps: 350, now: new Date(),
  });
  p.approve('ACQ-1', 'A1B2C3', '00');
  return p;
};

describe('Contrato payment.status-changed v2 (productor)', () => {
  it('el evento que construye la API cumple el esquema', () => {
    const evt = buildStatusChangedEvent(approved(), new Date());
    expect(validate(evt.payload)).toBe(true);
    expect(validate.errors).toBeNull();
  });

  it('lleva la comisión congelada del cobro y key = paymentId', () => {
    const evt = buildStatusChangedEvent(approved(), new Date());
    expect(evt.payload).toMatchObject({ schemaVersion: 2, feeBps: 350, amount: 15000, currency: 'MXN' });
    expect(evt.key).toBe(evt.payload.paymentId);
  });

  it('el traceparent va en headers (W3C) y continúa la traza de la petición', () => {
    const parent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const evt = buildStatusChangedEvent(approved(), new Date(), parent);
    expect(evt.headers.traceparent).toBe(parent);
    expect(evt.payload).not.toHaveProperty('traceparent');
    const fresh = buildStatusChangedEvent(approved(), new Date());
    expect(parseTraceparent(fresh.headers.traceparent)).not.toBeNull();
  });

  it('el esquema es idéntico al del consumidor (si está en el mismo workspace)', () => {
    let consumer: string;
    try {
      consumer = readFileSync('../monetix-worker-settlement/contracts/payment-status-changed.v2.schema.json', 'utf8');
    } catch {
      return;
    }
    expect(JSON.parse(consumer)).toEqual(schema);
  });
});
