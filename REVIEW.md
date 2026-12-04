# REVIEW.md - Parte B: revisión del código del proveedor

El PR no debe fusionarse. Tiene una llave de producción expuesta, guarda CVV, escribe datos de tarjeta en logs, puede cobrar dos veces y puede perder o duplicar abonos al comercio.

Severidad: bloqueante (seguridad, cumplimiento o dinero), alta (fallas que pierden o duplican operaciones), media y menor.

---

## `payments.service.ts`

### 1. Llave de producción en el código (severidad bloqueante)
```ts
private readonly ACQUIRER_KEY = 'sk_live_9f8a...'; // (enmascarada aquí a propósito: nunca se repite un secreto, aunque sea de ejemplo)
```
- **Qué está mal:** una credencial `live` queda en el repositorio, en su historial, en cada imagen de Docker y en cada laptop que clone el repo.
- **Por qué importa:** con esa llave cualquiera puede cobrar o reversar a nombre de Monetix. Además, rotarla obliga a redesplegar.
- **Corrección:**
  - **revocar y rotar la llave hoy**, porque ya está comprometida aunque se borre del código;
  - leerla de AWS Secrets Manager con un rol de Pod Identity;
  - agregar un escáner de secretos (gitleaks) al pipeline.

  Ver [`src/shared/secrets/secrets.ts`](src/shared/secrets/secrets.ts).

### 2. Se recibe PAN y CVV (severidad bloqueante)
```ts
pan: dto.pan, cvv: dto.cvv
```
- **Qué está mal:** el caso dice que llega un `cardToken`, *nunca* el número de tarjeta. Aceptar PAN y CVV mete a todo el servicio (logs, BD, backups) en alcance PCI DSS.
- **Corrección:**
  - el DTO solo acepta `cardToken` con formato `tok_*`;
  - `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })` responde 400 si llegan `pan` o `cvv`;
  - la tokenización ocurre en el vault del procesador, antes de llegar aquí.

### 3. Se guarda el CVV "para reintentos" (severidad bloqueante)
```ts
payment.cvv = dto.cvv; // para reintentos
```
- **Qué está mal:** PCI DSS no permite guardar el CVV **después de la autorización, aunque esté cifrado**.
- **Por qué importa:** el propósito del comentario es reintentar el cargo, y eso es justamente lo que **no** se debe hacer (ver el hallazgo 7).
- **Corrección:** eliminar la columna y la asignación, y purgar los datos ya guardados (incluidos backups). Esto es un incidente de cumplimiento y hay que reportarlo.

### 4. Datos de tarjeta en los logs (severidad bloqueante)
```ts
this.logger.log(`Nuevo cobro: ${JSON.stringify(dto)}`);
```
- **Qué está mal:** se escribe el DTO completo (PAN, CVV y token) en texto plano. Los logs se replican a CloudWatch, a proveedores de observabilidad y a laptops de soporte.
- **Corrección:**
  - loguear solo identificadores (`paymentId`, `merchantId`, `requestId`);
  - configurar `redact` en pino como red de seguridad;
  - agregar una prueba que falle si un dato sensible aparece en un log.

  Ver [`src/shared/http/logging.module.ts`](src/shared/http/logging.module.ts) y [`test/unit/security.spec.ts`](test/unit/security.spec.ts).

### 5. Idempotencia solo en Redis, sin comercio en la llave y escrita al final (severidad bloqueante)
```ts
const cached = await this.redis.get(idemKey);
...
await this.redis.set(idemKey, JSON.stringify(payment)); // al final
```
Problemas:
- **(a) Se escribe al final.** Dos reintentos simultáneos leen "no hay nada" y **los dos cobran**.
- **(b) Redis no es la garantía.** Si se reinicia, se llena (`allkeys-lru`) o la llave expira, el reintento cobra de nuevo.
- **(c) La llave no incluye el comercio.** Dos comercios con la misma `Idempotency-Key` comparten respuesta, así que uno puede **ver el cobro del otro**.
- **(d) No se compara el cuerpo.** Misma llave con otro monto devuelve el cobro anterior en lugar de 422.
- **(e) No tiene TTL.**

