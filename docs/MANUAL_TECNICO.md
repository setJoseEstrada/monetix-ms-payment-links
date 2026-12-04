# Manual técnico: modelo de datos de monetix-ms-payment-links

Versión del esquema: migración `1733000000000-InitialSchema`. Motor: PostgreSQL 16.

## 1. Convenciones

| Convención | Regla | Por qué |
|---|---|---|
| Nombres de tablas | Singular, `snake_case` (`payment_link`) | Una fila = una entidad. PostgreSQL convierte a minúsculas lo que no va entre comillas, así que `camelCase` obligaría a usar comillas en todas las consultas |
| Nombres en código | `camelCase` en TypeScript (`paymentLinkId`) | Convención de JS/TS (variables y propiedades). La traducción la hace un solo lugar: `infrastructure/persistence/mappers.ts` (patrón Data Mapper) |
| Llaves primarias | `<tabla>_id`; `uuid` en entidades, `smallint`/`serial` en configuración, `bigserial` en bitácoras | Con UUID el id se genera en la aplicación antes del INSERT y no se pueden enumerar recursos. `bigserial` mantiene el orden de inserción en las bitácoras |
| Catálogos | Llave natural `code` (`ACTIVE`, `CARD`, `MXN`) | Se leen igual en SQL, logs y JSON, son estables entre ambientes y no necesitan JOIN. Una FK impide valores fuera del catálogo |
| Dinero | `*_minor bigint` (centavos) + `currency_code` | Sin flotantes. `bigint` llega a 9.2×10¹⁸ |
| Fechas | `timestamptz`, en UTC | Sin ambigüedad de zona horaria |
| Bitácoras | Trigger `forbid_update_delete()` | `audit_log` y `payment_link_status_history` solo admiten INSERT |
| Datos de tarjeta | **No existen columnas** para PAN, CVV ni token | Fuera del alcance PCI |

## 2. Estándares que sigue el modelo

El modelo sigue estándares bancarios para que los datos sean **interoperables** con procesadores, marcas y bancos y para que cada operación sea **trazable** en una conciliación o aclaración.

| Estándar | Dónde | Por qué |
|---|---|---|
| **ISO 4217** (divisas) | `currency.currency_code` (`MXN`, `USD`) y `minor_units` | Es el código que usan los adquirentes, las marcas y los bancos en sus mensajes. `minor_units` indica cuántos decimales tiene la moneda, para convertir `amount_minor` sin adivinar (MXN = 2; JPY sería 0) |
| **ISO 3166-1 alfa-2** (países) | `country.country_code` y `merchant.country_code` | El país del comercio define la regulación, los impuestos, el enrutamiento del adquirente y las reglas de la marca. Es el formato que piden los procesadores |
| **ISO 18245** (MCC) | `merchant.mcc` (4 dígitos, p. ej. 5411 supermercados, 5814 comida rápida) | El giro define la tarifa de intercambio, las reglas de riesgo y antifraude y las restricciones de la marca. Lo exige el adquirente al afiliar al comercio |
| **ISO 8583** (mensajería de tarjetas) | `payment.response_code` (campo 39), `payment.authorization_code` y `payment_confirmation.authorization_code` (campo 38) | El emisor devuelve un código de respuesta (`00` aprobado, `51` fondos insuficientes, `91` emisor no disponible…) y un **código de autorización** de 6 caracteres. Se conserva en la confirmación porque es la prueba de que el banco autorizó: se usa en conciliación, aclaraciones y contracargos |
| **PCI DSS v4** (datos de tarjeta) | Ninguna tabla tiene columnas de tarjeta | Ver la nota siguiente |

