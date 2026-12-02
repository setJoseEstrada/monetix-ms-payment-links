/**
 * Carga sostenida: RATE peticiones/seg durante DURATION, llaves distintas.
 * 5 % de rechazos para que no todo sea camino feliz.
 */
import { check } from 'k6';
import { body, pay, uuid } from './common.js';

export const options = {
  scenarios: {
    sostenida: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE || 100),
      timeUnit: '1s',
      duration: __ENV.DURATION || '60s',
      preAllocatedVUs: 50,
      maxVUs: 200,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{name:POST /v1/payments}': ['p(95)<300', 'p(99)<800'],
    checks: ['rate>0.99'],
  },
};

export default function () {
  const token = Math.random() < 0.05 ? 'tok_decline' : 'tok_approve';
  const res = pay(body(token), uuid());
  check(res, { 'status 201': (r) => r.status === 201 });
}
