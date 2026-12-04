/**
 * Genera el environment de Postman con un token por rol, ya firmado con la llave local.
 *
 *   npm run postman:env                 -> tokens de m-42 válidos 8 h
 *   npm run postman:env -- --merchant m-77 --ttl 2h
 *
 * Escribe postman/local.postman_environment.json (ignorado por git: contiene tokens).
 * Solo para desarrollo: en QA/producción los tokens los emite el IdP.
 */
import { writeFileSync } from 'fs';
import { mintToken } from './token-factory';

const args = process.argv.slice(2);
const get = (flag: string, fallback: string) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const merchantId = get('--merchant', 'm-42');
const ttl = get('--ttl', '8h') as any;
const token = (role: string) => mintToken({ merchantId, roles: [role], expiresIn: ttl });

const values: Array<{ key: string; value: string; type?: string }> = [
  { key: 'baseUrl', value: `http://localhost:${process.env.MONETIX_API_PORT ?? process.env.PORT ?? 3100}` },
  { key: 'settlementUrl', value: `http://localhost:${process.env.MONETIX_WORKER_PORT ?? 3101}` },
  { key: 'merchantId', value: merchantId },
  { key: 'tokenGerente', value: token('gerente'), type: 'secret' },
  { key: 'tokenApiClient', value: token('api_client'), type: 'secret' },
  { key: 'tokenColaborador', value: token('colaborador'), type: 'secret' },
  { key: 'tokenAuditor', value: token('auditor'), type: 'secret' },
  { key: 'tokenOtroComercio', value: mintToken({ merchantId: 'm-77', roles: ['gerente'], expiresIn: ttl }), type: 'secret' },
];

const env = {
  name: `monetix local (${merchantId})`,
  values: values.map((v) => ({ ...v, type: v.type ?? 'default', enabled: true })),
  _postman_variable_scope: 'environment',
};

const out = 'postman/local.postman_environment.json';
writeFileSync(out, JSON.stringify(env, null, 2) + '\n');
process.stdout.write(`Listo: ${out} (comercio ${merchantId}, tokens válidos ${ttl}). Impórtalo en Postman y selecciónalo.\n`);
