/**
 * Tormenta de idempotencia: 50 usuarios virtuales mandan EL MISMO cobro con LA MISMA llave
 * al mismo tiempo. Esperado: todas las respuestas son 201 (replay) o 409 (en proceso), y
 * todas las 201 traen el MISMO id. Después, en SQL: 1 sola fila (ver README).
 */
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { pay } from './common.js';

const unexpected = new Counter('unexpected_status');

export const options = {
  scenarios: { storm: { executor: 'shared-iterations', vus: 50, iterations: 200, maxDuration: '30s' } },
  thresholds: { unexpected_status: ['count==0'], checks: ['rate==1'] },
};

const KEY = __ENV.KEY || 'storm-key-0001';
const BODY = { merchantId: 'm-42', amount: 9900, currency: 'MXN', reference: KEY, cardToken: 'tok_approve' };

export default function () {
  const res = pay(BODY, KEY);
  if (res.status !== 201 && res.status !== 409) unexpected.add(1);
  check(res, { '201 o 409': (r) => r.status === 201 || r.status === 409 });
}

export function handleSummary(data) {
  // Cada VU tiene su propia memoria, así que la prueba de "un solo cobro" se hace en SQL:
  // npm run load:verify  ->  sección 2b debe mostrar 1 cobro para esta referencia.
  return { stdout: '\n' + JSON.stringify({
    requests: data.metrics.http_reqs.values.count,
    p95_ms: Math.round(data.metrics.http_req_duration.values['p(95)']),
    unexpected: data.metrics.unexpected_status ? data.metrics.unexpected_status.values.count : 0,
  }) + '\n' };
}
