import http from 'k6/http';

export const BASE_URL = __ENV.BASE_URL || 'http://localhost:3100';
export const TOKEN = __ENV.TOKEN;
if (!TOKEN) throw new Error('Falta TOKEN (ver README: npm run -s token -- --roles api_client --ttl 1h)');

export function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export function pay(body, key) {
  return http.post(`${BASE_URL}/v1/payments`, JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Idempotency-Key': key },
    tags: { name: 'POST /v1/payments' },
  });
}

export function body(cardToken = 'tok_approve') {
  return { merchantId: 'm-42', amount: 15000, currency: 'MXN', reference: `k6-${uuid().slice(0, 8)}`, cardToken };
}