> **Datos sensibles de tarjeta: no se guardan, por PCI DSS.**
> - Este servicio **nunca recibe ni almacena PAN, CVV/CVC, banda magnética, PIN ni fecha de expiración**. Solo recibe un `cardToken` emitido por el vault del procesador, y **tampoco lo persiste** porque no se necesita después de cobrar.
> - PCI DSS (req. 3.3) prohíbe guardar el CVV y los demás *datos sensibles de autenticación* **después de la autorización, aunque estén cifrados**.
> - Así el servicio y su base quedan fuera de la mayor parte del alcance PCI.
> - La API rechaza con 400 cualquier campo `pan` o `cvv`, los logs redactan `cardToken`, `pan` y `cvv`, y una prueba e2e verifica que ninguna columna contiene el token.
> - Lo que sí se guarda es lo que el proveedor devuelve y no permite cobrar: referencia del proveedor, código de autorización y código de respuesta.

## 3. Diagrama entidad-relación

Se renderiza en GitHub (Mermaid). Ver también el artefacto interactivo.

```mermaid
erDiagram
  COUNTRY ||--o{ MERCHANT : "país (ISO 3166-1)"
  CURRENCY ||--o{ PAYMENT_LINK : "moneda"
  CURRENCY ||--o{ PAYMENT : "moneda"
  CURRENCY ||--o{ PAYMENT_CONFIRMATION : "moneda"
  PAYMENT_LINK_STATUS ||--o{ PAYMENT_LINK : "estado actual"
  PAYMENT_LINK_STATUS ||--o{ PAYMENT_LINK_STATUS_HISTORY : "de / a"
  PAYMENT_METHOD_TYPE ||--o{ PAYMENT : "método"
  PAYMENT_METHOD_TYPE ||--o{ PAYMENT_CONFIRMATION : "método"
  PAYMENT_CONFIRMATION_STATUS ||--o{ PAYMENT_CONFIRMATION : "estado"
  CHANNEL_TYPE ||--o{ PAYMENT_LINK_DISPATCH : "canal"

  PAYMENT_PROVIDER ||--o{ PROVIDER_CONFIG : "config por ambiente"
  PAYMENT_PROVIDER ||--o{ MERCHANT_PROVIDER : "afilia"
  MERCHANT ||--o{ MERCHANT_PROVIDER : "afiliado a"
  PAYMENT_PROVIDER ||--o{ PAYMENT_LINK : "procesa"
  PAYMENT_PROVIDER ||--o{ PAYMENT : "procesa"
  PAYMENT_PROVIDER ||--o{ PAYMENT_CONFIRMATION : "confirma"
  PAYMENT_PROVIDER ||--o{ WEBHOOK_EVENT : "envía"

  MERCHANT ||--o{ APP_USER : "usuarios"
  MERCHANT ||--o{ CUSTOMER : "clientes"
  MERCHANT ||--o{ PAYMENT_LINK : "emite"
  MERCHANT ||--o{ PAYMENT : "cobra"
  APP_USER ||--o{ PAYMENT_LINK : "crea"
  CUSTOMER |o--o{ PAYMENT_LINK : "destinatario"

  PAYMENT_LINK ||--o{ PAYMENT_LINK_STATUS_HISTORY : "historial"
  PAYMENT_LINK ||--o{ PAYMENT_LINK_DISPATCH : "envíos"
  PAYMENT_LINK |o--o{ PAYMENT : "intentos de cobro"
  PAYMENT_LINK ||--o{ PAYMENT_CONFIRMATION : "comprobante"
  PAYMENT ||--o| PAYMENT_CONFIRMATION : "genera"
  PAYMENT_LINK |o--o{ WEBHOOK_EVENT : "notifica"
  PAYMENT_CONFIRMATION |o--o{ WEBHOOK_EVENT : "notifica"

  PAYMENT ||--o| IDEMPOTENCY_KEY : "reservado por"
  PAYMENT ||--o{ OUTBOX_EVENT : "eventos"

  PAYMENT_LINK {
    uuid payment_link_id PK
    varchar merchant_id FK
    smallint provider_id FK
    varchar status_code FK
    varchar token UK
    text url
    bigint amount_minor
    char currency_code FK
    timestamptz expire_date
    jsonb additional_info
    uuid customer_id FK
    varchar created_by_user_id FK
  }
  PAYMENT {
    uuid payment_id PK
    varchar merchant_id FK
    uuid payment_link_id FK
    smallint provider_id FK
    varchar payment_method_type_code FK
    bigint amount_minor
    char currency_code FK
    varchar status
    varchar response_code "ISO 8583 c39"
    varchar authorization_code "ISO 8583 c38"
    text provider_payment_reference
  }
  PAYMENT_CONFIRMATION {
    uuid payment_confirmation_id PK
    uuid payment_link_id FK
    uuid payment_id FK,UK
    smallint provider_id FK
    varchar status_code FK
    varchar payment_method_type_code FK
    text provider_payment_reference
    varchar authorization_code "ISO 8583 c38"
    bigint amount_minor
    timestamptz paid_at
  }
  MERCHANT {
    varchar merchant_id PK
    text legal_name
    text trade_name
    char mcc "ISO 18245"
    char country_code FK "ISO 3166-1"
    integer fee_bps
  }
  PAYMENT_LINK_STATUS_HISTORY {
    bigserial history_id PK
    uuid payment_link_id FK
    varchar from_status_code FK
    varchar to_status_code FK
    varchar changed_by
  }
  PAYMENT_LINK_DISPATCH {
    uuid dispatch_id PK
    uuid payment_link_id FK
    varchar channel_type_code FK
    varchar status
    text recipient_address
  }
  WEBHOOK_EVENT {
    uuid webhook_event_id PK
    smallint provider_id FK
    text external_event_id
    varchar event_type
    uuid payment_link_id FK
    uuid payment_confirmation_id FK
    jsonb payload
  }
```

