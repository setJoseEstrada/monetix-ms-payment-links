import { requestHash } from '../../src/payments/application/request-hash';
import { reversalBackoffMs } from '../../src/payments/domain/reversal-policy';
import { withTimeout } from '../../src/payments/infrastructure/acquirer/simulated-acquirer';
import { CachedMerchantDirectory, RedisIdempotencyCache } from '../../src/payments/infrastructure/redis/redis-adapters';
import { AcquirerTimeoutError } from '../../src/payments/application/ports';
import { loadConfig } from '../../src/shared/config/config';
import { AwsSecretsManagerProvider } from '../../src/shared/secrets/secrets';

const deadRedis: any = new Proxy({}, { get: () => async () => { throw new Error('ECONNREFUSED'); } });

describe('Redis como atajo (fail-open)', () => {
  it('cache de idempotencia: si Redis falla, get regresa null y set no lanza', async () => {
    const cache = new RedisIdempotencyCache(deadRedis);
    await expect(cache.get('m-42', 'k')).resolves.toBeNull();
    await expect(cache.set('m-42', 'k', { requestHash: 'h', response: { status: 201, body: {} } })).resolves.toBeUndefined();
  });

  it('cache-aside de comercios: sin Redis lee de la base', async () => {
    const ds: any = { query: async () => [{ merchant_id: 'm-42', trade_name: 'Tienda', fee_bps: 350, status: 'ACTIVE', provider_id: 1 }] };
    const dir = new CachedMerchantDirectory(deadRedis, ds);
    await expect(dir.get('m-42')).resolves.toMatchObject({ id: 'm-42', feeBps: 350 });
  });

  it('cache-aside: hit en Redis no consulta la base', async () => {
    const redis: any = { get: async () => JSON.stringify({ id: 'm-42', feeBps: 1 }), set: async () => 'OK' };
    const ds: any = { query: jest.fn() };
    await new CachedMerchantDirectory(redis, ds).get('m-42');
    expect(ds.query).not.toHaveBeenCalled();
  });
});

describe('Utilidades', () => {
  it('hash del cuerpo no depende del orden de las llaves', () => {
    expect(requestHash({ a: 1, b: { c: 2, d: 3 } })).toBe(requestHash({ b: { d: 3, c: 2 }, a: 1 }));
    expect(requestHash({ a: 1 })).not.toBe(requestHash({ a: 2 }));
  });

  it('backoff exponencial con tope', () => {
    const noJitter = () => 0;
    expect([1, 2, 3, 4].map((a) => reversalBackoffMs(a, noJitter))).toEqual([2000, 4000, 8000, 16000]);
    expect(reversalBackoffMs(30, noJitter)).toBe(300_000);
  });

  it('withTimeout corta una llamada lenta con AcquirerTimeoutError', async () => {
    const slow = new Promise((r) => setTimeout(r, 200));
    await expect(withTimeout(slow, 20)).rejects.toBeInstanceOf(AcquirerTimeoutError);
  });
});

describe('Configuración y secretos', () => {
  const base = { DB_HOST: 'h', DB_NAME: 'n', DB_USER: 'u', REDIS_URL: 'r', KAFKA_BROKERS: 'k', JWT_ISSUER: 'i', JWT_AUDIENCE: 'a' };

  it('falla al arrancar si falta una variable obligatoria', () => {
    expect(() => loadConfig({ ...base, DB_HOST: '' })).toThrow(/DB_HOST/);
  });

  it('en producción exige Secrets Manager', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', SECRETS_PROVIDER: 'env' })).toThrow(/Secrets Manager/);
  });

  it('AwsSecretsManagerProvider lee y valida el JSON del secreto', async () => {
    const config = loadConfig({ ...base, SECRETS_PROVIDER: 'aws', AWS_SECRET_ID: 'monetix/payments' });
    const send = jest.fn().mockResolvedValue({ SecretString: JSON.stringify({ dbPassword: 'p', jwtPublicKey: 'k', acquirerApiKey: 'a' }) });
    const secrets = await new AwsSecretsManagerProvider(config, { send } as any).load();
    expect(secrets.dbPassword).toBe('p');
    expect(send.mock.calls[0][0].input).toEqual({ SecretId: 'monetix/payments' });
  });

  it('AwsSecretsManagerProvider falla si el secreto está incompleto', async () => {
    const config = loadConfig({ ...base, SECRETS_PROVIDER: 'aws' });
    const send = jest.fn().mockResolvedValue({ SecretString: JSON.stringify({ dbPassword: 'p' }) });
    await expect(new AwsSecretsManagerProvider(config, { send } as any).load()).rejects.toThrow(/jwtPublicKey/);
  });
});
