import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { readFileSync } from 'fs';
import { AppConfig } from '../config/config';

/** Lo único sensible que el servicio necesita. */
export interface AppSecrets {
  /** Contraseña del usuario de la aplicación (DB_USER). */
  dbPassword: string;
  /** Contraseña del usuario de migración. Solo existe en el proceso `migrate`. */
  dbMigrationPassword?: string;
  jwtPublicKey: string;
  acquirerApiKey: string;
}

/** Puerto (patrón Strategy): de dónde salen los secretos depende del ambiente. */
export interface SecretsProvider {
  load(): Promise<AppSecrets>;
}

/** Local y pruebas: variables de entorno y un archivo .pem que NO se sube al repo. */
export class EnvSecretsProvider implements SecretsProvider {
  constructor(
    private readonly config: AppConfig,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async load(): Promise<AppSecrets> {
    return {
      dbPassword: this.env.DB_PASSWORD ?? '',
      dbMigrationPassword: this.env.DB_MIGRATION_PASSWORD || undefined,
      jwtPublicKey: this.env.JWT_PUBLIC_KEY ?? readFileSync(this.config.jwt.publicKeyPath, 'utf8'),
      acquirerApiKey: this.env.ACQUIRER_API_KEY ?? '',
    };
  }
}

/**
 * EKS: AWS Secrets Manager. No hay access keys en ningún lado: el SDK toma credenciales
 * temporales de EKS Pod Identity (o IRSA) por la cadena de credenciales por defecto.
 * El secreto está cifrado con una llave KMS propia; el rol del pod solo puede leer ESTE secreto
 * (secretsmanager:GetSecretValue sobre su ARN + kms:Decrypt sobre esa llave).
 */
export class AwsSecretsManagerProvider implements SecretsProvider {
  constructor(
    private readonly config: AppConfig,
    private readonly client = new SecretsManagerClient({ region: config.aws.region }),
  ) {}

  async load(): Promise<AppSecrets> {
    const out = await this.client.send(new GetSecretValueCommand({ SecretId: this.config.aws.secretId }));
    if (!out.SecretString) throw new Error('El secreto no tiene SecretString');
    const parsed = JSON.parse(out.SecretString) as Partial<AppSecrets>;
    for (const k of ['dbPassword', 'jwtPublicKey', 'acquirerApiKey'] as const) {
      if (!parsed[k]) throw new Error(`El secreto no contiene ${k}`);
    }
    const secrets = parsed as AppSecrets;
    // La contraseña del usuario de migración vive en OTRO secreto que solo puede leer el rol del Job de migración.
    if (this.config.aws.migrationSecretId) {
      const mig = await this.client.send(new GetSecretValueCommand({ SecretId: this.config.aws.migrationSecretId }));
      secrets.dbMigrationPassword = (JSON.parse(mig.SecretString ?? '{}') as { dbPassword?: string }).dbPassword;
      if (!secrets.dbMigrationPassword) throw new Error('El secreto de migración no contiene dbPassword');
    }
    return secrets;
  }
}

export function secretsProviderFor(config: AppConfig): SecretsProvider {
  return config.secretsProvider === 'aws' ? new AwsSecretsManagerProvider(config) : new EnvSecretsProvider(config);
}