**Qué se adaptó del diagrama de referencia para cumplir la prueba:**
- **Se agregó `payment`.** La prueba pide registrar *cobros* con estados (`PENDING_REVERSAL`, `REVERSED`…), idempotencia y reversos. Un link puede tener varios intentos (uno rechazado y luego uno aprobado), pero solo **un** comprobante en `payment_confirmation`.
- **`payment_confirmation` es el comprobante del pago de un link.** Se crea solo cuando el cobro del link se aprueba, y pasa a `REVERSED` si el cobro se cancela.
- **Se agregaron tablas de confiabilidad:** `idempotency_key`, `outbox_event` y `audit_log`.
- **Settlement tiene su propia base** (repo `monetix-worker-settlement`): `processed_event`, `ledger_entry` y `merchant_balance` ya no están aquí (migración `1733000000002-SettlementSplit`).
- **Estados en el código:** el diagrama usa `status_id`. Aquí es `status_code` con llave natural (sección 1).

## 4. Diccionario de datos

Abreviaturas: **PK** llave primaria · **FK** llave foránea · **UK** única · **NN** obligatorio.

### 4.1 Catálogos

**`country`**: países (ISO 3166-1 alfa-2).
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| country_code | char(2) | PK, CHECK `^[A-Z]{2}$` | Código alfa-2: `MX`, `US` |
| name | text | NN | Nombre del país |

**`currency`**: monedas permitidas (ISO 4217).
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| currency_code | char(3) | PK, CHECK `^[A-Z]{3}$` | Código ISO 4217: `MXN`, `USD` |
| name | text | NN | Nombre de la moneda |
| minor_units | smallint | NN, 0–4 | Decimales de la moneda (MXN = 2). Indica cómo convertir `*_minor` a unidades |

**`payment_link_status`**: estados posibles de un link.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| code | varchar(20) | PK | `DRAFT` (reservado) · `ACTIVE` · `PAID` · `EXPIRED` · `CANCELLED` |
| description | text | NN | Descripción legible |
| is_final | boolean | NN | `true` si es un estado del que ya no se sale (PAID, EXPIRED, CANCELLED) |

