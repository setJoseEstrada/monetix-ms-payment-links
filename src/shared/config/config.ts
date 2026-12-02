/**
 * Configuración tipada leída UNA vez al arrancar. Si falta algo obligatorio, el proceso
 * no arranca (fail fast) en vez de fallar a media operación.
 * Lo NO sensible vive aquí; lo sensible (contraseñas, llaves) llega por SecretsProvider.
 */
export interface AppConfig {
  nodeEnv: string;
  host: string;
  port: number;
  secretsProvider: 'env' | 'aws';
  /** migrationSecretId: secreto aparte con la contraseña del usuario de migración (solo lo lee el Job de migración). */
  aws: { region: string; secretId: string; migrationSecretId?: string };
  db: {
    host: string;
    port: number;
    /** Host para migrar. En AWS: endpoint directo de RDS (el advisory lock fija la conexión en RDS Proxy). */
    migrationHost: string;
    name: string;
    /** Usuario de la aplicación: solo DML en sus tablas. */
    user: string;
    /** Usuario de migración (dueño del esquema, DDL). Solo lo usa `migrate`. Default: DB_USER. */
    migrationUser: string;
    poolMax: number;
    /**
     * MIGRATIONS_ON_START=true: el proceso aplica las migraciones pendientes al arrancar
     * (protegido con advisory lock). Útil en local o como plan B. En EKS lo recomendado es
     * dejarlo en false y migrar con el initContainer / Job (`node dist/src/migrate.js`).
     */
    migrationsOnStart: boolean;
  };
  redisUrl: string;
  kafkaBrokers: string[];
  jwt: { issuer: string; audience: string; publicKeyPath: string };
  acquirerTimeoutMs: number;
  rateLimitPerMin: number;
  jobsEnabled: boolean;
  reversalMaxAttempts: number;
  /** Dominio público del checkout donde se abre el link: <base>/<token>. */
  paymentLinkBaseUrl: string;
}

function required(name: string, env: NodeJS.ProcessEnv): string {
  const v = env[name];
  if (v === undefined || v === '') throw new Error(`Falta la variable de entorno ${name}`);
  return v;
}

function int(name: string, env: NodeJS.ProcessEnv, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} debe ser un entero positivo`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const provider = (env.SECRETS_PROVIDER ?? 'env') as AppConfig['secretsProvider'];
  if (provider !== 'env' && provider !== 'aws') throw new Error('SECRETS_PROVIDER debe ser env o aws');
  if (provider === 'env' && env.NODE_ENV === 'production') {
    throw new Error('En producción los secretos deben venir de AWS Secrets Manager (SECRETS_PROVIDER=aws)');
  }
  return {
    nodeEnv: env.NODE_ENV ?? 'development',
    host: env.HOST ?? '0.0.0.0',
    port: int('PORT', env, 3000),
    secretsProvider: provider,
    aws: {
      region: env.AWS_REGION ?? 'us-east-1',
      secretId: env.AWS_SECRET_ID ?? 'monetix/payments',
      migrationSecretId: env.AWS_MIGRATION_SECRET_ID || undefined,
    },
    db: {
      host: required('DB_HOST', env),
      port: int('DB_PORT', env, 5432),
      migrationHost: env.DB_MIGRATION_HOST || required('DB_HOST', env),
      name: required('DB_NAME', env),
      user: required('DB_USER', env),
      migrationUser: env.DB_MIGRATION_USER || required('DB_USER', env),
      poolMax: int('DB_POOL_MAX', env, 20),
      migrationsOnStart: (env.MIGRATIONS_ON_START ?? env.MIGRATIONS_RUN) === 'true',
    },
    redisUrl: required('REDIS_URL', env),
    kafkaBrokers: required('KAFKA_BROKERS', env).split(','),
    jwt: {
      issuer: required('JWT_ISSUER', env),
      audience: required('JWT_AUDIENCE', env),
      publicKeyPath: env.JWT_PUBLIC_KEY_PATH ?? './keys/jwt-public.pem',
    },
    acquirerTimeoutMs: int('ACQUIRER_TIMEOUT_MS', env, 5000),
    rateLimitPerMin: int('RATE_LIMIT_PER_MIN', env, 120),
    jobsEnabled: env.JOBS_ENABLED !== 'false',
    reversalMaxAttempts: int('REVERSAL_MAX_ATTEMPTS', env, 5),
    paymentLinkBaseUrl: env.PAYMENT_LINK_BASE_URL ?? 'https://pay.monetix.local/l',
  };
}