**Corrección:**
1. Reservar la llave **antes** de cobrar con PK `(merchant_id, idem_key)` en PostgreSQL (`INSERT ... ON CONFLICT DO NOTHING`).
2. Guardar el hash SHA-256 del cuerpo: si es distinto, 422; si está en proceso, 409.
3. Usar Redis solo como atajo con TTL.

Ver [`src/payments/application/create-payment.use-case.ts`](src/payments/application/create-payment.use-case.ts).

### 6. Comisión con flotantes y sumada al monto que se cobra (severidad bloqueante)
```ts
const amount: number = parseFloat(dto.amount) * 1.035; // comisión
```
- **Qué está mal:**
  - `parseFloat` y la multiplicación por `1.035` producen errores de redondeo (`100.1 * 1.035 = 103.60349999999998`);
  - se **le cobra al tarjetahabiente** un 3.5 % extra que no autorizó;
  - el monto guardado deja de coincidir con el que pidió el comercio.
- **Corrección:**
  - montos en **centavos enteros**;
  - al cliente se le cobra exactamente `amount`;
  - la comisión es del **comercio** y se descuenta en settlement con aritmética entera (puntos base y redondeo bancario).

  Ver [`src/shared/domain/money.ts`](src/shared/domain/money.ts).

### 7. Sin timeout ni manejo de "resultado desconocido" (severidad bloqueante)
```ts
const res = await this.acquirer.charge({...});
payment.status = res.approved ? 'APPROVED' : 'DECLINED';
```
- **Qué está mal:** no hay timeout. Si el adquirente tarda, el request y la conexión se quedan colgados.
- **Qué pasa si truena (timeout, 5xx o red):**
  - la excepción sube;
  - el cobro queda `CREATED` para siempre;
  - el cliente pudo haber sido cobrado, pero nadie lo sabe.

  Cualquier respuesta que no sea un rechazo explícito se trata como `DECLINED`.
- **Corrección:**
  - timeout de 5 s;
  - timeout o 5xx pasa a `PENDING_REVERSAL` con un reverso agendado (worker con `SKIP LOCKED`, backoff y `REVERSAL_FAILED` con alerta);
  - **nunca reintentar el cargo**.

### 8. Dual write: BD, Kafka y Redis sin atomicidad (severidad alta)
```ts
await this.repo.save(payment);
await this.kafka.send('payment.status-changed', payment);
await this.redis.set(...);
```
- **Qué está mal:**
  - si el proceso muere entre `save` y `send`, el cobro existe pero **nunca se publica**, y el comercio nunca recibe su saldo;
  - si `send` funciona y algo posterior falla, el cliente reintenta y se cobra o publica dos veces.
- **Corrección:** patrón **Outbox**. El evento se inserta en `outbox_event` en la **misma transacción** del cambio de estado, y un relay lo publica (at-least-once) con productor idempotente.

### 9. Se publica la entidad completa en Kafka (severidad alta)
```ts
await this.kafka.send('payment.status-changed', payment);
```
- **Qué está mal:**
  - el mensaje lleva el **CVV** (asignado una línea antes) y cualquier columna interna;
  - no hay `eventId` para deduplicar, ni versión de esquema, ni `key`, así que no hay orden por cobro.
- **Corrección:** un contrato explícito `{ eventId, schemaVersion, paymentId, merchantId, status, amount, currency, occurredAt }`, con `key = paymentId`.

### 10. No se valida que el comercio sea el del token (severidad alta)
- **Qué está mal:** `dto.merchantId` se usa tal cual. Cualquier cliente autenticado puede cobrar a nombre de otro comercio.
- **Corrección:** el comercio sale del JWT. Si el cuerpo trae otro, 403, y todas las consultas filtran por `merchant_id`.

### 11. Spread del DTO al guardar (severidad media)
```ts
this.repo.save({ ...dto, amount, status: 'CREATED' });
```
- **Qué está mal:** persiste cualquier campo extra que venga en el cuerpo (*mass assignment*), incluidos `pan` y `cvv`.
- **Corrección:** construir la entidad campo por campo desde un DTO validado. Lo ideal es usar una entidad de dominio con su propio constructor.