**`payment_method_type`**: método de pago.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| code | varchar(20) | PK | `CARD` (el que usa el caso) · `SPEI` · `CASH` |
| description | text | NN | Descripción |

**`payment_confirmation_status`**: estado del comprobante.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| code | varchar(20) | PK | `CONFIRMED` el proveedor confirmó · `PARTIAL` reservado para pagos o devoluciones parciales · `REVERSED` revertido o cancelado |
| description | text | NN | Descripción |

**`channel_type`**: canal por el que se envía el link.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| code | varchar(20) | PK | `SMS` · `EMAIL` · `WHATSAPP` |
| description | text | NN | Descripción |

### 4.2 Proveedores y comercios

**`payment_provider`**: adquirentes, gateways u otras redes con las que se procesa.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| provider_id | smallint | PK | Identificador interno |
| code | varchar(40) | UK, NN | Código estable (`SIM_ACQUIRER`) |
| name | text | NN | Nombre comercial |
| type | varchar(20) | NN, CHECK | `ACQUIRER` · `GATEWAY` · `SPEI` · `CASH_NETWORK` |

**`provider_config`**: configuración **no sensible** del proveedor por ambiente.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| provider_config_id | serial | PK | Identificador |
| provider_id | smallint | FK -> payment_provider, NN | Proveedor |
| environment | varchar(20) | NN, CHECK | `local` · `test` · `staging` · `production` |
| base_url | text | NN | URL base del API del proveedor |
| timeout_ms | integer | NN, 100–30000 | Timeout de llamadas (el caso usa 5000) |
| secret_ref | text | NN | **Nombre o ARN** del secreto en AWS Secrets Manager. Nunca el valor de la llave |
| — | — | UK (provider_id, environment) | Una configuración por proveedor y ambiente |

**`merchant`**: comercio afiliado a Monetix.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| merchant_id | varchar(40) | PK | Identificador; viaja en el JWT como `merchant_id` |
| legal_name | text | NN | Razón social |
| trade_name | text | NN | Nombre comercial |
| mcc | char(4) | NN, 4 dígitos | **ISO 18245** Merchant Category Code (giro) |
| country_code | char(2) | FK -> country, NN | **ISO 3166-1** país del comercio |
| fee_bps | integer | NN, 0–10000 | Comisión **vigente** del comercio en puntos base (350 = 3.50 %). Al crear un cobro se copia a `payment.fee_bps` |
| status | varchar(20) | NN, CHECK | `ACTIVE` o `SUSPENDED`. Un comercio suspendido no cobra ni crea links |
| created_at | timestamptz | NN | Alta |

**`merchant_provider`**: afiliación del comercio con cada proveedor.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| merchant_provider_id | serial | PK | Identificador |
| merchant_id | varchar(40) | FK -> merchant, NN | Comercio |
| provider_id | smallint | FK -> payment_provider, NN | Proveedor |
| external_merchant_id | text | NN | Id que el proveedor asignó al comercio |
| is_default | boolean | NN | Proveedor por defecto. Índice único parcial: solo uno por comercio |
| — | — | UK (merchant_id, provider_id) | Una afiliación por par |

**`app_user`**: usuarios del portal y credenciales de máquina.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| user_id | varchar(80) | PK | = claim `sub` del JWT (semilla: `<rol>@<comercio>`) |
| merchant_id | varchar(40) | FK -> merchant, NN | Comercio al que pertenece |
| username | text | NN | Nombre visible |
| role | varchar(20) | NN, CHECK | `colaborador` · `auditor` · `gerente` · `api_client` (permisos en `permissions.ts`) |
| is_active | boolean | NN | Baja lógica |
| created_at | timestamptz | NN | Alta |

