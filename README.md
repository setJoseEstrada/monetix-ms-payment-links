# monetix-ms-payment-links

Microservicio de **links de pago y cobros** de Monetix (caso práctico, Desarrollador Backend Senior).

Qué hace:
- Registra cobros con tarjeta tokenizada de forma idempotente.
- Maneja timeouts del adquirente con reversos.
- Administra el ciclo de vida de los links de pago.
- Publica `payment.status-changed` en Kafka.
- El saldo del comercio lo abona **otro servicio**, [`monetix-worker-settlement`](https://github.com/setJoseEstrada/monetix-worker-settlement), con su propia base. Se comunican solo por el evento `payment.status-changed` v2.

**Stack:** NestJS 10 · TypeScript (strict) · TypeORM 0.3 · PostgreSQL 16 · Kafka 3.8 (KRaft) · Redis 7 · Jest + Supertest · k6.

---

## 0. Inicio rápido para evaluar (Windows, macOS o Linux)

Son **dos repositorios** que se comunican por Kafka. Esta guía levanta los dos y prueba todo.

**Instala antes:** [Git](https://git-scm.com/), [Node.js 22 LTS](https://nodejs.org/) y [Docker Desktop](https://www.docker.com/products/docker-desktop/) (en Windows, con el backend WSL 2). Abre Docker Desktop y espera a que diga *Engine running*.

**1. Clona los dos repos en la misma carpeta**

```bash
git clone https://github.com/setJoseEstrada/monetix-ms-payment-links.git
git clone https://github.com/setJoseEstrada/monetix-worker-settlement.git
```

**2. Opción A · Levantar TODO con Docker Compose (recomendada para evaluar)**

Un solo comando levanta PostgreSQL, Redis, Kafka, la API, el worker de settlement y la base propia del worker. Usa la misma imagen (`Dockerfile`) que se desplegaría.

```bash
cd monetix-ms-payment-links
docker compose --profile app up -d --build --wait
```

- La primera vez tarda unos minutos (construye las dos imágenes).
- Crea solo las llaves del JWT local en `./keys` (hace lo mismo que `npm run keys:generate`, no lo corras tú), migra las dos bases y crea los tópicos.
- Comprueba: http://localhost:3100/health y http://localhost:3101/health -> `{"status":"ok"}`.
- Logs: `docker compose logs -f api worker` · Apagar: `docker compose --profile app down` (agrega `-v` para borrar los datos).

**3. Opción B · Correr con Node (para desarrollar y para las pruebas automáticas)**

API de pagos (terminal 1; los comandos son iguales en PowerShell y en bash):

```bash
cd monetix-ms-payment-links
npm install
cp .env.desarrollo .env
npm run keys:generate    # OBLIGATORIO la 1.ª vez: crea las llaves del JWT en ./keys (sin esto no hay tokens)
docker compose up -d --wait postgres redis kafka
docker compose run --rm kafka-init
npm test                 # 144 pruebas (unitarias + e2e con PostgreSQL, Redis y Kafka reales)
npm run start:api        # http://localhost:3100/health -> {"status":"ok"}
```

Worker de settlement (terminal 2):

```bash
cd monetix-worker-settlement
npm install
cp .env.desarrollo .env
cp ../monetix-ms-payment-links/keys/*.pem keys/    # misma llave del "IdP" local
docker compose up -d --wait
npm run kafka:topics
npm test                 # 47 pruebas
npm start                # http://localhost:3101/health
```

> No uses las dos opciones a la vez: ocupan los mismos puertos (3100 y 3101). Las pruebas automáticas (`npm test`) sí se pueden correr con la opción A arriba, porque usan su propia base de pruebas.

**4. Probar los endpoints con Postman** (con cualquiera de las dos opciones; en `monetix-ms-payment-links`)

```bash
npm install              # si usaste la opción A y aún no lo corriste
cp .env.desarrollo .env  # si aún no existe: postman:env lo lee (sin él falla con ".env: not found")
npm run postman:env      # genera tokens de cada rol en postman/local.postman_environment.json
```

> **Los tokens se firman con la llave de `./keys`.** Por eso `npm run keys:generate` va **antes** que `npm run postman:env` (en la opción A ya lo hizo Docker). Si ves `ENOENT ... keys/jwt-private.pem`, te faltó ese paso.

En Postman: **Import** -> `postman/monetix-ms-payment-links.postman_collection.json` y `postman/local.postman_environment.json` -> selecciona el environment **monetix local (m-42)** -> clic derecho en la colección -> **Run collection**. Son 29 peticiones con sus pruebas; la guía completa está en [`postman/README.md`](postman/README.md) y la referencia de la API en [`docs/api/README.md`](docs/api/README.md).

**5. Qué revisar después:** el código y sus decisiones (secciones 2 y 3), la revisión del código del proveedor en [`REVIEW.md`](REVIEW.md) y las respuestas escritas (sección 5).

| Si pasa esto | Haz esto |
|---|---|
| `port is already allocated` | Otro programa usa ese puerto. Agrega su variable `MONETIX_*` al `.env` (p. ej. `MONETIX_API_PORT=3200`) y repite el comando (sección 1, *Puertos*) |
| `node: .env: not found` | Falta el `.env`: `cp .env.desarrollo .env` (en PowerShell también funciona `cp`) |
| `--profile app` falla en `worker` con *path not found* | Clona `monetix-worker-settlement` en la MISMA carpeta que este repo |
| `docker: command not found` o error de conexión | Abre Docker Desktop y espera a *Engine running* |
| Windows: `cp` no copia con `*` | En PowerShell: `Copy-Item ..\monetix-ms-payment-links\keys\*.pem keys\` |
| `ENOENT: no such file or directory ... keys/jwt-private.pem` | Faltan las llaves del JWT: `npm run keys:generate` y repite el comando |
| 401 en todo después de regenerar las llaves | La API sigue con la llave pública vieja: reiníciala (`npm run start:api` o `docker compose --profile app restart api`) y vuelve a correr `npm run postman:env` |
| 401 en Postman | Los tokens duran 8 h: vuelve a correr `npm run postman:env` e importa de nuevo el environment |

## 1. Cómo correrlo

**Requisitos:**

| Herramienta | Versión | Para qué |
|---|---|---|
| Node.js | 22 o superior | Correr la API, los scripts y las pruebas |
| npm | 10 o superior | Dependencias |
| Docker Desktop (o Docker Engine + Compose v2) | 24 o superior | PostgreSQL, Redis, Kafka y k6 |
| Puertos libres en `127.0.0.1` | 55432, 56379, 59094, 3100, 3101 | Ver la nota de puertos más abajo |

```bash
npm install
cp .env.desarrollo .env      # ejemplo local (también hay .env.qa y .env.produccion de referencia)
npm run keys:generate        # OBLIGATORIO la 1.ª vez: par RSA para JWT en ./keys (ignorado por git); sin él no se pueden firmar tokens
docker compose up -d         # PostgreSQL :55432 · Redis :56379 · Kafka :59094 (+ crea los tópicos)
npm run start:api            # API de pagos en :3100 (MIGRATIONS_ON_START=true -> migra al arrancar)
# Settlement (saldo) es otro repo: clónalo junto a este (../monetix-worker-settlement) y sigue su README
```

### Puertos

Todos se publican **solo en `127.0.0.1`** (nadie de la red los ve) y **se pueden cambiar** si ya están ocupados:

| Servicio | Puerto por defecto | Variable | Por qué ese número |
|---|---|---|---|
| PostgreSQL (payments) | 55432 | `MONETIX_PG_PORT` | Estándar 5432 con prefijo 5: no choca con un Postgres ya instalado |
| Redis | 56379 | `MONETIX_REDIS_PORT` | Estándar 6379 con prefijo 5 |
| Kafka | 59094 | `MONETIX_KAFKA_PORT` | 9092/9094 con prefijo 5 |
| API | 3100 | `MONETIX_API_PORT` | 3000 lo usan casi todos los proyectos Node |
| Worker | 3101 | `MONETIX_WORKER_PORT` | Junto a la API |
| PostgreSQL (worker) | 55433 | `MONETIX_SETTLEMENT_PG_PORT` (en su repo) | Junto al de payments |

**Si un puerto está ocupado** (`port is already allocated`):

Lo más simple: agrega la variable al final del archivo `.env` de `monetix-ms-payment-links` (créalo con `cp .env.desarrollo .env` si no existe). Docker Compose y `npm run postman:env` lo leen solos, así que el puerto nuevo aplica a los dos:

```bash
# .env (al final)
MONETIX_API_PORT=3200
```

```bash
docker compose --profile app up -d --build --wait   # la API queda en http://localhost:3200
npm run postman:env                                 # el environment apunta a 3200
```

También puedes ponerla solo para un comando (no se guarda; hay que repetirla en cada uno):

```bash
# macOS / Linux (bash, zsh)
MONETIX_API_PORT=3200 docker compose --profile app up -d --build --wait
# Windows PowerShell (vale para esa ventana)
$env:MONETIX_API_PORT="3200"; docker compose --profile app up -d --build --wait
```

- **Opción B (Node):** además cambia el mismo número en `.env` (`PORT`, `DB_PORT`, `REDIS_URL`, `KAFKA_BROKERS`).
- **Pruebas:** `npm test` también lee `MONETIX_PG_PORT`, `MONETIX_REDIS_PORT` y `MONETIX_KAFKA_PORT`.

**Seguridad:** el número de puerto no da ni quita seguridad; lo que importa es en qué interfaz escucha. Las contraseñas del compose son locales (`*_local_only`). En EKS no se publica ningún puerto: la API escucha dentro del pod y solo el ALB con TLS y WAF es público; RDS, Redis y MSK quedan en subredes privadas.

**Migraciones:**
- `MIGRATIONS_ON_START=true` (local) hace que la app migre al arrancar.
- `npm run migration:run` migra a mano.
- En EKS se deja en `false` y migra el initContainer: ver [`docs/CICD.md`](docs/CICD.md).

### Pruebas

```bash
docker compose up -d
npm test            # 144 pruebas: 68 unitarias + 76 e2e contra PostgreSQL, Redis y Kafka reales
npm run test:unit   # solo unitarias (no necesitan Docker)
```

### Flujo manual para probar los endpoints

```bash
# 1) Tokens por rol. El "sub" es el usuario sembrado <rol>@<comercio>
API=$(npm run -s token -- --merchant m-42 --roles api_client)
AUDITOR=$(npm run -s token -- --merchant m-42 --roles auditor)
COLAB=$(npm run -s token -- --merchant m-42 --roles colaborador)
GERENTE=$(npm run -s token -- --merchant m-42 --roles gerente)

# 2) El gerente genera un link y lo envía por WhatsApp (el auditor recibiría 403)
curl -s -X POST localhost:3100/v1/payment-links -H "Authorization: Bearer $GERENTE" -H 'Content-Type: application/json' \
  -d '{"amount":5000,"currency":"MXN","description":"Pedido 1","expiresInMinutes":60,
       "customer":{"email":"cliente@example.com"},"dispatch":{"channel":"WHATSAPP","recipient":"+525512345678"}}'

# 3) El colaborador lo consulta, pero NO puede crear (403)
curl -s localhost:3100/v1/payment-links -H "Authorization: Bearer $COLAB"

# 4) El backend del comercio cobra (usa el id del link del paso 2)
curl -s -X POST localhost:3100/v1/payments -H "Authorization: Bearer $API" -H "Idempotency-Key: $(uuidgen)" \
  -H 'Content-Type: application/json' \
  -d '{"merchantId":"m-42","amount":5000,"currency":"MXN","reference":"ord-1","cardToken":"tok_approve","paymentLinkId":"<id>"}'

# 5) Historial del link y saldo del comercio
curl -s localhost:3100/v1/payment-links/<id>/history -H "Authorization: Bearer $COLAB"
curl -s localhost:3101/v1/merchants/me/balance -H "Authorization: Bearer $AUDITOR"
```

**Tarjetas de prueba (`cardToken`):**

| Token | Qué simula |
|---|---|
| `tok_approve` | Aprobado |
| `tok_decline` | Rechazado |
| `tok_timeout` | El banco no responde y no cobró |
| `tok_timeout_late_approve` | El banco no responde, pero sí cobró |
| `tok_error` | El banco responde 500 |

### Pruebas de estrés (k6 en Docker)

```bash
RATE_LIMIT_PER_MIN=1000000 npm run start:api     # sin rate limit para medir capacidad
export TOKEN=$(npm run -s token -- --roles api_client --ttl 1h)
npm run load:smoke          # 100 rps sostenidas
npm run load:idempotency    # 50 VUs, 200 peticiones, MISMA llave
npm run load:spike          # 10 -> 300 rps
npm run load:verify         # SQL: sin duplicados, saldo = ledger, outbox vacío
```

Resultados en una MacBook Air con Docker Desktop:

| Escenario | Resultado |
|---|---|
| 100 rps × 30 s (3 001 cobros) | p95 **6.4 ms**, 0 % errores |
| 200 peticiones simultáneas con la misma llave | **1 solo cobro** en BD, 0 respuestas inesperadas (solo 201/409) |
| Pico 10 -> 300 rps | p95 7.8 ms, **0 errores 5xx** |
| Verificación SQL (12 202 cobros) | 0 duplicados · saldo = suma del ledger · outbox sin pendientes |

---

## 2. Arquitectura

**Hexagonal (puertos y adaptadores)**, en versión ligera. Por qué:
- **Muchas entradas y salidas.** El servicio tiene 4 entradas (HTTP, consumidor Kafka, job de reversos, relay del outbox) y 5 salidas (PostgreSQL, Redis, Kafka, adquirente, reloj). Con capas, la lógica terminaría mezclada con los clientes de infraestructura.
- **Dominio probable en aislamiento.** La regla más importante, la máquina de estados del cobro y del link, se prueba con unitarias puras, sin base ni red.
- **Adquirente intercambiable.** Cambiar el simulado por uno real es cambiar una línea en `payments.module.ts`.

```
src/
  payments/                     <- bounded context de links y cobros
    domain/                     entidades y reglas (sin NestJS, TypeORM ni Kafka)
    application/                casos de uso + ports/ (interfaces que la app necesita)
    infrastructure/             adaptadores: http, persistence, redis, kafka, acquirer, jobs
  shared/                       auth (JWT, RBAC, rate limit), config, secretos, logging
migrations/  test/{unit,e2e}  load/ (k6)  scripts/ (llaves, tokens)  docs/
```

**Dos servicios, dos repositorios, dos bases:**
- **Este:** API, relay del outbox y jobs (`main.ts`), más `migrate.ts`.
- **[`monetix-worker-settlement`](https://github.com/setJoseEstrada/monetix-worker-settlement):** consume el evento y abona el saldo en su propia base.

El único contrato entre ambos es el evento, versionado en `contracts/payment-status-changed.v2.schema.json` (copia idéntica en los dos repos, validada por pruebas de contrato de cada lado). El evento v2 lleva la **comisión congelada** (`feeBps`) y el `traceparent` W3C viaja en los headers del mensaje.

### Flujo de `POST /v1/payments` (tres transacciones cortas)

```
1. RESERVAR (tx)   INSERT idempotency_key ON CONFLICT DO NOTHING
                   [+ SELECT payment_link FOR UPDATE]  ->  INSERT payment (PENDING)
2. COBRAR          AcquirerClient con timeout de 5 s (SIN transacción abierta)
3. FINALIZAR (tx)  [lock del link] -> UPDATE payment WHERE status='PENDING'
                   -> link PAID + payment_confirmation + status_history
                   -> INSERT outbox_event -> idempotency_key COMPLETED
   relay           outbox_event -> Kafka (FOR UPDATE SKIP LOCKED)
   worker          (otro repo) processed_event + ledger_entry + UPDATE balance (una tx) -> commit del offset
```

---

## 3. Decisiones de diseño

| Tema | Decisión | Por qué |
|---|---|---|
| Dinero | Entero en centavos (`amount_minor bigint`). Comisión en puntos base con BigInt y **redondeo bancario** | Nunca float: `0.1+0.2≠0.3`. Half-even no sesga el redondeo |
| Idempotencia | **PK `(merchant_id, idem_key)` en PostgreSQL**, reservada *antes* de cobrar. Hash SHA-256 del cuerpo canónico. Redis es solo un atajo de 24 h | Si Redis se reinicia, la BD sigue garantizando. Mismo cuerpo -> replay; otro cuerpo -> 422; en curso -> 409 |
| Timeout | Se trata como **resultado desconocido** -> `PENDING_REVERSAL` -> reverso agendado. 5xx igual | Nunca se reintenta un cargo cuyo resultado no conoces |
| Reverso | Worker con **`FOR UPDATE SKIP LOCKED` + lease**, backoff exponencial con jitter, `REVERSAL_FAILED` tras N intentos | Seguro con N réplicas. La llamada al adquirente queda fuera de la transacción |
| Cobro "huérfano" | Un job pasa los `PENDING` de más de 2 min a `PENDING_REVERSAL` y cierra su llave de idempotencia | Por si el proceso muere entre cobrar y guardar |
| Reverso vs. cancelación | **Reverso:** lo dispara el sistema por incertidumbre. **Cancelación (void):** la pide el comercio sobre un `APPROVED` y debita el saldo con un asiento `DEBIT` | Son operaciones distintas con disparadores distintos |
| Eventos | **Outbox** en la misma transacción del cambio de estado. Productor idempotente, `acks=-1`, key = `paymentId` | Sin dual-write: o se guardan ambos o ninguno. El orden por cobro está garantizado |
| Consumidor | **Inbox:** `processed_event` + `UNIQUE(payment_id, entry_type)` + `balance = balance + Δ` atómico. Offset **después** del commit | At-least-once + idempotencia = efecto exactamente una vez. Sin lost update |
| Mensajes malos | Veneno (JSON inválido, comercio inexistente): directo a la DLQ. Transitorios: 3 reintentos y luego DLQ, con cabeceras del error y del offset original | El consumidor nunca se atora y no se pierde nada |
| Concurrencia en links | `SELECT … FOR UPDATE` del link + índice único parcial `one_live_payment_per_link` | Dos clientes pagando a la vez: uno cobra y el otro recibe 409 |
| Orden de locks | Siempre **link -> cobro**, en la reserva y en la finalización | La prueba e2e de pagos simultáneos encontró un deadlock con el orden inverso. Además, el UoW reintenta ante `40P01` |
| Migraciones | `pg_advisory_lock` alrededor de `runMigrations` | Varias réplicas arrancando juntas chocaban |
| Esquema | Tablas en singular, catálogos con llave natural (`code`), bitácoras con trigger *append-only* | Ver `docs/MANUAL_TECNICO.md` |
| Usuarios de BD | `monetix_migrator` (DDL, solo `migrate`), `ms_payment_links_app` (sin DELETE ni DDL, y UPDATE de `payment` solo en columnas de estado: monto, comercio y comisión son inmutables) y `monetix_readonly` (sin PII). Los GRANT están en una migración y hay pruebas e2e que lo verifican | Una inyección SQL no podría borrar tablas ni alterar la bitácora |
| Estándares | **ISO 4217** monedas · **ISO 3166-1** país del comercio · **ISO 18245** MCC · **ISO 8583** código de respuesta (campo 39) y de autorización (campo 38), guardado en la confirmación | Interoperabilidad con adquirentes y marcas, y trazabilidad en conciliación y contracargos |
| Contrato de eventos | Esquema JSON versionado (`contracts/`), prueba de contrato en productor y consumidor, *tolerant reader*. Cambio incompatible = versión nueva y desplegar primero el consumidor | Los equipos despliegan por separado sin romperse |
| Trazabilidad | `traceparent` (W3C Trace Context) del HTTP al header del mensaje de Kafka | Seguir un cobro de la API al worker con OpenTelemetry/X-Ray |
| PCI DSS | **No se guarda ningún dato sensible de tarjeta** (PAN, CVV, banda, PIN ni el token) | Ver C2 y `docs/MANUAL_TECNICO.md` §2 |

### Seguridad

- **Autenticación:** JWT **RS256**. El servicio solo tiene la llave pública. Se valida `alg`, `iss`, `aud` y `exp`, así que `alg:none` y la confusión HS256 se rechazan (hay prueba de cada caso).
- **Autorización (RBAC por permisos):** la tabla vive en `shared/auth/permissions.ts`. Un endpoint sin `@RequirePermissions` se **deniega**.

  | Rol | Puede |
  |---|---|
  | `colaborador` | Ver links y cobros |
  | `auditor` | **Solo lectura:** links, cobros, saldo y bitácora. No genera, no cobra, no cancela |
  | `gerente` | Genera y cancela links, cancela cobros y ve todo |
  | `api_client` | Backend del comercio: cobrar y consultar |

  > Segregación de funciones: quien audita no opera. Cambiar qué hace un rol es editar una línea de `permissions.ts`.
- **Aislamiento por comercio:**
  - el `merchantId` sale **del token**;
  - si el cuerpo trae otro, responde 403;
  - toda SQL filtra por `merchant_id`;
  - recurso de otro comercio -> **404** (no revela que existe);
  - el saldo es `/merchants/me`;
  - la llave de Redis incluye el comercio.
- **Rate limit:** por comercio en Redis (ventana de 1 min) -> 429 con `Retry-After`. Si Redis cae, deja pasar (*fail-open*) y lo registra.
- **Entrada:**
  - `ValidationPipe` con `whitelist` y `forbidNonWhitelisted` (si llegan `pan` o `cvv`, responde 400);
  - `cardToken` con formato `tok_*`;
  - teléfono E.164;
  - body de 10 kb como máximo;
  - UUID en las rutas;
  - helmet, sin `X-Powered-By`.
- **Datos sensibles:**
  - nunca se guarda PAN, CVV ni `cardToken`;
  - logs con `redact` (Authorization, cardToken, pan, cvv, email, teléfono);
  - errores 500 genéricos, sin stack ni SQL.
- **Trazabilidad:**
  - `audit_log` y `payment_link_status_history` solo admiten INSERT (trigger);
  - `X-Request-Id` en cada respuesta y en cada fila de auditoría.
- **Secretos:** `SecretsProvider` (Strategy).
  - **Local:** `.env` y `.pem`, ignorados por git.
  - **EKS:** **AWS Secrets Manager**.
  - En producción el servicio se niega a arrancar con `SECRETS_PROVIDER=env`.

---

## 4. Supuestos

1. `amount` llega en **centavos enteros** (150.00 MXN = `15000`). Monedas: MXN y USD.
2. El cobro de un link debe ser por el **monto exacto** del link. `PARTIAL` en `payment_confirmation_status` queda reservado para pagos o devoluciones parciales.
3. **Respuestas:**
   - `201` para `APPROVED` y `DECLINED`: el cobro se registró, y el rechazo es un resultado de negocio.
   - `202` para `PENDING_REVERSAL`.
4. **Eventos publicados:** `APPROVED`, `DECLINED`, `REVERSED` (lo pedido) y además `CANCELLED`, para que el worker de settlement debite.
5. **Comisión:** se **congela** en `payment.fee_bps` al crear el cobro y viaja en el evento (`feeBps`). El worker de settlement abona el **neto** con esa comisión; si el comercio cambia de tarifa, los cobros ya hechos no cambian.
6. **Datos de ejemplo:**
   - comercios `m-42`, `m-77` y `m-99` (suspendido);
   - un proveedor `SIM_ACQUIRER`;
   - usuarios `<rol>@<comercio>`.
7. **Pendiente (fuera de alcance):**
   - `payment_link_dispatch` queda en `PENDING`: el envío real (SMS, correo, WhatsApp) sería otro consumidor;
   - `webhook_event` está modelada para webhooks de proveedores, pero el adquirente simulado responde en línea.
8. Una sola base para los dos servicios (simplificación local).

### Uso de IA

Usé un asistente de IA (Claude) para:
- generar partes del código, las pruebas y esta documentación;
- discutir alternativas de diseño.

Revisé, ejecuté y modifiqué todo. Las decisiones de diseño, las pruebas de concurrencia y los resultados de carga los verifiqué corriéndolos localmente.

**La IA trabajó solo con datos ficticios y no tuvo acceso a ningún ambiente, repositorio de la empresa, log ni dato real.**

---

## 5. Parte C – Preguntas escritas

### C1. El comercio reintenta un cobro y Redis se reinició entre ambos intentos. ¿Cómo garantizas que no haya doble cargo?

Redis no es la garantía; **PostgreSQL sí**. Antes de llamar al adquirente, en una transacción corta, inserté la llave en `idempotency_key` con **PK `(merchant_id, idem_key)`** usando `INSERT … ON CONFLICT DO NOTHING RETURNING`, y en esa misma transacción creé el cobro `PENDING`.

En el segundo intento la PK choca, aunque Redis esté vacío. Leí el registro:
- **mismo hash del cuerpo y `COMPLETED`:** devolví la respuesta guardada sin cobrar;
- **otro hash:** 422;
- **`IN_PROGRESS`:** 409.

Si los dos intentos llegan a la vez, el segundo `INSERT` espera al commit del primero y luego choca.

Redis solo guarda la respuesta final 24 h para evitar ir a la base, y cualquier falla de Redis se ignora. Si el proceso muere después de cobrar, un job pasa ese cobro a `PENDING_REVERSAL` y lo reversa: el cliente nunca queda con un cargo que no conocemos.

Está probado en `create-payment.spec.ts` y `payments.e2e-spec.ts` ("Redis vaciado entre intentos", "20 peticiones simultáneas").

### C2. ¿Qué datos de tarjeta se pueden almacenar y bajo qué condiciones? ¿Por qué el CVV no, ni cifrado?

Según PCI DSS:

| Dato | ¿Se puede guardar? | Condiciones |
|---|---|---|
| **PAN** | Sí | Solo si hay necesidad de negocio y **ilegible** donde se guarde (cifrado fuerte con llaves administradas, tokenización o truncado). Se muestra enmascarado (primeros 6 y últimos 4 como máximo) |
| Nombre del tarjetahabiente, fecha de expiración, código de servicio | Sí | Protegidos, si se guardan junto al PAN |
| **CVV/CVC, banda completa, PIN o PIN block** | **No** | Son datos sensibles de autenticación y **no se guardan después de la autorización, ni cifrados** |

El CVV no se guarda porque sirve para probar que quien paga *tiene la tarjeta física* en una compra no presente. Si está guardado, aunque sea cifrado, el cifrado es reversible: quien robe la base y la llave puede usarlo para cobrar, y el control pierde su sentido.

Este servicio va más lejos: **no recibe PAN ni CVV**. Solo un `cardToken` del vault del procesador, que tampoco se persiste. Así queda fuera de la mayor parte del alcance PCI. La validación rechaza `pan` y `cvv` con 400 y los logs los redactan.

### C3. ¿Cómo lo desplegarías en AWS (EKS) y dónde guardarías secretos y llaves?

- **Imagen y despliegue:**
  - imagen multi-stage, usuario no root, escaneada y publicada en **ECR**;
  - GitHub Actions con **OIDC hacia AWS**, sin access keys guardadas;
  - Helm o Argo CD al clúster **EKS**.
- **Cargas en EKS:**
  - Deployment `ms-payment-links-api` (≥3 réplicas en 3 AZ, HPA por CPU y latencia, PodDisruptionBudget, probes);
  - el worker de settlement se despliega desde su propio repo (escala con KEDA según el lag del consumer group);
  - un Job de migraciones previo al rollout (además del advisory lock).
- **Datos y mensajería:**
  - **RDS PostgreSQL Multi-AZ** (o Aurora) cifrado con KMS, conexión por TLS, RDS Proxy para el pool;
  - **MSK** (Kafka) con TLS e IAM auth;
  - **ElastiCache Redis** con cifrado en tránsito.
  - Todo en subredes privadas; Security Groups solo desde los pods.
- **Entrada:** **ALB** (AWS Load Balancer Controller) con **WAF** (rate-based rules, OWASP) y TLS de ACM. Mutual TLS si el comercio integra servidor a servidor.
- **Secretos:** **AWS Secrets Manager**.
  - Contenido: contraseña de BD con **rotación automática**, API key del adquirente, llave pública o URL del JWKS.
  - Cifrado con una **llave KMS propia** (CMK), cuya key policy limita quién descifra; cada uso queda en CloudTrail.
  - El pod obtiene credenciales temporales con **EKS Pod Identity** (o IRSA), con un rol IAM que solo puede `secretsmanager:GetSecretValue` sobre *su* ARN y `kms:Decrypt` sobre *su* llave.
  - El SDK las toma solo (`SECRETS_PROVIDER=aws`, ver `AwsSecretsManagerProvider`).
  - Ningún secreto en la imagen, el repo, los ConfigMaps ni Kubernetes Secrets en texto plano. Si se necesitan como volumen, Secrets Store CSI Driver o External Secrets.
- **Llaves:**
  - **JWT:** la privada vive solo en el IdP (Cognito u otro); el servicio valida con JWKS.
  - **Datos de tarjeta:** no hay, gracias a la tokenización.
  - **Firmas de webhooks:** HMAC con secreto en Secrets Manager.
- **Observabilidad:** logs JSON a CloudWatch u OpenSearch (ya redactados), métricas (Prometheus o CloudWatch), trazas con OpenTelemetry y X-Ray.
- **Alertas:** `REVERSAL_FAILED`, DLQ con mensajes, lag del consumer y outbox con pendientes de más de 1 min.

---

## Ramas

Flujo **Git Flow**:

| Rama | Para qué | ¿Corre el CI? |
|---|---|---|
| `main` | Lo entregado y desplegable. Solo recibe merges desde `develop` (o `hotfix/*`) | Sí: en cada push y en cada pull request hacia `main` |
| `develop` | Integración del trabajo diario | No |
| `feature/<tema>` | Un cambio; sale de `develop` y vuelve a `develop` | No |

```bash
git switch develop && git pull
git switch -c feature/mi-cambio      # trabajar, commit
git push -u origin feature/mi-cambio # PR hacia develop (sin CI)
# cuando develop está listo: PR develop -> main (aquí sí corre el CI)
```

## 6. Documentación adicional

- [`REVIEW.md`](REVIEW.md): revisión de código de la Parte B.
- [`docs/MANUAL_TECNICO.md`](docs/MANUAL_TECNICO.md): diagrama entidad-relación y diccionario de datos campo por campo.
- [`docs/GUIA_DEL_PROYECTO.md`](docs/GUIA_DEL_PROYECTO.md): qué es, arquitectura, modos del binario, pruebas base y cómo agregar un endpoint.
- [`docs/api/openapi.yaml`](docs/api/openapi.yaml): **contrato oficial** de la API (OpenAPI 3.1), validado contra las rutas del código.
- [`contracts/payment-status-changed.v2.schema.json`](contracts/payment-status-changed.v2.schema.json): contrato del evento de Kafka.
- [`docs/api/README.md`](docs/api/README.md): referencia de la API (autenticación, cada endpoint, tipos, errores, roles) y uso de Postman.
- [`postman/README.md`](postman/README.md): colección de Postman (29 peticiones). Primero `npm run postman:env` para generar los tokens.
- [`docs/CICD.md`](docs/CICD.md): borrador de CI/CD y despliegue en EKS (Dockerfile, GitHub Actions, manifiestos, IAM y valores a cambiar).

