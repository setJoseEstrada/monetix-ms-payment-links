# Guía del proyecto · monetix-ms-payment-links

Guía para quien se integra al equipo: qué es el servicio, cómo está organizado, cómo levantarlo, qué pruebas lo protegen y cómo agregar un endpoint sin romper las reglas.

---

## 1. Qué es y para qué sirve

`monetix-ms-payment-links` es el microservicio de **links de pago y cobros** de Monetix.

| Responsabilidad | Detalle |
|---|---|
| Links de pago | Un comercio genera un link (monto, moneda, vencimiento), lo envía al cliente y consulta su estado y su historial |
| Cobros | Registra el cobro con tarjeta **tokenizada** ante el adquirente, sin cobrar dos veces aunque el cliente reintente |
| Fallas | Si el banco no responde a tiempo, no reintenta el cargo: agenda un **reverso** |
| Eventos | Publica `payment.status-changed` en Kafka para conciliación, notificaciones y settlement |
| Settlement | **Otro servicio**, `monetix-worker-settlement` (repo y base propios), abona el saldo del comercio exactamente una vez |

**Fuera de este servicio:**
- El número de tarjeta: lo tokeniza el vault del procesador.
- La autenticación de usuarios: la hace el IdP, que emite el JWT.
- El envío real de SMS, correo o WhatsApp.

## 2. Arquitectura

**Hexagonal ligera (puertos y adaptadores).** La regla: las dependencias apuntan hacia el dominio.

```
src/
  payments/                      contexto de links y cobros
    domain/                      reglas puras: Payment, PaymentLink, Money, transiciones
    application/                 casos de uso + ports/ (interfaces de lo que necesitan)
    infrastructure/
      http/                      controllers y DTOs (adaptador de ENTRADA)
      persistence/               PostgreSQL vía TypeORM (adaptador de SALIDA)
      redis/  kafka/  acquirer/  más adaptadores de salida
      jobs/                      reversos, relay del outbox, expiración (entrada temporizada)
    payments.module.ts           composition root: qué adaptador implementa cada puerto
  shared/                        auth (JWT, roles, rate limit), config, secretos, logging, errores
  main.ts · migrate.ts           los dos puntos de entrada
contracts/                       esquema del evento payment.status-changed v2 (contrato con consumidores)
migrations/                      esquema versionado (SQL explícito)
test/unit · test/e2e · load/     pruebas
contracts/  docs/api/              contratos del evento y de la API
(despliegue: repo monetix-platform-deploy, GitOps con Argo CD)
```

### Los dos modos del binario

Es **la misma imagen Docker** con dos formas de arrancar (`docker/entrypoint.sh`):

| Modo | Entrada | Qué hace | Termina |
|---|---|---|---|
| `migrate` | `src/migrate.ts` | Aplica migraciones pendientes con el usuario de migración y un advisory lock | Sí, con código 0 o 1 |
| `api` | `src/main.ts` | API HTTP + relay del outbox + jobs de reversos y expiración | No, es un servidor |

Una sola imagen para los dos modos asegura que la migración y la app que la usa salgan del mismo commit.

### Flujo de un cobro

```
POST /v1/payments
  1. RESERVAR  (tx)  idempotency_key ON CONFLICT DO NOTHING -> payment PENDING
  2. COBRAR    (sin tx)  adquirente con timeout 5 s
  3. FINALIZAR (tx)  payment APPROVED/DECLINED/PENDING_REVERSAL + outbox_event + respuesta guardada
relay  outbox_event -> Kafka
worker      (monetix-worker-settlement) inbox + ledger + saldo en SU base -> commit del offset
```

### Datos

- Ver [`MANUAL_TECNICO.md`](MANUAL_TECNICO.md): diagrama ER, diccionario y estándares ISO y PCI.
- **Usuarios de base de datos** (mínimo privilegio):

  | Usuario | Lo usa | Puede |
  |---|---|---|
  | `monetix_migrator` | modo `migrate` | DDL: es el dueño de las tablas |
  | `ms_payment_links_app` | modo `api` | SELECT/INSERT/UPDATE en sus tablas, solo SELECT en catálogos, solo INSERT en bitácoras. **Nunca DELETE ni DDL** |
  | `monetix_readonly` | reportes y soporte | SELECT de todo excepto PII (`customer`) e `idempotency_key` |

  Los roles los crea infraestructura (`docker/postgres-init.sql` en local, `db/payment-links/create-roles.sql` del repo monetix-platform-deploy en AWS). Los permisos sobre tablas los da la migración `1733000000001-LeastPrivilegeGrants`.

