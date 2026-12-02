import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { adminDb, appDb, bootApi, resetState } from './helpers';

/**
 * Mínimo privilegio en la base: la app corre con un usuario que NO puede borrar,
 * NO puede cambiar el esquema y NO puede alterar la bitácora.
 * Si alguien lograra una inyección SQL, el daño posible queda acotado por estos permisos.
 */
describe('Usuarios de base de datos con mínimo privilegio (e2e)', () => {
  let api: INestApplication;
  let app: DataSource;

  beforeAll(async () => {
    api = await bootApi();
    await resetState(api);
    app = appDb(api);
  });
  afterAll(async () => {
    await api.close();
  });

  const denied = /permission denied|must be owner/;

  it('la API se conecta como ms_payment_links_app', async () => {
    expect((await app.query('SELECT current_user AS u'))[0].u).toBe('ms_payment_links_app');
  });

  it('las tablas pertenecen al usuario de migración, no a la app', async () => {
    const [row] = await (await adminDb()).query(`SELECT tableowner FROM pg_tables WHERE tablename = 'payment'`);
    expect(row.tableowner).toBe('monetix_migrator');
  });

  it('la app lee e inserta en sus tablas', async () => {
    await expect(app.query(`SELECT count(*) FROM payment`)).resolves.toBeDefined();
    await expect(app.query(`SELECT trade_name FROM merchant WHERE merchant_id = 'm-42'`)).resolves.toHaveLength(1);
  });

  it.each([
    ['DELETE de cobros', `DELETE FROM payment`],
    ['DROP TABLE', `DROP TABLE payment`],
    ['ALTER TABLE', `ALTER TABLE payment ADD COLUMN x int`],
    ['CREATE TABLE', `CREATE TABLE hack (id int)`],
    ['TRUNCATE', `TRUNCATE audit_log`],
    ['UPDATE de la bitácora', `UPDATE audit_log SET action = 'x'`],
    ['cambiar comisiones del comercio', `UPDATE merchant SET fee_bps = 0`],
    ['cambiar la comisión congelada de un cobro', `UPDATE payment SET fee_bps = 0`],
    ['cambiar el monto de un cobro', `UPDATE payment SET amount_minor = 1`],
    ['cambiar el comercio de un cobro', `UPDATE payment SET merchant_id = 'm-77'`],
  ])('la app NO puede: %s', async (_, sql) => {
    await expect(app.query(sql)).rejects.toThrow(denied);
  });

  it('settlement ya no tiene tablas en esta base (vive en monetix-worker-settlement)', async () => {
    const rows = await (await adminDb()).query(`SELECT tablename FROM pg_tables WHERE tablename IN ('ledger_entry','merchant_balance','processed_event')`);
    expect(rows).toEqual([]);
  });

  it('el usuario de solo lectura no ve PII', async () => {
    const ro = await new DataSource({
      type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
      username: 'monetix_readonly', password: 'readonly_local_only',
    }).initialize();
    try {
      await expect(ro.query(`SELECT count(*) FROM payment`)).resolves.toBeDefined();
      await expect(ro.query(`SELECT * FROM customer`)).rejects.toThrow(denied);
      await expect(ro.query(`UPDATE payment SET status = 'APPROVED'`)).rejects.toThrow(denied);
    } finally {
      await ro.destroy();
    }
  });
});
