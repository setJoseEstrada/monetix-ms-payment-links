import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { readFileSync } from 'fs';
import { load } from 'js-yaml';
import { AuditController, HealthController, PaymentLinksController, PaymentsController } from '../../src/payments/infrastructure/http/controllers';

/**
 * El OpenAPI es el contrato oficial. Esta prueba compara las rutas REALES de los controladores
 * con las documentadas: si alguien agrega o quita un endpoint sin actualizar el OpenAPI, falla.
 */
const spec = load(readFileSync('docs/api/openapi.yaml', 'utf8')) as { openapi: string; paths: Record<string, Record<string, unknown>> };

function routesOf(controllers: any[]): string[] {
  const out: string[] = [];
  for (const c of controllers) {
    const base = String(Reflect.getMetadata(PATH_METADATA, c)).replace(/^\/|\/$/g, '');
    for (const name of Object.getOwnPropertyNames(c.prototype)) {
      const handler = c.prototype[name];
      const method = Reflect.getMetadata(METHOD_METADATA, handler);
      if (method === undefined || name === 'constructor') continue;
      const sub = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '').replace(/^\/|\/$/g, '');
      const path = '/' + [base, sub].filter(Boolean).join('/');
      out.push(`${RequestMethod[method].toLowerCase()} ${path.replace(/:(\w+)/g, '{$1}')}`);
    }
  }
  return out.sort();
}

describe('OpenAPI (docs/api/openapi.yaml)', () => {
  const documented = Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m} ${p}`)).sort();
  const code = routesOf([PaymentsController, PaymentLinksController, AuditController, HealthController]);

  it('es OpenAPI 3.1', () => expect(spec.openapi).toBe('3.1.0'));
  it('documenta exactamente las rutas que expone el código', () => expect(documented).toEqual(code));
});