## 3. Requisitos y arranque

| Herramienta | Versión |
|---|---|
| Node.js | 22+ |
| Docker Desktop / Compose v2 | 24+ |
| Puertos libres en 127.0.0.1 | 55432, 56379, 59094, 3100, 3101 |

```bash
npm install
cp .env.desarrollo .env          # ejemplo listo para el docker-compose del repo
npm run keys:generate            # llaves RSA del JWT en ./keys
docker compose up -d --wait postgres redis kafka
docker compose run --rm kafka-init
npm run start:api                # :3100 (migra al arrancar: MIGRATIONS_ON_START=true)
# saldo: ../monetix-worker-settlement -> npm start (:3101)
```

### Archivos de ambiente

| Archivo | Uso |
|---|---|
| `.env.desarrollo` | Local con docker compose. Usuarios y contraseñas de ejemplo |
| `.env.qa` | Forma de QA/staging: direcciones AWS ficticias, sin contraseñas (Secrets Manager) |
| `.env.produccion` | Forma de producción. En EKS va en el ConfigMap |
| `.env` | Tu copia local (ignorada por git) |

Variables más importantes:

| Variable | Para qué |
|---|---|
| `SECRETS_PROVIDER` | `env` (local) o `aws` (Secrets Manager) |
| `DB_USER` / `DB_MIGRATION_USER` | Usuario de la app y usuario de migración |
| `DB_MIGRATION_HOST` | Opcional. Host para migrar; en AWS el endpoint directo de RDS (la app usa RDS Proxy) |
| `DB_POOL_MAX` | Conexiones por pod. La base recibe réplicas × este valor |
| `MIGRATIONS_ON_START` | `true` -> la API migra al arrancar. En EKS `false`: migra el modo `migrate` |
| `JOBS_ENABLED` | `false` en pruebas (los jobs se invocan a mano) |
| `RATE_LIMIT_PER_MIN` | Peticiones por comercio por minuto |
| `ACQUIRER_TIMEOUT_MS` | Timeout al adquirente (5000) |

### Tokens de prueba

```bash
npm run -s token -- --merchant m-42 --roles gerente      # colaborador | auditor | gerente | api_client
```

| Rol | Puede |
|---|---|
| `colaborador` | Ver links y cobros |
| `auditor` | Solo lectura: links, cobros, saldo y bitácora |
| `gerente` | Generar y cancelar links, cancelar cobros, ver todo |
| `api_client` | Backend del comercio: cobrar y consultar |

## 4. Pruebas base de funcionalidad

```bash
npm run test:unit     # 68, sin Docker
npm run test:e2e      # 76, con PostgreSQL, Redis y Kafka reales (compose arriba)
npm test              # 144
```

| Suite | Garantiza |
|---|---|
| `payment.spec.ts`, `money.spec.ts` | Transiciones de estado válidas, dinero en enteros y redondeo bancario |
| `create-payment.spec.ts` | Idempotencia, timeout -> reverso, cancelación, Redis caído (con repositorios en memoria) |
| `contract.spec.ts` | El evento que publica la API cumple el esquema v2 (comisión congelada, traceparent en headers) |
| `security.spec.ts` | Roles, 9 ataques de JWT, redacción de logs |
| `security.e2e-spec.ts` | 401/403/404/400/413/429 de punta a punta y aislamiento por comercio |
| `payments.e2e-spec.ts` | 20 peticiones simultáneas = 1 cobro, reversos con SKIP LOCKED, cobro huérfano |
| `payment-links.e2e-spec.ts` | Ciclo del link, pagos simultáneos, historial, confirmación |
| `event-publishing.e2e-spec.ts` | Cobro -> outbox -> Kafka real: esquema v2, traza continua, comisión congelada, Kafka caído |
| `db-permissions.e2e-spec.ts` | La app no puede borrar, alterar el esquema ni la bitácora |

**Smoke test manual** (servicio arriba):

