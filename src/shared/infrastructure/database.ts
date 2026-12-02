import { DataSource } from 'typeorm';
import { InitialSchema1733000000000 } from '../../../migrations/1733000000000-InitialSchema';
import { LeastPrivilegeGrants1733000000001 } from '../../../migrations/1733000000001-LeastPrivilegeGrants';
import { SettlementSplit1733000000002 } from '../../../migrations/1733000000002-SettlementSplit';
import { AppConfig } from '../config/config';
import { AppSecrets } from '../secrets/secrets';

export const MIGRATIONS = [InitialSchema1733000000000, LeastPrivilegeGrants1733000000001, SettlementSplit1733000000002];

/**
 * Dos identidades de base de datos (mínimo privilegio):
 *  - usuario de MIGRACIÓN (dueño del esquema, puede hacer DDL): solo lo usa `migrate`.
 *  - usuario de la APLICACIÓN: solo SELECT/INSERT/UPDATE en sus tablas, sin DELETE ni DDL.
 * Si el código tuviera una inyección SQL, el atacante no podría borrar tablas ni la bitácora.
 */
export function buildDataSource(
  config: AppConfig,
  credentials: { user: string; password: string; host?: string },
): DataSource {
  return new DataSource({
    type: 'postgres',
    host: credentials.host ?? config.db.host,
    port: config.db.port,
    database: config.db.name,
    username: credentials.user,
    password: credentials.password,
    migrations: MIGRATIONS,
    migrationsTransactionMode: 'each',
    synchronize: false, // nunca en pagos: el esquema solo cambia por migraciones revisadas
    logging: false,
    extra: {
      max: config.db.poolMax,
      // Ninguna consulta debe tardar más de 5 s; si pasa, mejor fallar que acaparar el pool.
      statement_timeout: 5_000,
      idle_in_transaction_session_timeout: 10_000,
    },
  });
}

/** Número arbitrario y fijo que identifica "el lock de migraciones" de este servicio. */
const MIGRATION_LOCK_ID = 7_340_001;

/**
 * Aplica las migraciones con el usuario de migración y un advisory lock: si arrancan varias
 * réplicas a la vez, migra una sola; las demás esperan y encuentran todo aplicado.
 */
export async function runMigrations(config: AppConfig, secrets: AppSecrets): Promise<string[]> {
  const ds = await buildDataSource(config, {
    host: config.db.migrationHost,
    user: config.db.migrationUser,
    password: secrets.dbMigrationPassword ?? secrets.dbPassword,
  }).initialize();
  const runner = ds.createQueryRunner();
  try {
    await runner.connect();
    await runner.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    const applied = await ds.runMigrations();
    return applied.map((m) => m.name);
  } finally {
    await runner.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => undefined);
    await runner.release();
    await ds.destroy();
  }
}

/** Conexión de la aplicación. Si MIGRATIONS_ON_START=true, migra antes (con el usuario de migración). */
export async function initDataSource(config: AppConfig, secrets: AppSecrets): Promise<DataSource> {
  if (config.db.migrationsOnStart) await runMigrations(config, secrets);
  return buildDataSource(config, { user: config.db.user, password: secrets.dbPassword }).initialize();
}
