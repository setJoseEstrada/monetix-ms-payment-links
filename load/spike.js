/**
 * Pico: de 10 a 300 peticiones/seg en 10 s, se sostiene y baja.
 * Se acepta 429 (rate limit) o 503, nunca 500. Mide que el sistema se recupere.
 */
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { body, pay, uuid } from './common.js';

const serverErrors = new Counter('server_errors_5xx');

export const options = {
  scenarios: {
    pico: {
      executor: 'ramping-arrival-rate',
      startRate: 10,
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 400,
      stages: [
        { target: 10, duration: '10s' },
        { target: 300, duration: '10s' },
        { target: 300, duration: '20s' },
        { target: 10, duration: '10s' },
      ],
    },
  },
  thresholds: { server_errors_5xx: ['count==0'] },
};

export default function () {
  const res = pay(body(), uuid());
  if (res.status >= 500 && res.status !== 503) serverErrors.add(1);
  check(res, { 'sin 500': (r) => r.status < 500 || r.status === 503 });
}