```bash
API=$(npm run -s token -- --roles api_client)
curl -s -X POST localhost:3100/v1/payments -H "Authorization: Bearer $API" -H "Idempotency-Key: $(uuidgen)" \
  -H 'Content-Type: application/json' \
  -d '{"merchantId":"m-42","amount":15000,"currency":"MXN","reference":"smoke-1","cardToken":"tok_approve"}'
# -> 201 APPROVED. Repite el MISMO comando con la MISMA llave -> misma respuesta, sin segundo cargo.
```

**Postman:** `npm run postman:env` genera los tokens; después importa la colección de `postman/`. Ver [`postman/README.md`](../postman/README.md).

Carga: `npm run load:smoke`, `load:idempotency`, `load:spike` y `load:verify` (ver README).

## 5. Cómo agregar un endpoint nuevo

Ejemplo: **`POST /v1/payment-links/:id/resend`**, reenviar un link por otro canal.

1. **Dominio.** ¿Hay una regla nueva? Agrégala a la entidad, sin NestJS ni SQL: "solo se reenvía un link ACTIVE" va en `PaymentLink`, con su prueba en `test/unit/payment.spec.ts`.
2. **Puerto.** Si necesitas algo de afuera, defínelo como interfaz en `application/ports/index.ts`. Aquí ya existe `PaymentLinkRepository.insertDispatch`.
3. **Caso de uso** en `application/`:
   - recibe `RequestContext` (el principal sale del token);
   - usa `uow.run(tx => …)` si escribe;
   - registra en `audit` las acciones que cambian algo;
   - lanza errores de dominio (`NotFoundError`, `InvalidTransitionError`), nunca `HttpException`.
4. **SQL** en `infrastructure/persistence`:
   - parámetros siempre ligados (`$1`);
   - **siempre filtrar por `merchant_id`**;
   - cambios de estado con `WHERE status = '<esperado>'`.
5. **DTO** en `infrastructure/http/dto.ts` con `class-validator`. Todo campo validado; los extras se rechazan solos.
6. **Controller:** `@RequirePermissions('links:create')` es **obligatorio**. Sin él, el endpoint responde 403. Usa `ParseUUIDPipe` en ids.
7. **Permisos:** si es una capacidad nueva, agrega el permiso en `shared/auth/permissions.ts` y decide qué roles lo tienen.
8. **Base de datos:** si hay tabla o columna nueva, crea una **migración nueva** (nunca edites una aplicada) y agrega sus `GRANT` para el rol de la app.
9. **Errores:** si creaste un error de dominio nuevo, mapéalo a su status en `shared/http/domain-exception.filter.ts`.
10. **Pruebas:**
    - unitaria del caso de uso;
    - e2e del camino feliz, 403 por rol, 404 de otro comercio y 400 de validación.
11. **Documentación:** README (endpoints) y `MANUAL_TECNICO.md` si cambió el modelo.

### Checklist antes del PR

- [ ] `npm test` en verde.
- [ ] El endpoint declara su permiso.
- [ ] Toda consulta filtra por el comercio del token.
- [ ] Sin datos de tarjeta, PII ni secretos en logs ni respuestas.
- [ ] Dinero en centavos enteros.
- [ ] Llamadas a terceros fuera de transacciones, con timeout.
- [ ] Migración nueva compatible hacia atrás (expand/contract) y con sus GRANT.
- [ ] Si cambia el evento: actualizar `contracts/` aquí **y** en cada consumidor. Si el cambio es incompatible, versión nueva del esquema y desplegar primero los consumidores.

## 6. Convenciones

| Estilo | Dónde |
|---|---|
| `camelCase` | Variables, funciones, propiedades, JSON de la API |
| `PascalCase` | Clases, interfaces, enums |
| `UPPER_SNAKE_CASE` | Constantes, tokens DI, valores de estado |
| `snake_case` | Tablas y columnas |
| `kebab-case` | Archivos (`create-payment.use-case.ts`) |

Sufijos con significado: `*Minor` (centavos), `*At` (fechas) e `is*`/`has*` (booleanos).

## 7. Operación

- **Logs:** JSON, con `X-Request-Id` para correlacionar.
- **Alertas sugeridas:**
  - cobros en `REVERSAL_FAILED`;
  - mensajes en la DLQ;
  - lag del consumer group `settlement` (lo vigila el worker);
  - `outbox_event` con pendientes de más de 1 min.
- **Despliegue:** ver [`CICD.md`](CICD.md).