**`customer`**: pagador (PII mínima, por comercio).
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| customer_id | uuid | PK | Identificador |
| merchant_id | varchar(40) | FK -> merchant, NN | Comercio dueño del dato |
| email | text | | Correo (se redacta en logs) |
| telephone | varchar(20) | | Teléfono E.164 `+525512345678` (se redacta en logs) |
| created_at | timestamptz | NN | Alta |
| — | — | CHECK | Al menos email o teléfono |

### 4.3 Link de pago

**`payment_link`**: el link que el comercio comparte para cobrar.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| payment_link_id | uuid | PK | Identificador interno (en la API: `id`) |
| merchant_id | varchar(40) | FK -> merchant, NN | Comercio que lo emite. **Toda consulta filtra por esta columna** |
| provider_id | smallint | FK -> payment_provider, NN | Proveedor que procesará el pago (el default del comercio) |
| status_code | varchar(20) | FK -> payment_link_status, NN | Estado actual |
| token | varchar(64) | UK, NN | 192 bits aleatorios (base64url). Identifica el link en la URL pública sin exponer el id |
| url | text | NN | `PAYMENT_LINK_BASE_URL/<token>` |
| amount_minor | bigint | NN, > 0 | Monto exacto a pagar, en centavos |
| currency_code | char(3) | FK -> currency, NN | Moneda |
| description | varchar(140) | NN | Concepto visible al cliente |
| expire_date | timestamptz | NN | Vencimiento. Pasada la fecha se reporta `EXPIRED` aunque el job no haya corrido |
| additional_info | jsonb | NN, default `{}` | Datos libres del comercio (número de pedido…). No es lugar para datos de tarjeta |
| customer_id | uuid | FK -> customer | Cliente destinatario (opcional) |
| created_by_user_id | varchar(80) | FK -> app_user, NN | Quién lo generó |
| paid_payment_id | uuid | | Cobro que lo pagó |
| created_at / updated_at | timestamptz | NN | Auditoría |

**`payment_link_status_history`**: cada transición de estado del link. **Solo inserción.**
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| history_id | bigserial | PK | Orden de los cambios |
| payment_link_id | uuid | FK -> payment_link, NN | Link |
| from_status_code | varchar(20) | FK -> payment_link_status | Estado anterior (`NULL` al crearse) |
| to_status_code | varchar(20) | FK -> payment_link_status, NN | Estado nuevo |
| changed_by | varchar(80) | NN | `user_id` que lo provocó, o `system:<job>` (p. ej. `system:expire-links`) |
| reason | text | | Motivo (`created`, `payment <id> APPROVED`, `expire_date reached`…) |
| request_id | text | | `X-Request-Id` de la petición, para cruzar con logs |
| changed_at | timestamptz | NN | Momento del cambio |

**`payment_link_dispatch`**: envíos del link al cliente.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| dispatch_id | uuid | PK | Identificador |
| payment_link_id | uuid | FK -> payment_link, NN | Link enviado |
| channel_type_code | varchar(20) | FK -> channel_type, NN | Canal |
| status | varchar(20) | NN, CHECK | `PENDING` (creado) · `SENT` · `FAILED`. El envío real lo haría un consumidor aparte (fuera de alcance) |
| recipient_address | text | NN | Correo o teléfono destino (PII) |
| created_at / sent_at | timestamptz | | Creación y envío |

### 4.4 Cobro y confirmación

