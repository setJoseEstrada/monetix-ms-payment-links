import { randomBytes } from 'crypto';

/**
 * W3C Trace Context (https://www.w3.org/TR/trace-context/):
 *   traceparent = 00-<trace-id 32 hex>-<span-id 16 hex>-<flags 2 hex>
 * El trace-id se conserva de servicio en servicio; cada salto genera su propio span-id.
 * Viaja en el header HTTP `traceparent` y en el header del mensaje de Kafka con el mismo nombre,
 * así OpenTelemetry/X-Ray/Datadog pueden unir la petición HTTP con su procesamiento en el worker.
 */
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = '0'.repeat(32);

export function parseTraceparent(value: unknown): { traceId: string; spanId: string; flags: string } | null {
  if (typeof value !== 'string') return null;
  const m = TRACEPARENT.exec(value.trim().toLowerCase());
  if (!m || m[1] === ZERO_TRACE || m[2] === '0'.repeat(16)) return null;
  return { traceId: m[1], spanId: m[2], flags: m[3] };
}

/** Hijo del traceparent recibido (mismo trace-id, span nuevo) o una traza nueva si no hay uno válido. */
export function childTraceparent(parent?: unknown): string {
  const p = parseTraceparent(parent);
  const traceId = p?.traceId ?? randomBytes(16).toString('hex');
  return `00-${traceId}-${randomBytes(8).toString('hex')}-${p?.flags ?? '01'}`;
}