### 12. Estado con strings sueltos y sin máquina de estados (severidad media)
- **Qué está mal:** `'CREATED'`, `'APPROVED'` y `'DECLINED'` son literales sin transiciones definidas. Nada impide pasar de `DECLINED` a `APPROVED`.
- **Corrección:** un enum con una tabla de transiciones permitidas, y actualizaciones condicionadas al estado (`UPDATE ... WHERE status = 'PENDING'`).

### 13. Se devuelve la entidad completa al cliente (severidad menor)
Expone columnas internas, y hoy también el CVV. Hay que responder con un DTO de salida explícito.

---

## `settlement.consumer.ts`

### 14. Commit del offset en `finally`: los errores pierden dinero (severidad bloqueante)
```ts
} catch (e) { this.logger.error(e); }
finally { await this.consumer.commitOffsets([...]); }
```
- **Qué está mal:** si falla la BD o el parseo, el error solo se registra y **el offset se confirma igual**. El evento se pierde para siempre y el comercio no recibe su abono.
- **Corrección:**
  - commit **solo después** del commit de la transacción;
  - errores transitorios: reintentos con backoff;
  - mensajes veneno o reintentos agotados: **DLQ** (`payment.status-changed.DLQ`) con cabeceras del error y del offset original, y después commit;
  - si publicar en la DLQ falla, no hay commit.

  Ver [`settlement-message-handler.ts`](https://github.com/setJoseEstrada/monetix-worker-settlement/blob/main/src/infrastructure/kafka/settlement-message-handler.ts) en el repositorio `monetix-worker-settlement`.

### 15. Sin idempotencia: un evento repetido abona dos veces (severidad bloqueante)
- **Qué está mal:** Kafka entrega *al menos una vez* (rebalanceo, reinicio, reenvío del relay), y cada entrega suma el monto otra vez.
- **Corrección:**
  - `processed_event (consumer, event_id)` con `INSERT ... ON CONFLICT DO NOTHING` en la misma transacción del abono (patrón Inbox);
  - además, `UNIQUE (payment_id, entry_type)` en `ledger_entry` como segunda red.

### 16. Lost update en el saldo (severidad bloqueante)
```ts
const m = await this.merchants.findOne(evt.merchantId);
m.balance = m.balance + evt.amount;
await this.merchants.save(m);
```
- **Qué está mal:** leer, sumar en JS y guardar. Dos consumidores (particiones distintas del mismo comercio) leen el mismo saldo y **uno pisa al otro**.
- **Corrección:** `UPDATE merchant_balance SET balance_minor = balance_minor + $1` (atómico en la BD) o `SELECT ... FOR UPDATE`. Además, un ledger *append-only* para poder reconstruir y conciliar.

### 17. Abona cualquier estado (severidad bloqueante)
- **Qué está mal:** suma `evt.amount` sin mirar `evt.status`, así que un `DECLINED` o un `REVERSED` **también abonan**.
- **Corrección:**
  - `APPROVED`: CREDIT del neto;
  - `CANCELLED`: DEBIT;
  - `DECLINED` y `REVERSED`: se registran como procesados sin tocar el saldo.

### 18. Sin validación del mensaje (severidad alta)
- **Qué está mal:**
  - `JSON.parse` sin esquema;
  - `findOne` puede devolver `null`, y entonces `m.balance` lanza `TypeError`, que el `catch` se traga y el `finally` confirma;
  - montos como string o float se suman mal (`"100" + 50 = "10050"`).
- **Corrección:** validar el contrato versionado. Lo inválido va a la DLQ como veneno.

### 19. Monto bruto en lugar de neto, y sin moneda (severidad media)
Se abona el bruto (o el bruto con la comisión mal sumada, ver el hallazgo 6) y se ignora la moneda. Hay que abonar el neto por `(merchant_id, currency)`.

---

## Pruebas que pediría en este PR

- Mismo `Idempotency-Key` en 20 peticiones simultáneas: 1 cargo.
- Redis vacío entre reintentos: 1 cargo.
- Timeout del adquirente: `PENDING_REVERSAL`, luego `REVERSED`, sin segundo cargo.
- El mismo evento entregado dos veces: saldo sumado una vez.
- `DECLINED` no abona.
- Mensaje inválido: DLQ y el consumidor sigue.
- Logs sin PAN, CVV ni token.
- Cuerpo con `pan` o `cvv`: 400.

Todas están implementadas en este repositorio: `test/unit` y `test/e2e`.