**`payment`**: cada intento de cobro con el adquirente (Parte A de la prueba).
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| payment_id | uuid | PK | Identificador (en la API: `id`) |
| merchant_id | varchar(40) | FK -> merchant, NN | Comercio que cobra |
| payment_link_id | uuid | FK -> payment_link | Link que se paga (opcional; un cobro puede ser directo) |
| provider_id | smallint | FK -> payment_provider, NN | Proveedor usado |
| payment_method_type_code | varchar(20) | FK -> payment_method_type, NN | `CARD` |
| amount_minor | bigint | NN, > 0 | Monto cobrado al tarjetahabiente. **No incluye comisión** |
| currency_code | char(3) | FK -> currency, NN | Moneda |
| reference | varchar(64) | NN | Referencia del comercio (número de orden) |
| status | varchar(20) | NN, CHECK | `PENDING` -> `APPROVED` / `DECLINED` / `PENDING_REVERSAL` -> `REVERSED` / `REVERSAL_FAILED`; `APPROVED` -> `CANCELLED` |
| decline_reason | text | | Motivo del rechazo del banco |
| response_code | varchar(2) | | **ISO 8583 campo 39**: `00` aprobado · `51` fondos insuficientes · `91` emisor no disponible |
| authorization_code | varchar(6) | | **ISO 8583 campo 38**: código de autorización del emisor (solo si se aprobó) |
| provider_payment_reference | text | | Referencia del adquirente (necesaria para void y conciliación) |
| reversal_attempts | integer | NN | Intentos de reverso realizados |
| next_reversal_at | timestamptz | | Cuándo intentar el próximo reverso (backoff y lease del worker) |
| last_error | text | | Último error técnico (interno, nunca se expone en la API) |
| created_at / updated_at | timestamptz | NN | Auditoría |

Índices clave:
- `one_live_payment_per_link`: único parcial sobre `payment_link_id` cuando el estado es `PENDING`, `APPROVED` o `PENDING_REVERSAL`. Impide que dos clientes paguen el mismo link a la vez.
- `payment_reversal_queue`: parcial para el worker de reversos.

**`payment_confirmation`**: comprobante del pago de un link.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| payment_confirmation_id | uuid | PK | Identificador |
| payment_link_id | uuid | FK -> payment_link, NN | Link pagado |
| payment_id | uuid | FK -> payment, UK, NN | Cobro que lo generó (1 a 1) |
| provider_id | smallint | FK -> payment_provider, NN | Proveedor que confirmó |
| status_code | varchar(20) | FK -> payment_confirmation_status, NN | `CONFIRMED` al aprobarse · `REVERSED` si el cobro se cancela |
| payment_method_type_code | varchar(20) | FK -> payment_method_type, NN | Método |
| provider_payment_reference | text | NN | Referencia del proveedor |
| authorization_code | varchar(6) | NN | **ISO 8583 campo 38**: prueba de autorización del banco para conciliación, aclaraciones y contracargos |
| amount_minor | bigint | NN, > 0 | Monto confirmado |
| currency_code | char(3) | FK -> currency, NN | Moneda |
| paid_at | timestamptz | NN | Momento de la confirmación |
| updated_at | timestamptz | NN | Último cambio de estado |

Índice `one_confirmed_per_link`: a lo más una confirmación no revertida por link.

**`webhook_event`**: notificaciones entrantes de proveedores (modelada; no la usa el adquirente simulado).
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| webhook_event_id | uuid | PK | Identificador |
| provider_id | smallint | FK -> payment_provider, NN | Quién la envía |
| external_event_id | text | NN | Id del evento en el proveedor |
| event_type | varchar(60) | NN | Tipo (`payment.succeeded`…) |
| payment_link_id | uuid | FK -> payment_link | Link relacionado |
| payment_confirmation_id | uuid | FK -> payment_confirmation | Confirmación relacionada |
| payload | jsonb | NN | Cuerpo ya filtrado, sin datos de tarjeta |
| signature_valid | boolean | NN | Resultado de verificar la firma HMAC |
| received_at / processed_at | timestamptz | | Recepción y procesamiento |
| — | — | UK (provider_id, external_event_id) | El proveedor reintenta: no se procesa dos veces |

### 4.5 Confiabilidad y auditoría

