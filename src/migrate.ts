import 'reflect-metadata';
import { loadConfig } from './shared/config/config';
import { runMigrations } from './shared/infrastructure/database';
import { secretsProviderFor } from './shared/secrets/secrets';

/**
 * Modo `migrate`: aplica las migraciones pendientes y TERMINA (código 0 = ok, 1 = error).
 * Lo ejecuta el initContainer o el Job de Kubernetes, o `npm run migration:run` en local.
 * Se conecta con el usuario de MIGRACIÓN (DB_MIGRATION_USER), el único que puede hacer DDL.
 * El advisory lock evita que dos réplicas migren al mismo tiempo.
 */
async function main() {
  const config = loadConfig();
  const secrets = await secretsProviderFor(config).load();
  const applied = await runMigrations(config, secrets);
  console.log(JSON.stringify({ level: 'info', msg: 'migraciones aplicadas', usuario: config.db.migrationUser, aplicadas: applied }));
}

main().catch((e) => {
  console.error(JSON.stringify({ level: 'error', msg: 'migración fallida', err: (e as Error).message }));
  process.exit(1);
});
