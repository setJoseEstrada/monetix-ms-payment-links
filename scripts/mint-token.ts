/**
 * Uso: npm run -s token -- --merchant m-42 --roles gerente
 *      npm run -s token -- --merchant m-42 --roles colaborador --ttl 5m
 * Roles: colaborador | auditor | gerente | api_client (separados por coma).
 */
import { mintToken } from './token-factory';

const args = process.argv.slice(2);
const get = (flag: string, fallback: string) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
process.stdout.write(
  mintToken({
    merchantId: get('--merchant', 'm-42'),
    roles: get('--roles', 'gerente').split(','),
    subject: get('--sub', '') || undefined,
    expiresIn: get('--ttl', '15m') as any,
  }),
);