**`idempotency_key`**: la garantía contra el doble cargo.
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| merchant_id + idem_key | varchar | **PK compuesta** | Llave por comercio. Dos comercios pueden usar la misma `Idempotency-Key` sin chocar |
| request_hash | char(64) | NN | SHA-256 del cuerpo canónico. Si difiere: 422 |
| state | varchar(20) | NN, CHECK | `IN_PROGRESS` (409 si se repite) · `COMPLETED` |
| response_status / response_body | integer / jsonb | | Respuesta original, que se repite tal cual en un reintento |
| payment_id | uuid | | Cobro reservado |
| created_at / expires_at | timestamptz | NN | Vigencia de 48 h (supera la ventana de reintentos) |

**`outbox_event`**: eventos pendientes de publicar en Kafka (patrón Outbox).
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| outbox_event_id | uuid | PK | = `eventId` del mensaje (el consumidor deduplica con él) |
| aggregate_id | uuid | NN | Cobro que lo generó |
| topic | text | NN | `payment.status-changed` |
| msg_key | text | NN | Llave Kafka = `paymentId` (orden por cobro) |
| payload | jsonb | NN | Contrato v1 del evento |
| created_at | timestamptz | NN | Creación (misma transacción que el cambio de estado) |
| published_at | timestamptz | | `NULL` = pendiente. Índice parcial para el relay |
| attempts | integer | NN | Publicaciones realizadas |

**`audit_log`**: quién hizo qué. **Solo inserción.**
| Campo | Tipo | Restricción | Significado |
|---|---|---|---|
| audit_log_id | bigserial | PK | Orden |
| merchant_id | varchar(40) | NN | Comercio (el auditor solo ve el suyo) |
| actor_id / actor_roles | varchar / text[] | NN | Usuario y roles del token |
| action | varchar(60) | NN | `payment.created`, `payment.cancelled`, `payment_link.created`, `payment_link.cancelled` |
| resource_type / resource_id | varchar / text | NN | Recurso afectado |
| request_id | text | | Correlación con logs |
| details | jsonb | NN | Datos no sensibles (monto, canal…) |
| created_at | timestamptz | NN | Momento |

### 4.6 Settlement (otro servicio, otra base)

Las tablas `processed_event`, `ledger_entry` y `merchant_balance` viven en la base `monetix_settlement` del repositorio **monetix-worker-settlement** (ver su README). Esta base solo publica el evento; no hay llaves foráneas entre bases.

### 4.7 Cambios de la migración `1733000000002-SettlementSplit`

| Tabla.campo | Tipo | Significado |
|---|---|---|
| `payment.fee_bps` | integer NN, 0–10000 | Comisión **congelada** al crear el cobro. Viaja en el evento v2 como `feeBps`. Inmutable para la app (sin permiso de UPDATE) |
| `outbox_event.headers` | jsonb NN | Headers del mensaje de Kafka, como `traceparent` (W3C Trace Context) |

## 5. Ciclo de vida del link y su efecto en las tablas

| Evento | payment_link | payment | payment_confirmation | status_history | outbox_event |
|---|---|---|---|---|---|
| Crear link | INSERT `ACTIVE` | — | — | `NULL->ACTIVE` | — |
| Cobro aprobado | `ACTIVE->PAID` | INSERT `PENDING` -> `APPROVED` | INSERT `CONFIRMED` | `ACTIVE->PAID` | `APPROVED` |
| Cobro rechazado | sigue `ACTIVE` | `PENDING->DECLINED` | — | — | `DECLINED` |
| Timeout | sigue `ACTIVE` (bloqueado por cobro vivo) | `PENDING->PENDING_REVERSAL` | — | — | — |
| Reverso exitoso | sigue `ACTIVE` (se puede volver a pagar) | `->REVERSED` | — | — | `REVERSED` |
| Comercio cancela el cobro | sigue `PAID` | `APPROVED->CANCELLED` | `->REVERSED` | — | `CANCELLED` |
| Comercio cancela el link | `ACTIVE->CANCELLED` | — | — | `ACTIVE->CANCELLED` | — |
| Vence | `ACTIVE->EXPIRED` (job, salvo cobro vivo) | — | — | `ACTIVE->EXPIRED` por `system:expire-links` | — |
