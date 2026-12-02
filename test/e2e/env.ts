/** Entorno de pruebas e2e: base monetix_test, jobs apagados (se invocan a mano), timeout corto. */
Object.assign(process.env, {
  NODE_ENV: 'test',
  SECRETS_PROVIDER: 'env',
  DB_HOST: process.env.DB_HOST ?? 'localhost',
  // Puertos del host: los mismos MONETIX_* del docker-compose (por si los cambiaste).
  DB_PORT: process.env.MONETIX_PG_PORT ?? '55432',
  DB_NAME: 'monetix_test',
  // Mismos usuarios con mínimo privilegio que en desarrollo: si falta un GRANT, las e2e lo detectan.
  DB_USER: 'ms_payment_links_app',
  DB_PASSWORD: 'app_local_only',
  DB_MIGRATION_USER: 'monetix_migrator',
  DB_MIGRATION_PASSWORD: 'migrator_local_only',
  // Solo para que las pruebas limpien y verifiquen (TRUNCATE, consultas de control).
  TEST_ADMIN_DB_USER: 'monetix',
  TEST_ADMIN_DB_PASSWORD: 'monetix_local_only',
  MIGRATIONS_ON_START: 'true',
  REDIS_URL: `redis://localhost:${process.env.MONETIX_REDIS_PORT ?? '56379'}/1`, // base 1 de Redis: no toca la de desarrollo
  KAFKA_BROKERS: `localhost:${process.env.MONETIX_KAFKA_PORT ?? '59094'}`,
  JWT_PUBLIC_KEY_PATH: './keys/jwt-public.pem',
  JWT_ISSUER: 'https://auth.monetix.local',
  JWT_AUDIENCE: 'monetix-ms-payment-links',
  ACQUIRER_API_KEY: 'sim_test',
  ACQUIRER_TIMEOUT_MS: '300',
  RATE_LIMIT_PER_MIN: '1000',
  JOBS_ENABLED: 'false',
  REVERSAL_MAX_ATTEMPTS: '3',
});
