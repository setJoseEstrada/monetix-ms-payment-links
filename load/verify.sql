-- Después de una prueba de carga: el dinero cuadra y no hay duplicados.
\echo '1) Cobros por llave de idempotencia (debe ser 0 filas):'
SELECT k.merchant_id, k.idem_key, count(*) FROM idempotency_key k JOIN payment p ON p.payment_id = k.payment_id
 GROUP BY 1,2 HAVING count(*) > 1;

-- El cuadre saldo = ledger vive en monetix-worker-settlement (npm run verify).

\echo '2b) Tormenta de idempotencia: cobros por referencia storm-* (debe ser 1 por referencia):'
SELECT reference, count(*) FROM payment WHERE reference LIKE 'storm-%' GROUP BY 1;

\echo '3) Eventos sin publicar en el outbox:'
SELECT count(*) AS pendientes FROM outbox_event WHERE published_at IS NULL;

\echo '4) Cobros por estado:'
SELECT status, count(*) FROM payment GROUP BY 1 ORDER BY 1;
