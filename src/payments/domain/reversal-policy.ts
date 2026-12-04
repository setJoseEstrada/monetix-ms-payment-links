/**
 * Backoff exponencial con tope y jitter para los reintentos de reverso.
 * Intento 1 -> ~2 s, 2 -> ~4 s, 3 -> ~8 s ... hasta 5 min.
 * El jitter evita que mil reversos pendientes golpeen al adquirente en el mismo segundo.
 */
export function reversalBackoffMs(attempt: number, random: () => number = Math.random): number {
  const base = 2_000;
  const cap = 300_000;
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  const jitter = exp * 0.2 * random();
  return Math.round(exp + jitter);
}
